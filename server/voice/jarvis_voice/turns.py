"""SAVA (Inworld, Apache-2.0): one small model that says, every 40 ms, whether there is speech
and whether the speaker's turn has ended. It hears the shape of a sentence (its pitch falling,
its last word), so a finished request ends sooner than a fixed silence would allow, and a
pause inside a sentence is held for longer.

Loaded once and shared; each microphone gets its own `Session` (the model keeps a running
state). Plain PyTorch on the CPU, on ONE thread: measured on the server (job j22), one stream
costs 13.7-15.9 ms per 40 ms frame on one thread, but three threads under the container's CPU
limit spiked to 164 ms a frame, because the threads fight each other for the cores.

The weights file is part of the image (fetch_models pins its SHA-256); nothing is downloaded
while the service runs.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import numpy as np

log = logging.getLogger("jarvis-voice")

FRAME_MS = 40


class SavaTurns:
    """The SAVA model, loaded from a local weights file."""

    name = "sava"

    def __init__(self, weights: str, threads: int = 1):
        if not Path(weights).is_file():
            raise FileNotFoundError(f"SAVA weights not found: {weights}")
        import torch

        torch.set_num_threads(threads)
        try:
            torch.set_num_interop_threads(1)
        except RuntimeError:   # already set (a second load in the same process)
            pass
        from inworld import sava

        self._sava = sava
        self.model = sava.load(weights)   # a local path: no network, no Hub client
        self.lag = int(self.model.lookahead_frames)   # speech verdicts arrive this many frames late

    def session(self) -> Any:
        return self._sava.Session(self.model)

    def warm_up(self) -> None:
        """One second through a throwaway session, so the first real frame is not the slow one."""
        session = self.session()
        session.push(np.zeros(16000, dtype=np.float32))
        session.flush()
