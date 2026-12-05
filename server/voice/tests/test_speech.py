import numpy as np
import pytest

from jarvis_voice.speech import SAMPLE_RATE, Speaker, trim_silence


def test_trim_keeps_short_gaps():
    pcm = np.concatenate([np.zeros(24000, "<i2"), np.full(1000, 5000, "<i2"), np.zeros(24000, "<i2")])
    out = trim_silence(pcm)
    assert out.size == int(0.03 * SAMPLE_RATE) + 1000 + int(0.18 * SAMPLE_RATE)


def test_speaks_caches_and_checks(fake_engine):
    s = Speaker(fake_engine, "bm_george")
    a = s.speak("Good evening, sir.")
    assert a.pcm and not a.cached and len(a.pcm) < 2 * (4800 * 2 + 12000)
    b = s.speak("Good  evening, sir.")
    assert b.cached and b.pcm == a.pcm and len(fake_engine.calls) == 1
    assert s.speak("—").pcm == b""
    with pytest.raises(ValueError):
        s.speak("hi", voice="xx_nobody")
    s.speak("hi", speed=5)
    assert fake_engine.calls[-1][2] == 1.3


def test_unknown_default_voice(fake_engine):
    with pytest.raises(ValueError):
        Speaker(fake_engine, "af_nobody")
