"""Real models only: George speaks a request, the listener hears it. Every test runs with
both turn detectors: classic (Silero and a fixed silence) and SAVA (when its weights are in
the models folder, which fetch_models puts there)."""

from pathlib import Path

import numpy as np
import pytest

from tests.conftest import MODELS, needs_models

pytestmark = [needs_models, pytest.mark.models]

SAVA = Path(MODELS) / "sava.safetensors" if MODELS else None


@pytest.fixture(scope="module")
def sava():
    if SAVA is None or not SAVA.is_file():
        pytest.skip("no sava.safetensors in JARVIS_VOICE_MODELS")
    from jarvis_voice.turns import SavaTurns
    return SavaTurns(str(SAVA))


@pytest.fixture(scope="module", params=["classic", "sava"])
def models(request):
    from jarvis_voice.hearing import Models
    turns = request.getfixturevalue("sava") if request.param == "sava" else None
    return Models(f"{MODELS}/asr", f"{MODELS}/silero_vad.onnx", turns=turns)


@pytest.fixture(scope="module")
def kokoro():
    from jarvis_voice.speech import KokoroEngine
    return KokoroEngine(f"{MODELS}/kokoro-v1.0.onnx", f"{MODELS}/voices-v1.0.bin")


def say16k(kokoro, text, voice="bf_emma"):
    pcm24 = kokoro.synth(text, voice, 1.0).astype(np.float32)
    idx = np.arange(0, pcm24.size, 1.5)   # 24 kHz -> 16 kHz (simple, good enough for a test)
    return np.interp(idx, np.arange(pcm24.size), pcm24).astype("<i2")


def run(listener, audio, chunk=640):
    events, t = [], 0
    for i in range(0, audio.size, chunk):
        for e in listener.feed(audio[i:i + chunk].tobytes()):
            events.append((i / 16000, e))
    return events


def test_hears_a_request_quickly(models, kokoro):
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(1)
    speech = say16k(kokoro, "Remind me to call Yashika at six.")
    noise = lambda n: (rng.standard_normal(n) * 60).astype("<i2")
    audio = np.concatenate([noise(8000), speech, noise(32000)])
    events = run(Listener(models), audio)
    kinds = [e["type"] for _, e in events]
    assert kinds[0] == "speech.start" and "heard.partial" in kinds
    t_final, final = next((t, e) for t, e in events if e["type"] == "heard.final")
    assert "call yashika at six" in final["text"].lower()
    speech_end = (8000 + speech.size) / 16000
    assert t_final - speech_end < 0.9, f"turn end took {t_final - speech_end:.2f}s of audio"


def test_silence_and_noise_are_not_requests(models):
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(2)
    events = run(Listener(models), (rng.standard_normal(48000) * 60).astype("<i2"))
    assert not [e for _, e in events if e["type"] == "heard.final"]


def quiet(n, rng, level=60):
    return (rng.standard_normal(n) * level).astype("<i2")


def trim(pcm, floor=300):
    """Kokoro leaves quiet at both ends; cut it, so a test's pause is the pause it says."""
    loud = np.flatnonzero(np.abs(pcm) > floor)
    return pcm[loud[0]:loud[-1] + 1]


def finals(events):
    return [e for _, e in events if e["type"] == "heard.final"]


def test_a_pause_after_a_dangling_word_does_not_end_the_turn(models, kokoro):
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(3)
    first = say16k(kokoro, "Remind me to call Yashika and")
    second = say16k(kokoro, "book a table for six.")
    audio = np.concatenate([quiet(8000, rng), first, quiet(16000, rng), second, quiet(40000, rng)])
    got = finals(run(Listener(models), audio))
    assert len(got) == 1, [e["text"] for e in got]
    assert "yashika" in got[0]["text"].lower() and "table" in got[0]["text"].lower()


def test_a_short_pause_inside_a_sentence_is_held(models, kokoro):
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(4)
    first, second = (trim(say16k(kokoro, t)) for t in ("What is the weather like", "in London tomorrow?"))
    # 600 ms of real quiet between the words: the old end of a turn, now part of the sentence.
    audio = np.concatenate([quiet(8000, rng), first, quiet(9600, rng), second, quiet(40000, rng)])
    got = finals(run(Listener(models), audio))
    assert len(got) == 1 and "london" in got[0]["text"].lower(), [e["text"] for e in got]


def test_a_real_silence_still_ends_the_turn_quickly(models, kokoro):
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(5)
    speech = say16k(kokoro, "Turn the lights on.")
    audio = np.concatenate([quiet(8000, rng), speech, quiet(40000, rng)])
    events = run(Listener(models), audio)
    t_final, final = next((t, e) for t, e in events if e["type"] == "heard.final")
    if models.turns is None:   # SAVA may end a finished sentence sooner, which is the point
        assert final["ms"]["quiet"] >= 800
    assert t_final - (8000 + speech.size) / 16000 < 1.3


def test_quiet_speech_in_the_background_does_not_open_a_turn(models, kokoro):
    """A television across the room: speech, but no louder than the room it is in."""
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(6)
    tv = [say16k(kokoro, line, "am_michael") for line in (
        "And now the weather for the weekend.", "Rain is expected across the north.",
        "Back to the studio for the latest news.", "The match ended in a draw.")]
    room = []
    for line in tv:
        room += [(line * 0.08).astype("<i2"), quiet(3200, rng, 40)]
    listener = Listener(models)
    run(listener, np.concatenate(room[:4]))   # the first seconds: the room is still being learnt
    assert not finals(run(listener, np.concatenate(room * 2)))
    near = say16k(kokoro, "Dan, what time is it?")
    got = finals(run(listener, np.concatenate([near, quiet(32000, rng, 40)])))
    assert len(got) == 1 and "time" in got[0]["text"].lower()


def test_push_to_talk_opens_for_quiet_speech(models, kokoro):
    from jarvis_voice.hearing import Listener
    rng = np.random.default_rng(7)
    soft = (say16k(kokoro, "Set a timer for ten minutes.") * 0.08).astype("<i2")
    listener = Listener(models)
    run(listener, np.concatenate([soft, quiet(3200, rng, 40)] * 3))   # the room learns it
    listener.reset()
    listener.open_gate = True
    got = finals(run(listener, np.concatenate([soft, quiet(32000, rng, 40)])))
    assert len(got) == 1 and "timer" in got[0]["text"].lower()
