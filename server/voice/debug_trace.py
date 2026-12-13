"""TEMPORARY (removed before merge): per-window trace of SAVA on two test recordings."""
import sys
import numpy as np
sys.path.insert(0, ".")
from jarvis_voice.hearing import Listener, Models, level_db
from jarvis_voice.speech import KokoroEngine
from jarvis_voice.turns import SavaTurns

M = sys.argv[1]
k = KokoroEngine(f"{M}/kokoro-v1.0.onnx", f"{M}/voices-v1.0.bin", 2)
models = Models(f"{M}/asr", f"{M}/silero_vad.onnx", turns=SavaTurns(f"{M}/sava.safetensors"))

def say(text, voice="bf_emma"):
    p = k.synth(text, voice, 1.0).astype(np.float32)
    idx = np.arange(0, p.size, 1.5)
    return np.interp(idx, np.arange(p.size), p).astype("<i2")

def quiet(n, rng, level=60):
    return (rng.standard_normal(n) * level).astype("<i2")

def trace(name, listener, audio, every=4):
    print(f"=== {name}")
    t = 0
    orig = listener._window
    def w(win):
        nonlocal t
        ev = orig(win)
        t += 1
        if ev or t % every == 0:
            print(f"{t*0.032:6.2f}s db={level_db(win):6.1f} floor={listener.floor_db():6.1f} bar={listener._bar} "
                  f"ps={listener._p_speech:.2f} pt={listener._p_turn:.2f} run={listener._run} still={listener._still} "
                  f"open={listener._stream is not None} {[e['type'] for e in ev]}")
        return ev
    listener._window = w
    pcm = audio
    for i in range(0, pcm.size, 640):
        listener.feed(pcm[i:i+640].tobytes())
    listener._window = orig

rng = np.random.default_rng(5)
speech = say("Turn the lights on.")
trace("lights", Listener(models), np.concatenate([quiet(8000, rng), speech, quiet(40000, rng)]), every=2)

rng = np.random.default_rng(6)
tv = [say(line, "am_michael") for line in ("And now the weather for the weekend.", "Rain is expected across the north.",
      "Back to the studio for the latest news.", "The match ended in a draw.")]
room = []
for line in tv:
    room += [(line * 0.08).astype("<i2"), quiet(3200, rng, 40)]
L = Listener(models)
trace("tv-learn", L, np.concatenate(room[:4]), every=8)
trace("tv", L, np.concatenate(room * 2), every=4)
