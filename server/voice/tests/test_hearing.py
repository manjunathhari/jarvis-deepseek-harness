"""Real models only: George speaks a request, the listener hears it."""

import numpy as np
import pytest

from tests.conftest import MODELS, needs_models

pytestmark = [needs_models, pytest.mark.models]


@pytest.fixture(scope="module")
def models():
    from jarvis_voice.hearing import Models
    return Models(f"{MODELS}/asr", f"{MODELS}/silero_vad.onnx")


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
