"""Before and after: the classic turn detector against SAVA, on the same recordings.

    python bench_turns.py /models [report.md]

Kokoro (Dan's own voice engine) speaks the requests, so every run hears the same audio. Four
sets, the ones the turn-taking spec cares about:

- finished requests: how long after the last word the turn ends (the wait before Dan can start)
- pauses inside a sentence (700 and 1000 ms): a turn that ends there is a cut-off
- room noise alone (a fan, typing, coughs): a turn that opens is a false start
- a television across the room: the same, with real speech in it

and the CPU each detector costs per second of audio on this machine. Speech is synthetic, so
these numbers compare the two detectors with each other; Manj's own voice is the real test.
"""

from __future__ import annotations

import resource
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))

from jarvis_voice.hearing import HearingSettings, Listener, Models  # noqa: E402
from jarvis_voice.speech import KokoroEngine  # noqa: E402

RATE = 16000
CHUNK = 320   # 20 ms, as the app sends it

FINISHED = [
    ("bm_daniel", "Turn the lights on."),
    ("bf_emma", "What's the weather like in Bengaluru tomorrow?"),
    ("am_michael", "Remind me to call Yashika at six."),
    ("bf_emma", "Play the news."),
    ("bm_george", "How long will it take to drive to the airport?"),
    ("bm_daniel", "Open the morning room."),
    ("af_heart", "Can you read me my reminders for today?"),
    ("bm_george", "Thank you, that's all."),
]
# (first part, second part): the first part does not end on "and" / "the" / "to" except
# where marked, so a fixed silence cannot tell that the sentence goes on.
PAUSED = [
    ("bm_daniel", "Remind me to call mum", "at six tonight."),
    ("bf_emma", "What's the weather like", "in London tomorrow?"),
    ("am_michael", "Play some music", "by Miles Davis."),
    ("bm_george", "Send a message to Yashika", "saying I'm running late."),
    ("af_heart", "Book a table for", "four people tonight."),          # dangling "for"
    ("bm_daniel", "Tell me about the meeting", "with the design team."),
]
TV = ["And now the weather for the weekend.", "Rain is expected across the north.",
      "Back to the studio for the latest news.", "The match ended in a draw after extra time."]


def say(kokoro, text, voice):
    pcm24 = kokoro.synth(text, voice, 1.0).astype(np.float32)
    idx = np.arange(0, pcm24.size, 1.5)
    pcm = np.interp(idx, np.arange(pcm24.size), pcm24)
    loud = np.flatnonzero(np.abs(pcm) > 300)
    return pcm[loud[0]:loud[-1] + 1].astype(np.float32)


def room(n, rng, level=60.0):
    """A quiet room: low pink-ish noise (a fan), never digital silence."""
    white = rng.standard_normal(n + 64)
    pink = np.convolve(white, np.ones(64) / 8, mode="valid")[:n]
    return (pink * level).astype(np.float32)


def clip(x):
    return np.clip(x, -32767, 32767).astype("<i2")


def run(listener, audio):
    events, cpu = [], 0.0
    pcm = clip(audio)
    for i in range(0, pcm.size, CHUNK):
        t0 = time.perf_counter()
        got = listener.feed(pcm[i:i + CHUNK].tobytes())
        cpu += time.perf_counter() - t0
        events += [((i + CHUNK) / RATE, e) for e in got]
    return events, cpu


def watch(listener, into, ends):
    """Note SAVA's end-of-turn chance the first time each pause reaches 800 ms, and how each
    turn ended, to see where the thresholds should sit."""
    if listener._sava is None:
        return listener
    inner, seen = listener._sava_end, {"done": False}

    def wrapped(speaking):
        pause = (listener._still + listener._sava_model.lag) * 40 if listener._still and not speaking else 0
        if pause < 760:
            seen["done"] = False
        elif not seen["done"]:
            seen["done"] = True
            into.append(listener._p_turn)
        got = inner(speaking)
        if any(e["type"] in ("heard.final", "heard.none") for e in got):
            ends.append(listener.last_end.get("why", "?"))
        return got
    listener._sava_end = wrapped
    return listener


def finals(events):
    return [(t, e) for t, e in events if e["type"] == "heard.final"]


def bench(models, settings, kokoro, rng_seed=11):
    rng = np.random.default_rng(rng_seed)
    out = {"delays": [], "missed": 0, "wrong": 0, "cuts": 0, "paused_ok": 0,
           "noise_starts": 0, "noise_finals": 0, "tv_finals": 0, "cpu": 0.0, "audio": 0.0,
           "pt_finished": [], "pt_paused": [], "ends": []}

    def go(listener, audio):
        events, cpu = run(listener, audio)
        out["cpu"] += cpu
        out["audio"] += audio.size / RATE
        return events

    for voice, text in FINISHED:
        listener = watch(Listener(models, settings), out["pt_finished"], out["ends"])
        speech = say(kokoro, text, voice)
        lead = room(16000, rng)
        audio = np.concatenate([lead, speech + room(speech.size, rng), room(4 * RATE, rng)])
        got = finals(go(listener, audio))
        if not got:
            out["missed"] += 1
            continue
        out["delays"].append(got[0][0] - (lead.size + speech.size) / RATE)
        if len(got) > 1:
            out["cuts"] += 1
        words = text.lower().strip(".?!").split()
        if words[-1].strip(",'s") not in got[-1][1]["text"].lower():
            out["wrong"] += 1
    for pause_ms in (700, 1000):
        for voice, a, b in PAUSED:
            listener = watch(Listener(models, settings), out["pt_paused"], out["ends"])
            first, second = say(kokoro, a, voice), say(kokoro, b, voice)
            gap = room(int(pause_ms * RATE / 1000), rng)
            audio = np.concatenate([room(16000, rng), first, gap, second, room(4 * RATE, rng)])
            got = finals(go(listener, audio))
            if len(got) == 1:
                out["paused_ok"] += 1
            else:
                out["cuts"] += 1
    # Room noise alone: a fan, typing (clicks), two coughs (short loud noise bursts).
    listener = Listener(models, settings)
    noise = room(20 * RATE, rng, 120)
    for at in rng.integers(RATE, 19 * RATE, 60):   # key presses
        noise[at:at + 160] += rng.standard_normal(160).astype(np.float32) * 4000 * np.exp(-np.arange(160) / 30)
    for at in (5 * RATE, 13 * RATE):                 # coughs
        n = int(0.25 * RATE)
        noise[at:at + n] += rng.standard_normal(n).astype(np.float32) * 6000 * np.hanning(n)
    events = go(listener, noise)
    out["noise_starts"] = sum(1 for _, e in events if e["type"] == "speech.start")
    out["noise_finals"] = len(finals(events))
    # A television across the room: real speech, but no louder than the room.
    listener = Listener(models, settings)
    parts = []
    for line in TV * 3:
        parts += [say(kokoro, line, "am_michael") * 0.08, room(3200, rng, 40)]
    out["tv_finals"] = len(finals(go(listener, np.concatenate(parts))))
    return out


def rss_mb():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else "/models"
    kokoro = KokoroEngine(f"{folder}/kokoro-v1.0.onnx", f"{folder}/voices-v1.0.bin", 2)
    classic_models = Models(f"{folder}/asr", f"{folder}/silero_vad.onnx")
    classic_models.warm_up()
    rss_before = rss_mb()
    from jarvis_voice.turns import SavaTurns
    t0 = time.perf_counter()
    turns = SavaTurns(f"{folder}/sava.safetensors", threads=1)
    load_s = time.perf_counter() - t0
    sava_models = Models(f"{folder}/asr", f"{folder}/silero_vad.onnx", turns=turns)
    sava_models.warm_up()
    rss_after = rss_mb()

    rows = []
    for name, models, settings in (("classic (before)", classic_models, HearingSettings(detector="classic")),
                                   ("SAVA (after)", sava_models, HearingSettings(detector="sava"))):
        r = bench(models, settings, kokoro)
        d = np.array(r["delays"]) * 1000
        rows.append((name, r, d))

    n_paused = 2 * len(PAUSED)
    lines = ["| | " + " | ".join(n for n, _, _ in rows) + " |", "|---|" + "---|" * len(rows)]

    def row(label, fn):
        lines.append(f"| {label} | " + " | ".join(fn(r, d) for _, r, d in rows) + " |")

    row("Finished request: wait after last word, median", lambda r, d: f"{np.median(d):.0f} ms" if d.size else "-")
    row("...fastest / slowest", lambda r, d: f"{d.min():.0f} / {d.max():.0f} ms" if d.size else "-")
    row(f"Finished requests heard ({len(FINISHED)})", lambda r, d: f"{len(FINISHED) - r['missed']}, last word wrong {r['wrong']}")
    row(f"Pauses inside a sentence held ({n_paused}: 700 and 1000 ms)", lambda r, d: f"{r['paused_ok']} of {n_paused}")
    row("Cut-offs in all (a turn ended mid-sentence)", lambda r, d: str(r["cuts"]))
    row("Fan + typing + coughs, 20 s: turns opened / sent", lambda r, d: f"{r['noise_starts']} / {r['noise_finals']}")
    row("Television across the room, 12 lines: turns sent", lambda r, d: str(r["tv_finals"]))
    def pts(v):
        return f"median {np.median(v):.2f} (min {min(v):.2f}, max {max(v):.2f}, n {len(v)})" if v else "-"
    row("SAVA end-of-turn chance at 800 ms of pause: finished requests", lambda r, d: pts(r["pt_finished"]))
    row("...at 800 ms of pause: the pause inside a sentence (first pause only matters)", lambda r, d: pts(r["pt_paused"]))
    row("How SAVA's turns ended (turn / pause / silence)", lambda r, d: (
        f"{r['ends'].count('turn')} / {r['ends'].count('pause')} / {r['ends'].count('silence')}" if r["ends"] else "-"))
    row("CPU per second of audio (hearing + detector)", lambda r, d: f"{1000 * r['cpu'] / r['audio']:.0f} ms")
    report = "\n".join([
        "## Turn detection: classic vs SAVA", "",
        *lines, "",
        f"SAVA load {load_s:.1f} s; peak memory {rss_before:.0f} MB before SAVA, {rss_after:.0f} MB after "
        f"(this process, which also holds Kokoro and the recognizer). Torch threads 1.", ""])
    print(report)
    if len(sys.argv) > 2:
        Path(sys.argv[2]).write_text(report)


if __name__ == "__main__":
    main()
