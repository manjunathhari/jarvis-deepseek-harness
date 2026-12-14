"""Check the phone's wake phrase detector on made-up speech (docs/voice-sleep.md).

Usage: check_wake.py <wake model dir (fetch.py model)> <Kokoro model dir> [report.md]

Kokoro (the voice service's own model) says "wake up Dan" in several voices and speeds, with
other speech before it and room noise under it: each must wake. Ordinary sentences, the
words "wake up" or "Dan" alone and look-alikes must never wake. It also measures the CPU the
detector uses per second of audio while it listens (one thread, as on the phone).

The same sherpa-onnx keyword spotter, model and keywords.txt as the phone app, through the
Python package instead of the Android library.
"""
from __future__ import annotations

import pathlib
import sys
import time

import numpy as np
import sherpa_onnx
from kokoro_onnx import Kokoro

RATE = 16000
POSITIVE = ["Wake up Dan.", "Wake up, Dan.", "Dan, wake up.", "Wake up Dan, I need you."]
NEGATIVE = [
    "Wake up.", "Dan.", "Good morning Dan.", "I woke up at dawn.", "Wake me up at seven tomorrow.",
    "Take up dance lessons.", "Make a plan for the weekend.", "What is the weather like in Bangalore today?",
    "The Prime Minister spoke to reporters in Delhi this evening.", "Dan Brown wrote another book.",
    "Wait, update the plan.", "Danny, wake the kids up.", "Breaking news: markets fell sharply today.",
    "Shall I put it on your calendar?", "The wake of the boat was huge.", "Stand up and dance.",
]
VOICES = ["bm_daniel", "bm_george", "am_adam", "am_michael", "af_heart", "bf_emma"]
SPEEDS = [0.9, 1.0, 1.15]


def to16k(audio: np.ndarray, rate: int) -> np.ndarray:
    n = int(round(len(audio) * RATE / rate))
    return np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)


def spotter(model: pathlib.Path) -> sherpa_onnx.KeywordSpotter:
    return sherpa_onnx.KeywordSpotter(
        tokens=str(model / "tokens.txt"), encoder=str(model / "encoder.onnx"), decoder=str(model / "decoder.onnx"),
        joiner=str(model / "joiner.onnx"), keywords_file=str(model / "keywords.txt"), num_threads=1, provider="cpu",
    )


def hits(kws: sherpa_onnx.KeywordSpotter, audio: np.ndarray) -> list[tuple[str, float]]:
    """Feeds audio in 100 ms pieces, as the phone does; returns (keyword, seconds in) per hit."""
    stream = kws.create_stream()
    out: list[tuple[str, float]] = []
    step = RATE // 10
    for i in range(0, len(audio), step):
        stream.accept_waveform(RATE, audio[i:i + step])
        while kws.is_ready(stream):
            kws.decode_stream(stream)
            r = kws.get_result(stream)
            if r:
                out.append((r, (i + step) / RATE))
                kws.reset_stream(stream)
    return out


def main() -> int:
    wake, kok = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    report = pathlib.Path(sys.argv[3]) if len(sys.argv) > 3 else None
    tts = Kokoro(str(kok / "kokoro-v1.0.onnx"), str(kok / "voices-v1.0.bin"))
    kws = spotter(wake)
    rng = np.random.default_rng(7)

    made: dict[tuple[str, str, float], np.ndarray] = {}

    def say(text: str, voice: str, speed: float) -> np.ndarray:
        key = (text, voice, speed)
        if key not in made:
            audio, rate = tts.create(text, voice=voice, speed=speed, lang="en-gb" if voice[0] == "b" else "en-us")
            made[key] = to16k(np.asarray(audio, dtype=np.float32), rate)
        return made[key]

    def room(audio: np.ndarray, noise: float) -> np.ndarray:
        quiet = np.zeros(RATE // 2, dtype=np.float32)
        clip = np.concatenate([quiet, audio, quiet, quiet])
        return (clip + rng.normal(0, noise, len(clip)).astype(np.float32)).clip(-1, 1)

    lines = ["| case | voice | speed | noise | heard |", "|---|---|---|---|---|"]
    pos_total = pos_hit = 0
    false_wakes: list[str] = []
    lag: list[float] = []
    for voice in VOICES:
        for speed in SPEEDS:
            for noise in (0.002, 0.01):
                for text in POSITIVE:
                    before = say("Thanks, that is all for now.", voice, speed)
                    clip = room(np.concatenate([before, np.zeros(RATE // 3, dtype=np.float32), say(text, voice, speed)]), noise)
                    h = hits(kws, clip)
                    pos_total += 1
                    if h:
                        pos_hit += 1
                        lag.append(len(clip) / RATE - 1.5 - h[0][1])   # how long before the end of the speech + tail
                    lines.append(f"| {text} | {voice} | {speed} | {noise} | {'yes' if h else 'no'} |")
                for text in NEGATIVE if noise == 0.01 and speed == 1.0 else []:
                    h = hits(kws, room(say(text, voice, speed), noise))
                    if h:
                        false_wakes.append(f"{text!r} ({voice}, {speed}): {h}")
    # CPU while asleep: a minute of room noise, one thread.
    minute = rng.normal(0, 0.005, RATE * 60).astype(np.float32)
    t0 = time.process_time()
    quiet_hits = hits(kws, minute)
    cpu_ms = (time.process_time() - t0) / 60 * 1000
    rate = pos_hit / pos_total
    summary = [
        f"Wake phrase check (sherpa-onnx {sherpa_onnx.__version__}): heard {pos_hit} of {pos_total} \"wake up Dan\" ({rate:.0%}); "
        f"false wakes {len(false_wakes)} in {len(NEGATIVE) * len(VOICES)} other sentences and {len(quiet_hits)} in a minute of room noise; "
        f"CPU {cpu_ms:.1f} ms per second of audio (one thread).",
    ]
    if false_wakes:
        summary.append("False wakes: " + "; ".join(false_wakes[:10]))
    text = "\n".join(summary + ["", *lines])
    print(text)
    if report:
        report.write_text(text + "\n")
    ok = rate >= 0.8 and not false_wakes and not quiet_hits
    if not ok:
        print("FAIL: needs at least 80% heard and no false wakes")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
