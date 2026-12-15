"""Streaming speech recognition: words appear while Manj talks, and the full text is ready
soon after he has finished (not at his first pause).

- Silero VAD (through sherpa-onnx) says when there is speech. A turn opens only when that
  speech lasts (min_speech_ms) and is clearly louder than the room's own background (the
  loud moments of the last few seconds outside a turn, so a fan, or a television that keeps
  talking, sets the bar and a voice near the microphone clears it). The room is learnt as it
  is heard, so the first few seconds after the microphone opens are less strict.
- Who says when the turn is over is a setting (`detector`):
  - "sava" (the default): a turn still OPENS exactly as in classic (Silero, min_speech_ms and
    the loudness bar: SAVA hears quiet speech as speech whatever its level, so on its own it
    would let a television in). Once open, SAVA (see turns.py) says, every 40 ms, whether the
    speech goes on and whether the turn has ended:
      - SAVA sure it is over (turn_threshold): the turn ends after sava_min_pause_ms, or after
        end_of_turn_ms when the words stop on a dangling word ("and", "the", "to");
      - SAVA sure it is NOT over (below sava_hold_below): held, up to hold_ms;
      - in between: the classic timing (end_of_turn_ms, or hold_ms on a dangling word).
  - "classic": Silero VAD and a fixed silence, end_of_turn_ms when the words so far look
    finished, and hold_ms when they stop on a dangling word. The fallback, and what runs when
    SAVA's model is missing.
- A streaming Zipformer transducer (sherpa-onnx, Kroko English model) turns the speech into text
  as it arrives. At the end of the turn the stream is padded and flushed, which takes ~40 ms on
  the CPU, so the end-of-turn pause is the only real wait.

Nothing heard is stored or logged: only counts and timings.
"""

from __future__ import annotations

import logging
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from jarvis_voice.text import is_noise

log = logging.getLogger("jarvis-voice")

RATE = 16000
FRAME_MS = 40              # SAVA's frame
VAD_WINDOW = 512           # samples Silero reads at a time (32 ms)
PRE_ROLL_S = 0.5           # audio kept from just before speech was detected
FLUSH_PAD_S = 1.3          # silence fed at the end so the model's last chunk is decoded
PARTIAL_EVERY_S = 0.15     # at most this often
VAD_GAP_S = 0.25           # Silero reports "no speech" after this much quiet; we count the rest
FLOOR_S = 8.0              # the room's background is measured over this long
FLOOR_PCT = 90             # ...as this percentile of its levels: the loud moments of a TV count
FLOOR_MIN_DB = -70.0       # a silent room still has this much (a digital zero is not a floor)
OPEN_LOOK = 10             # windows (320 ms) checked for loudness when speech starts
OPEN_LOUD = 5              # of which at least this many must clear the room's background
HOLD_LOUD = 25             # loud windows (800 ms) that may hold a turn's end before the VAD agrees

# Words a sentence does not end on: a turn that stops on one of these is waited for. Only
# words that cannot end an English sentence ("what is it", "turn it on", "thank you" can).
DANGLING = frozenset("""
a an the and or but because cause if than to of for with without from into onto at by
my your his her its our their i we he she they i'm we're you're they're there's let's it's
um uh er erm also plus very whose until unless although while
""".split())


@dataclass
class HearingSettings:
    end_of_turn_ms: int = 800      # quiet that ends a finished-sounding turn (web-assistant 800)
    hold_ms: int = 1600            # quiet that ends a turn stopping on "and", "the", "to"...
    min_speech_ms: int = 300       # shorter sounds (a cough, a knock) never open a turn
    margin_db: float = 6.0         # how far above the room's background speech must be (0 = off)
    vad_threshold: float = 0.5
    max_turn_s: float = 30.0
    detector: str = "sava"         # "sava" or "classic" (used when SAVA is not loaded)
    turn_threshold: float = 0.9    # SAVA: how sure it must be that the turn has ended
    sava_min_pause_ms: int = 200   # SAVA: the shortest pause it may end a finished sentence on
    sava_hold_below: float = 0.1   # SAVA: below this the sentence goes on; held up to hold_ms
    speech_threshold: float = 0.5  # SAVA: a frame is speech above this


class Models:
    """The recognizer and the VAD model path, loaded once and shared by every connection."""

    def __init__(self, asr_dir: str, vad_model: str, threads: int = 1, turns: Any = None):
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
        self.turns = turns   # a SavaTurns, or None: then every listener is "classic"

    def warm_up(self) -> None:
        """Run the recognizer once so the first real turn is not the slow one (the first
        flush on the VPS took 6.6 s instead of 40 ms)."""
        stream = self.recognizer.create_stream()
        stream.accept_waveform(RATE, np.zeros(2 * RATE, dtype=np.float32))
        stream.input_finished()
        while self.recognizer.is_ready(stream):
            self.recognizer.decode_stream(stream)
        if self.turns is not None:
            self.turns.warm_up()

    def vad(self, s: HearingSettings) -> Any:
        cfg = self.sherpa.VadModelConfig()
        cfg.silero_vad.model = self.vad_model
        cfg.silero_vad.threshold = s.vad_threshold
        cfg.silero_vad.min_silence_duration = VAD_GAP_S   # the turn's own end is counted here
        cfg.silero_vad.min_speech_duration = s.min_speech_ms / 1000
        cfg.silero_vad.max_speech_duration = s.max_turn_s
        cfg.silero_vad.window_size = VAD_WINDOW
        cfg.sample_rate = RATE
        cfg.num_threads = 1
        return self.sherpa.VoiceActivityDetector(cfg, buffer_size_in_seconds=s.max_turn_s + 5)


Event = dict[str, Any]


def sounds_finished(text: str) -> bool:
    """False when the words so far stop where a sentence cannot end (the recognizer gives no
    punctuation, so the last word is the clue)."""
    words = text.lower().replace("’", "'").split()
    return bool(words) and words[-1].strip(".,!?;:") not in DANGLING


def level_db(window: np.ndarray) -> float:
    rms = float(np.sqrt(np.mean(window.astype(np.float64) ** 2)))
    return max(FLOOR_MIN_DB, 20 * np.log10(rms)) if rms > 0 else FLOOR_MIN_DB


class Listener:
    """One microphone's worth of hearing. Feed it 16 kHz 16-bit PCM; it returns events:

    {"type": "speech.start"}                    someone started talking
    {"type": "heard.partial", "text": ...}      the words so far
    {"type": "heard.final", "text": ..., "ms": {...}}   the turn is over
    {"type": "heard.none"}                      the turn was only noise

    `open_gate` (push-to-talk) lets any speech open a turn, however loud the room is.
    """

    def __init__(self, models: Models, settings: HearingSettings | None = None,
                 clock: Callable[[], float] = time.monotonic):
        self.models = models
        self.settings = settings or HearingSettings()
        self.clock = clock
        self._vad = models.vad(self.settings)
        self._sava_model = models.turns if self.settings.detector == "sava" else None
        self.detector = "sava" if self._sava_model is not None else "classic"
        self._sava: Any = self._sava_model.session() if self._sava_model is not None else None
        self._p_speech = 0.0            # SAVA's latest speech verdict (on audio 120 ms old)
        self._p_turn = 0.0              # ...and its latest end-of-turn probability (on time)
        self._run = 0                   # SAVA: speech frames in a row
        self._still = 0                 # SAVA: quiet frames in a row
        self.last_end: dict[str, Any] = {}   # how the last turn ended (counts only, for the log)
        self._pending = np.zeros(0, dtype=np.float32)
        self._pre = deque(maxlen=int(PRE_ROLL_S * RATE / VAD_WINDOW) + 1)
        self._stream: Any = None
        self._last_partial = ""
        self._partial_at = 0.0
        self._started_at = 0.0
        self._samples_in_turn = 0
        self._quiet = 0                 # samples of silence since the last speech in this turn
        self._held = 0                  # loud windows that held the end of this turn
        self._levels: deque[float] = deque(maxlen=int(FLOOR_S * RATE / VAD_WINDOW))
        self._recent: deque[float] = deque(maxlen=OPEN_LOOK)
        # Levels join the room's background only once they are older than the pre-roll: the
        # VAD says "speech" a few hundred ms late, and those first syllables are not the room.
        self._young: deque[float] = deque()
        self.open_gate = False
        self._bar: float | None = None   # the loudness this burst of speech must beat

    @property
    def in_speech(self) -> bool:
        return self._stream is not None

    def reset(self) -> None:
        self._vad.reset()
        if self._sava is not None:   # the microphone stopped: a new stream, not a gap in the old
            self._sava = self._sava_model.session()
            self._p_speech = self._p_turn = 0.0
            self._run = self._still = 0
        self._pending = np.zeros(0, dtype=np.float32)
        self._pre.clear()
        self._stream = None
        self._last_partial = ""
        self._quiet = 0
        self._bar = None
        self._recent.clear()   # the room's background (_levels) is kept: the room is the same
        self._young.clear()

    def floor_db(self) -> float:
        """The room's background: how loud the last few seconds outside a turn were at their
        loud moments (90th percentile), so a voice must beat a television's syllables, not
        just its pauses."""
        return float(np.percentile(self._levels, FLOOR_PCT)) if self._levels else FLOOR_MIN_DB

    def _loud_enough(self) -> bool:
        if self.open_gate or self.settings.margin_db <= 0:
            return True
        # The bar is set when the speech begins, from the room as it was before it, so the
        # speech being judged never raises its own bar.
        if self._bar is None:
            self._bar = self.floor_db() + self.settings.margin_db
        return sum(1 for d in self._recent if d >= self._bar) >= OPEN_LOUD

    def feed(self, pcm16: bytes) -> list[Event]:
        """Blocking (ONNX work): call from a worker thread."""
        audio = np.frombuffer(pcm16[: len(pcm16) // 2 * 2], dtype="<i2").astype(np.float32) / 32768
        self._pending = np.concatenate([self._pending, audio])
        events: list[Event] = []
        while self._pending.size >= VAD_WINDOW:
            window, self._pending = self._pending[:VAD_WINDOW], self._pending[VAD_WINDOW:]
            events.extend(self._window(window))
        return events

    def _sava_step(self, window: np.ndarray) -> None:
        """Push a window through SAVA. It steps a frame every 640 samples, so most windows give
        one frame and some none. SAVA runs all the time (its state is the stream so far)."""
        frames = self._sava.push(window)
        for i in range(len(frames)):
            self._p_speech, self._p_turn = float(frames.speech[i]), float(frames.turn[i])
            if self._p_speech >= self.settings.speech_threshold:
                self._run, self._still = self._run + 1, 0
            else:
                self._run, self._still = 0, self._still + 1

    def _window(self, window: np.ndarray) -> list[Event]:
        events: list[Event] = []
        if self._sava is not None:
            try:
                self._sava_step(window)
            except Exception as e:  # SAVA broke mid-stream: hear on with classic, never go deaf
                log.error("SAVA failed, this microphone falls back to classic: %s", type(e).__name__)
                self._sava, self.detector = None, "classic"
                self._quiet = 0
        # Silero always runs: it opens every turn, in both modes.
        self._vad.accept_waveform(window)
        speaking = self._vad.is_speech_detected()
        while not self._vad.empty():   # finished segments; the stream already has the audio
            self._vad.pop()
        if self._stream is None:
            self._pre.append(window)
            db = level_db(window)
            self._recent.append(db)
            # Speech that lasts but is no louder than the room (a television across the room,
            # a radio) does not open a turn; it becomes part of the room's background instead.
            self._young.append(db)
            if len(self._young) > self._pre.maxlen:
                self._levels.append(self._young.popleft())
            if not speaking:
                self._bar = None
                return events
            if not self._loud_enough():
                return events
            # Speech started: a fresh stream gets the pre-roll (which includes this window).
            self._stream = self.models.recognizer.create_stream()
            self._started_at = self.clock()
            self._samples_in_turn = 0
            self._quiet = 0
            self._held = 0
            self._last_partial = ""
            # SAVA's quiet count runs on between turns; a new turn starts it again, or a turn
            # Silero opened before SAVA judged a speech frame would end at once on the minutes
            # of quiet before it (and report them as this turn's pause).
            self._still = 0
            for w in self._pre:
                self._accept(w)
            self._pre.clear()
            self._recent.clear()
            self._young.clear()   # the speech that opened the turn is not the room
            self._bar = None
            events.append({"type": "speech.start"})
        else:
            self._accept(window)
        self._decode()
        if self._sava is not None:
            return events + self._sava_end(speaking)
        if speaking:
            self._quiet = 0
            self._held = 0
        elif level_db(window) >= self.floor_db() + max(self.settings.margin_db, 6) and self._held < HOLD_LOUD:
            # Loud, but the VAD has not said "speech" yet (it takes min_speech_ms to say so
            # again): most likely the next words, so this is not counted as quiet. A noise
            # that never becomes speech stops holding the clock after HOLD_LOUD windows.
            self._held += 1
        else:
            # Silero says "no speech" VAD_GAP_S after the last of it: count from there.
            self._quiet = self._quiet + window.size if self._quiet else int(VAD_GAP_S * RATE) + window.size
        text = self._text()
        if self._quiet:
            wait_ms = self.settings.end_of_turn_ms if sounds_finished(text) else self.settings.hold_ms
            if self._quiet * 1000 >= wait_ms * RATE:
                self.last_end = {"detector": "classic", "why": "silence"}
                events.append(self._finish())
                return events
        if self._samples_in_turn >= self.settings.max_turn_s * RATE:
            self.last_end = {"detector": "classic", "why": "long"}
            events.append(self._finish())
            return events
        return events + self._partial(text)

    def _sava_end(self, speaking: bool) -> list[Event]:
        """SAVA's end of turn. The pause is counted from the last speech frame SAVA judged,
        which is `lag` frames older than its verdict, so the lag is part of the pause. While
        Silero still hears speech the turn never ends on a pause: Silero opened the turn, and a
        sound SAVA does not call speech must not end it a few hundred ms in."""
        s = self.settings
        text = self._text()
        pause_ms = (self._still + self._sava_model.lag) * FRAME_MS if self._still and not speaking else 0
        self._quiet = int(pause_ms * RATE / 1000)
        finished = sounds_finished(text)
        why = ""
        if pause_ms >= s.hold_ms:
            why = "silence"          # the longest wait is up, whatever SAVA says
        elif pause_ms and self._p_turn >= s.turn_threshold:
            if pause_ms >= (s.sava_min_pause_ms if finished else s.end_of_turn_ms):
                why = "turn"         # SAVA is sure the sentence is over
        elif finished and pause_ms >= s.end_of_turn_ms and self._p_turn >= s.sava_hold_below:
            why = "pause"            # SAVA is not sure either way: the classic timing
        if not why and self._samples_in_turn >= s.max_turn_s * RATE:
            why = "long"
        if why:
            self.last_end = {"detector": "sava", "why": why, "turn": round(self._p_turn, 2)}
            return [self._finish()]
        return self._partial(text)

    def _partial(self, text: str) -> list[Event]:
        events: list[Event] = []
        now = self.clock()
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
        quiet_ms = int(self._quiet * 1000 / RATE)
        flush_ms = int((self.clock() - t0) * 1000)
        self._stream = None
        self._quiet = 0
        self._vad.reset()
        self._run = 0   # SAVA's stream carries on (its state is the conversation so far)
        if not text or is_noise(text):
            return {"type": "heard.none"}
        return {"type": "heard.final", "text": text,
                "ms": {"speech": spoke_ms, "quiet": quiet_ms, "flush": flush_ms}}
