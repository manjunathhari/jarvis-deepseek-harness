"""George's voice: Kokoro v1.0 (ONNX), the same model files and voice as the old JARVIS helper.

The old helper and web-assistant ran Kokoro through Pipecat. Here the service only needs
"text in, sound out", so it calls kokoro-onnx (the library Pipecat's Kokoro service wraps)
directly. Same model files, pinned by SHA-256 (see fetch_models.py).
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np

from jarvis_voice.text import sayable, speakable

SAMPLE_RATE = 24000          # Kokoro's own rate; the orb plays it as is
MIN_SPEED, MAX_SPEED = 0.7, 1.3
DEFAULT_VOICE = "bm_daniel"  # Dan: British male (was bm_george in the old JARVIS)
CACHE_ITEMS = 96             # fillers, greetings and other repeated pieces are made once
# Kokoro leaves quiet at both ends of every piece; two pieces in a row added up to a long pause
# (web-assistant widget.js trimSilence). Kept: at most this much at each end, in seconds.
LEAD_GAP, TAIL_GAP = 0.03, 0.18
SILENCE = 0.01 * 32768
# Kokoro picks a voice's style by how many sounds (phonemes) a piece has: row n for n sounds.
# The rows for very short pieces sound like a different man (higher, brighter): fillers such
# as "Certainly." (10 sounds) were a semitone above Dan's answers. Pieces shorter than this
# use the row for this many sounds, so every piece is said in the same voice.
STYLE_FLOOR = 60


def steady_style(rows: np.ndarray, floor: int = STYLE_FLOOR) -> np.ndarray:
    """Copy of a Kokoro voice where rows below `floor` sounds use the `floor` row."""
    out = np.array(rows, copy=True)
    n = min(floor, len(out))
    out[: n - 1] = out[n - 1]
    return out


class ModelMissing(Exception):
    """A Kokoro file is not where it should be."""


class Engine(Protocol):
    voices: list[str]

    def synth(self, text: str, voice: str, speed: float) -> np.ndarray: ...


def clamp_speed(speed: float) -> float:
    return min(MAX_SPEED, max(MIN_SPEED, float(speed)))


def trim_silence(pcm: np.ndarray, rate: int = SAMPLE_RATE) -> np.ndarray:
    """Cut quiet at the start and end down to LEAD_GAP and TAIL_GAP."""
    loud = np.flatnonzero(np.abs(pcm.astype(np.int32)) >= SILENCE)
    if loud.size == 0:
        return pcm
    a = max(0, int(loud[0]) - int(LEAD_GAP * rate))
    b = min(pcm.size, int(loud[-1]) + 1 + int(TAIL_GAP * rate))
    return pcm[a:b]


class KokoroEngine:
    """Loads Kokoro once. Never downloads: missing files raise ModelMissing first."""

    def __init__(self, model_path: str, voices_path: str, threads: int = 3):
        for label, path in (("model", model_path), ("voices", voices_path)):
            if not Path(path).is_file():
                raise ModelMissing(f"speech {label} file not found: {path}")
        import onnxruntime as ort
        from kokoro_onnx import Kokoro

        # One thread per CPU the container may use. ONNX Runtime otherwise starts one per CPU
        # of the whole server, and under a CPU limit those threads stall each other: on the
        # VPS a piece took 1.3 to 3 s instead of under 1 s.
        options = ort.SessionOptions()
        options.intra_op_num_threads = max(1, threads)
        options.inter_op_num_threads = 1
        session = ort.InferenceSession(model_path, options, providers=["CPUExecutionProvider"])
        self._kokoro = Kokoro.from_session(session, voices_path)
        self.voices = sorted(self._kokoro.get_voices())
        self._styles: dict[str, np.ndarray] = {}

    def style(self, voice: str) -> np.ndarray:
        """The voice's style rows, with the short-piece rows replaced (see STYLE_FLOOR)."""
        if voice not in self._styles:
            self._styles[voice] = steady_style(self._kokoro.get_voice_style(voice))
        return self._styles[voice]

    def synth(self, text: str, voice: str, speed: float) -> np.ndarray:
        samples, rate = self._kokoro.create(text, voice=self.style(voice), speed=speed, lang="en-gb")
        if rate != SAMPLE_RATE:
            raise RuntimeError(f"Kokoro answered at {rate} Hz, expected {SAMPLE_RATE}")
        return (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")


@dataclass(frozen=True)
class Spoken:
    pcm: bytes          # 16-bit little-endian mono at SAMPLE_RATE; empty when nothing to say
    cached: bool


class Speaker:
    """Makes pieces of text into sound, one at a time, and remembers recent ones."""

    def __init__(self, engine: Engine, default_voice: str = DEFAULT_VOICE, default_speed: float = 1.0):
        if default_voice not in engine.voices:
            raise ValueError(f"unknown voice {default_voice}")
        self.engine = engine
        self.default_voice = default_voice
        self.default_speed = clamp_speed(default_speed)
        self._cache: OrderedDict[tuple[str, str, float], bytes] = OrderedDict()
        self._lock = threading.Lock()

    def speak(self, text: str, voice: str | None = None, speed: float | None = None) -> Spoken:
        """Blocking: call from a worker thread."""
        words = sayable(text)
        if not speakable(words):
            return Spoken(b"", False)
        voice = voice or self.default_voice
        if voice not in self.engine.voices:
            raise ValueError("unknown voice")
        speed = self.default_speed if speed is None else clamp_speed(speed)
        key = (words, voice, speed)
        with self._lock:
            if key in self._cache:
                self._cache.move_to_end(key)
                return Spoken(self._cache[key], True)
        pcm = trim_silence(self.engine.synth(words, voice, speed)).tobytes()
        with self._lock:
            self._cache[key] = pcm
            while len(self._cache) > CACHE_ITEMS:
                self._cache.popitem(last=False)
        return Spoken(pcm, False)
