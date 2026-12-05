"""Streaming speech recognition: words appear while Manj talks, and the full text is ready
about half a second after he stops.

- Silero VAD (through sherpa-onnx) decides when speech starts and when the turn has ended.
- A streaming Zipformer transducer (sherpa-onnx, Kroko English model) turns the speech into text
  as it arrives. At the end of the turn the stream is padded and flushed, which takes ~40 ms on
  the CPU, so the end-of-turn pause is the only real wait.

Nothing heard is stored or logged: only counts and timings.
"""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from jarvis_voice.text import is_noise

RATE = 16000
VAD_WINDOW = 512           # samples Silero reads at a time (32 ms)
PRE_ROLL_S = 0.5           # audio kept from just before speech was detected
FLUSH_PAD_S = 1.3          # silence fed at the end so the model's last chunk is decoded
PARTIAL_EVERY_S = 0.15     # at most this often


@dataclass
class HearingSettings:
    end_of_turn_ms: int = 600      # quiet that ends a turn (web-assistant waits 800, old Jarvis 700)
    min_speech_ms: int = 200
    vad_threshold: float = 0.5
    max_turn_s: float = 30.0


class Models:
    """The recognizer and the VAD model path, loaded once and shared by every connection."""

    def __init__(self, asr_dir: str, vad_model: str, threads: int = 1):
        folder = Path(asr_dir)
        files = {n: folder / f"{n}.onnx" for n in ("encoder", "decoder", "joiner")}
        files["tokens"] = folder / "tokens.txt"
        for label, path in [*files.items(), ("vad", Path(vad_model))]:
            if not path.is_file():
                raise FileNotFoundError(f"hearing {label} file not found: {path}")
        import sherpa_onnx

        self.sherpa = sherpa_onnx
        self.recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=str(files["tokens"]),
            encoder=str(files["encoder"]),
            decoder=str(files["decoder"]),
            joiner=str(files["joiner"]),
            num_threads=threads,
            sample_rate=RATE,
            feature_dim=80,
            decoding_method="greedy_search",
        )
        self.vad_model = vad_model

    def warm_up(self) -> None:
        """Run the recognizer once so the first real turn is not the slow one (the first
        flush on the VPS took 6.6 s instead of 40 ms)."""
        stream = self.recognizer.create_stream()
        stream.accept_waveform(RATE, np.zeros(2 * RATE, dtype=np.float32))
        stream.input_finished()
        while self.recognizer.is_ready(stream):
            self.recognizer.decode_stream(stream)

    def vad(self, s: HearingSettings) -> Any:
        cfg = self.sherpa.VadModelConfig()
        cfg.silero_vad.model = self.vad_model
        cfg.silero_vad.threshold = s.vad_threshold
        cfg.silero_vad.min_silence_duration = s.end_of_turn_ms / 1000
        cfg.silero_vad.min_speech_duration = s.min_speech_ms / 1000
        cfg.silero_vad.max_speech_duration = s.max_turn_s
        cfg.silero_vad.window_size = VAD_WINDOW
        cfg.sample_rate = RATE
        cfg.num_threads = 1
        return self.sherpa.VoiceActivityDetector(cfg, buffer_size_in_seconds=s.max_turn_s + 5)


Event = dict[str, Any]


class Listener:
    """One microphone's worth of hearing. Feed it 16 kHz 16-bit PCM; it returns events:

    {"type": "speech.start"}                    someone started talking
    {"type": "heard.partial", "text": ...}      the words so far
    {"type": "heard.final", "text": ..., "ms": {...}}   the turn is over
    {"type": "heard.none"}                      the turn was only noise
    """

    def __init__(self, models: Models, settings: HearingSettings | None = None,
                 clock: Callable[[], float] = time.monotonic):
        self.models = models
        self.settings = settings or HearingSettings()
        self.clock = clock
        self._vad = models.vad(self.settings)
        self._pending = np.zeros(0, dtype=np.float32)
        self._pre = deque(maxlen=int(PRE_ROLL_S * RATE / VAD_WINDOW) + 1)
        self._stream: Any = None
        self._last_partial = ""
        self._partial_at = 0.0
        self._started_at = 0.0
        self._samples_in_turn = 0

    @property
    def in_speech(self) -> bool:
        return self._stream is not None

    def reset(self) -> None:
        self._vad.reset()
        self._pending = np.zeros(0, dtype=np.float32)
        self._pre.clear()
        self._stream = None
        self._last_partial = ""

    def feed(self, pcm16: bytes) -> list[Event]:
        """Blocking (ONNX work): call from a worker thread."""
        audio = np.frombuffer(pcm16[: len(pcm16) // 2 * 2], dtype="<i2").astype(np.float32) / 32768
        self._pending = np.concatenate([self._pending, audio])
        events: list[Event] = []
        while self._pending.size >= VAD_WINDOW:
            window, self._pending = self._pending[:VAD_WINDOW], self._pending[VAD_WINDOW:]
            events.extend(self._window(window))
        return events

    def _window(self, window: np.ndarray) -> list[Event]:
        events: list[Event] = []
        self._vad.accept_waveform(window)
        speaking = self._vad.is_speech_detected()
        while not self._vad.empty():   # finished segments; the stream already has the audio
            self._vad.pop()
        if self._stream is None:
            self._pre.append(window)
            if not speaking:
                return events
            # Speech started: a fresh stream gets the pre-roll (which includes this window).
            self._stream = self.models.recognizer.create_stream()
            self._started_at = self.clock()
            self._samples_in_turn = 0
            self._last_partial = ""
            for w in self._pre:
                self._accept(w)
            self._pre.clear()
            events.append({"type": "speech.start"})
        else:
            self._accept(window)
        self._decode()
        if not speaking or self._samples_in_turn >= self.settings.max_turn_s * RATE:
            events.append(self._finish())
            return events
        now = self.clock()
        text = self._text()
        if text and text != self._last_partial and now - self._partial_at >= PARTIAL_EVERY_S:
            self._last_partial, self._partial_at = text, now
            events.append({"type": "heard.partial", "text": text})
        return events

    def _accept(self, window: np.ndarray) -> None:
        self._stream.accept_waveform(RATE, window)
        self._samples_in_turn += window.size

    def _decode(self) -> None:
        r = self.models.recognizer
        while r.is_ready(self._stream):
            r.decode_stream(self._stream)

    def _text(self) -> str:
        return " ".join(str(self.models.recognizer.get_result(self._stream)).split())

    def _finish(self) -> Event:
        t0 = self.clock()
        self._stream.accept_waveform(RATE, np.zeros(int(FLUSH_PAD_S * RATE), dtype=np.float32))
        self._stream.input_finished()
        self._decode()
        text = self._text()
        spoke_ms = int(self._samples_in_turn * 1000 / RATE)
        flush_ms = int((self.clock() - t0) * 1000)
        self._stream = None
        self._vad.reset()
        if not text or is_noise(text):
            return {"type": "heard.none"}
        return {"type": "heard.final", "text": text, "ms": {"speech": spoke_ms, "flush": flush_ms}}
