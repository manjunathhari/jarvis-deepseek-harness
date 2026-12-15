"""The SAVA end-of-turn policy, with a fake recognizer and a fake SAVA (no models needed).

The fake SAVA calls a 40 ms frame speech when it is loud, delivers that verdict `lag` frames
late like the real one, and reports whatever end-of-turn probability the test sets.
"""

from collections import deque

import numpy as np
import pytest

from jarvis_voice.hearing import HearingSettings, Listener

RATE = 16000


class FakeFrames:
    def __init__(self, speech, turn):
        self.speech, self.turn = np.array(speech, dtype=np.float32), np.array(turn, dtype=np.float32)

    def __len__(self):
        return self.speech.size


class FakeSession:
    def __init__(self, owner):
        self.owner = owner
        self.pending = np.zeros(0, dtype=np.float32)
        self.late = deque([0.0] * owner.lag)

    def push(self, samples):
        self.pending = np.concatenate([self.pending, samples])
        speech, turn = [], []
        while self.pending.size >= 640:
            frame, self.pending = self.pending[:640], self.pending[640:]
            self.late.append(0.95 if np.abs(frame).mean() > 0.05 else 0.02)
            speech.append(self.late.popleft())
            turn.append(self.owner.turn_p)
        return FakeFrames(speech, turn)


class FakeTurns:
    name = "sava"
    lag = 3

    def __init__(self, turn_p=0.95):
        self.turn_p = turn_p

    def session(self):
        return FakeSession(self)

    def warm_up(self):
        pass


class FakeStream:
    def accept_waveform(self, rate, samples):
        pass

    def input_finished(self):
        pass


class FakeRecognizer:
    def __init__(self, text):
        self.text = text

    def create_stream(self):
        return FakeStream()

    def is_ready(self, stream):
        return False

    def decode_stream(self, stream):
        pass

    def get_result(self, stream):
        return self.text


class FakeVad:
    """Silero's stand-in: loud is speech, once it has lasted 300 ms (10 windows)."""

    def __init__(self):
        self.run = 0

    def accept_waveform(self, w):
        self.run = self.run + 1 if np.abs(w).mean() > 0.05 else 0

    def is_speech_detected(self):
        return self.run >= 10

    def empty(self):
        return True

    def pop(self):
        pass

    def reset(self):
        self.run = 0


class FakeModels:
    def __init__(self, text="turn the lights on", turns=None):
        self.recognizer = FakeRecognizer(text)
        self.turns = turns

    def vad(self, settings):
        return FakeVad()


def tone(seconds):
    n = int(seconds * RATE)
    return (np.sin(np.arange(n) / 5) * 12000).astype("<i2")


def hush(seconds):
    return np.zeros(int(seconds * RATE), dtype="<i2")


def end_after_speech(listener, audio, speech_end_s):
    """Seconds of audio between the end of the speech and the turn's end, and the events."""
    events = []
    for i in range(0, audio.size, 320):
        for e in listener.feed(audio[i:i + 320].tobytes()):
            events.append(((i + 320) / RATE, e))
    finals = [(t, e) for t, e in events if e["type"] == "heard.final"]
    return [t - speech_end_s for t, _ in finals], events


def test_sava_ends_a_finished_sentence_soon():
    listener = Listener(FakeModels(turns=FakeTurns(0.95)))
    assert listener.detector == "sava"
    delays, _ = end_after_speech(listener, np.concatenate([hush(0.5), tone(1.5), hush(3)]), 2.0)
    assert len(delays) == 1
    # min pause 200 ms (+ a frame or two of rounding), far before classic's 800 ms
    assert 0.15 <= delays[0] <= 0.35, delays
    assert listener.last_end["why"] == "turn"


def test_sava_sure_it_goes_on_waits_the_longest_pause():
    listener = Listener(FakeModels(turns=FakeTurns(0.05)))
    delays, _ = end_after_speech(listener, np.concatenate([hush(0.5), tone(1.5), hush(3)]), 2.0)
    assert len(delays) == 1 and 1.55 <= delays[0] <= 1.75, delays
    assert listener.last_end["why"] == "silence"


def test_sava_unsure_keeps_the_classic_timing():
    listener = Listener(FakeModels(turns=FakeTurns(0.3)))
    delays, _ = end_after_speech(listener, np.concatenate([hush(0.5), tone(1.5), hush(3)]), 2.0)
    assert len(delays) == 1 and 0.78 <= delays[0] <= 0.9, delays
    assert listener.last_end["why"] == "pause"


def test_sava_holds_a_pause_inside_a_sentence():
    listener = Listener(FakeModels(turns=FakeTurns(0.05)))
    audio = np.concatenate([hush(0.5), tone(1.0), hush(1.0), tone(1.0), hush(3)])
    delays, events = end_after_speech(listener, audio, 3.5)
    assert len(delays) == 1, events
    assert sum(1 for _, e in events if e["type"] == "speech.start") == 1


def test_sava_is_not_believed_early_on_a_dangling_word():
    listener = Listener(FakeModels(text="remind me to call yashika and", turns=FakeTurns(0.95)))
    delays, _ = end_after_speech(listener, np.concatenate([hush(0.5), tone(1.5), hush(3)]), 2.0)
    assert len(delays) == 1 and 0.78 <= delays[0] <= 0.95, delays


def test_sava_ignores_a_short_knock():
    listener = Listener(FakeModels(turns=FakeTurns(0.95)))
    delays, events = end_after_speech(listener, np.concatenate([hush(0.5), tone(0.15), hush(2)]), 0.65)
    assert not delays and not [e for _, e in events if e["type"] == "speech.start"]


def test_classic_when_sava_is_not_loaded_or_not_chosen():
    assert Listener(FakeModels(turns=None)).detector == "classic"
    listener = Listener(FakeModels(turns=FakeTurns()), HearingSettings(detector="classic"))
    assert listener.detector == "classic"
    delays, _ = end_after_speech(listener, np.concatenate([hush(0.5), tone(1.5), hush(3)]), 2.0)
    # 800 ms less the 250 ms classic adds for Silero's own late "no speech" (the fake is on time)
    assert len(delays) == 1 and 0.5 <= delays[0] <= 0.65, delays
    assert listener.last_end == {"detector": "classic", "why": "silence"}


def test_reset_starts_a_new_sava_stream():
    turns = FakeTurns()
    listener = Listener(FakeModels(turns=turns))
    first = listener._sava
    listener.reset()
    assert listener._sava is not first


@pytest.mark.parametrize("threshold,why", [(0.9, "turn"), (0.99, "pause")])
def test_the_threshold_is_a_setting(threshold, why):
    listener = Listener(FakeModels(turns=FakeTurns(0.95)), HearingSettings(turn_threshold=threshold))
    end_after_speech(listener, np.concatenate([hush(0.5), tone(1.5), hush(3)]), 2.0)
    assert listener.last_end["why"] == why


def test_a_sava_failure_mid_stream_falls_back_to_classic():
    turns = FakeTurns(0.95)
    listener = Listener(FakeModels(turns=turns))
    end_after_speech(listener, np.concatenate([hush(0.5), tone(0.5)]), 1.0)

    def broken(samples):
        raise RuntimeError("boom")
    listener._sava.push = broken
    delays, _ = end_after_speech(listener, np.concatenate([tone(1.0), hush(3)]), 1.0)
    assert listener.detector == "classic" and len(delays) == 1


class DeafSession(FakeSession):
    """SAVA that never calls a frame speech (a sound Silero hears as speech and SAVA does not)."""

    def push(self, samples):
        frames = super().push(samples)
        frames.speech[:] = 0.02
        return frames


class DeafTurns(FakeTurns):
    def session(self):
        return DeafSession(self)


def test_a_turn_after_minutes_of_quiet_is_not_ended_by_that_quiet():
    # SAVA's quiet count ran on for a minute before Silero opened this turn: it once ended the
    # turn at once and reported the minute as its pause (a 193 s "wait" in the night's report).
    listener = Listener(FakeModels(turns=DeafTurns(0.95)))
    delays, events = end_after_speech(listener, np.concatenate([hush(60), tone(3.0), hush(3)]), 63.0)
    finals = [e for _, e in events if e["type"] == "heard.final"]
    assert len(finals) == 1, [e["ms"] for e in finals]
    assert sum(1 for _, e in events if e["type"] == "speech.start") == 1
    assert finals[0]["ms"]["quiet"] <= finals[0]["ms"]["speech"]
    assert 0 <= delays[0] <= 0.4, delays


def test_sava_still_ends_soon_after_long_quiet_before_the_turn():
    listener = Listener(FakeModels(turns=FakeTurns(0.95)))
    delays, _ = end_after_speech(listener, np.concatenate([hush(60), tone(1.5), hush(3)]), 61.5)
    assert len(delays) == 1 and 0.15 <= delays[0] <= 0.35, delays
    assert listener.last_end["why"] == "turn"
