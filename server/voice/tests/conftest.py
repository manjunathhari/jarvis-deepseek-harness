import os
from pathlib import Path

import numpy as np
import pytest

MODELS = os.environ.get("JARVIS_VOICE_MODELS", "")


def have_models() -> bool:
    return bool(MODELS) and (Path(MODELS) / "asr" / "encoder.onnx").is_file()


needs_models = pytest.mark.skipif(not have_models(), reason="set JARVIS_VOICE_MODELS to run with real models")


class FakeEngine:
    """Half a second of a tone per piece, with quiet at both ends like Kokoro leaves."""

    voices = ["bf_emma", "bm_george", "bm_daniel"]

    def __init__(self):
        self.calls = []

    def synth(self, text, voice, speed):
        self.calls.append((text, voice, speed))
        quiet = np.zeros(4800, dtype="<i2")
        tone = (np.sin(np.arange(12000) / 10) * 8000).astype("<i2")
        return np.concatenate([quiet, tone, quiet])


@pytest.fixture
def fake_engine():
    return FakeEngine()
