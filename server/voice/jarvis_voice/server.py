"""Jarvis voice service: George's voice and streaming hearing, on localhost behind jarvis-gate.

    python -m jarvis_voice.server

The PC's orb reaches it only through the gate (`/v1/voice`), which checks the device token and
every frame. The protocol is in docs/voice-protocol.md. In short, on one WebSocket:

    PC -> here   binary: microphone, 16 kHz 16-bit mono PCM
                 {"type":"listen","on":true|false,"open"?:true|false}   open: push-to-talk,
                                                       any speech starts a turn
                 {"type":"speak","id":"p1","text":"...","voice"?,"speed"?}
                 {"type":"hush"}                       drop queued and playing pieces
    here -> PC   {"type":"ready",...}
                 {"type":"speech.start"} / {"type":"heard.partial","text"} /
                 {"type":"heard.final","text","ms"} / {"type":"heard.none"}
                 {"type":"audio.start","id","rate"} binary... {"type":"audio.end","id"}
                 {"type":"audio.none","id"}             nothing to say in that piece

Settings (environment):
    JARVIS_VOICE_LISTEN     host:port (127.0.0.1:8792)
    JARVIS_UPSTREAM_TOKEN   the gate's secret; required
    JARVIS_VOICE_MODELS     folder with the model files (/models)
    JARVIS_VOICE_NAME       Kokoro voice (bm_daniel, Dan)
    JARVIS_VOICE_SPEED      0.7 to 1.3 (1.0)
    JARVIS_END_OF_TURN_MS   quiet that ends a finished-sounding turn, 300 to 2000 (800)
    JARVIS_HOLD_MS          quiet that ends a turn stopping on "and", "the"..., 300 to 4000 (1600)
    JARVIS_SPEECH_MARGIN_DB how far above the room's background speech must be, 0 to 30 (6; 0 off)
    JARVIS_VOICE_THREADS    CPU threads for George's voice; match the container's CPU limit (3)
    JARVIS_TURN_DETECTOR    who decides a turn is over: sava (default) or classic (Silero and a
                            fixed silence; also used when SAVA's model cannot be loaded)
    JARVIS_TURN_THRESHOLD   SAVA: how sure it must be that the turn ended, 0.5 to 0.99 (0.9)
    JARVIS_SAVA_MIN_PAUSE_MS SAVA: the shortest pause a finished sentence may end on, 120 to 1000 (200)
    JARVIS_SAVA_HOLD_BELOW  SAVA: below this the sentence goes on and is held, 0 to 0.5 (0.1)
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import os
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from http import HTTPStatus
from typing import Any

from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from jarvis_voice.hearing import HearingSettings, Listener, Models
from jarvis_voice.speech import DEFAULT_VOICE, SAMPLE_RATE, KokoroEngine, Speaker
from jarvis_voice.turns import SavaTurns

log = logging.getLogger("jarvis-voice")

PROTOCOL = 1
AUDIO_CHUNK = 16 * 1024        # bytes per binary frame going to the PC (about 0.34 s)
MAX_QUEUE = 64                 # pieces waiting to be spoken
MAX_MIC_FRAME = 16 * 1024
MAX_ID = 128
MAX_TEXT = 600
TURN_RECORDS = 50              # how many turn records /turns keeps (numbers only, no words)


def env(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value or default


@dataclass
class Service:
    speaker: Speaker
    models: Models | None
    token: str
    hearing: HearingSettings = field(default_factory=HearingSettings)
    speech_pool: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(1, "speech"))
    started: float = field(default_factory=time.monotonic)
    turns: deque = field(default_factory=lambda: deque(maxlen=TURN_RECORDS))
    started_at: int = field(default_factory=lambda: int(time.time() * 1000))
    seq: int = 0                 # turn records since start (the relay's cursor)
    heard_since_start: int = 0   # turns with words since start (noise not counted)

    def note_turn(self, event: dict[str, Any], end: dict[str, Any], device: str) -> None:
        """Keep a record of how a turn ended, for Dan's voice_turns tool. Numbers only: never
        the words that were heard."""
        ms = event.get("ms", {})
        self.seq += 1
        if event["type"] == "heard.final":
            self.heard_since_start += 1
        self.turns.append({
            "seq": self.seq, "at": int(time.time() * 1000), "device": device,
            "heard": event["type"] == "heard.final",
            "words": len(event.get("text", "").split()),
            "speechMs": ms.get("speech"), "quietMs": ms.get("quiet"),
            "detector": end.get("detector"), "why": end.get("why"), "turn": end.get("turn"),
        })

    def turns_report(self) -> dict[str, Any]:
        h = self.hearing
        return {"detector": h.detector, "endOfTurnMs": h.end_of_turn_ms, "holdMs": h.hold_ms,
                "turnThreshold": h.turn_threshold, "minPauseMs": h.sava_min_pause_ms,
                "holdBelow": h.sava_hold_below, "startedAt": self.started_at,
                "heardSinceStart": self.heard_since_start, "turns": list(self.turns)}

    def health(self) -> dict[str, Any]:
        return {"ok": True, "voice": self.speaker.default_voice, "hearing": self.models is not None}


def response(status: HTTPStatus, body: dict[str, Any]) -> Response:
    data = json.dumps(body).encode()
    headers = Headers([("Content-Type", "application/json"), ("Content-Length", str(len(data)))])
    return Response(status.value, status.phrase, headers, data)


def make_process_request(service: Service):
    def process_request(_conn: ServerConnection, request: Request) -> Response | None:
        if request.path == "/health":
            return response(HTTPStatus.OK, service.health())
        if request.path not in ("/v1", "/turns"):
            return response(HTTPStatus.NOT_FOUND, {"error": "not found"})
        auth = request.headers.get("Authorization", "")
        if not hmac.compare_digest(auth.encode(), f"Bearer {service.token}".encode()):
            return response(HTTPStatus.UNAUTHORIZED, {"error": "bad token"})
        if request.path == "/turns":   # Dan's voice_turns tool (the relay, on localhost)
            return response(HTTPStatus.OK, service.turns_report())
        return None

    return process_request


def parse(raw: str) -> dict[str, Any]:
    """Validate one control frame from the PC (the gate already did; this is the second check)."""
    frame = json.loads(raw)
    if not isinstance(frame, dict) or frame.get("v") != PROTOCOL:
        raise ValueError("unsupported frame")
    kind = frame.get("type")
    if kind == "speak":
        fid, text = frame.get("id"), frame.get("text")
        if not (isinstance(fid, str) and 0 < len(fid) <= MAX_ID):
            raise ValueError("speak needs an id")
        if not (isinstance(text, str) and 0 < len(text) <= MAX_TEXT):
            raise ValueError(f"speak text must be 1 to {MAX_TEXT} characters")
        if "voice" in frame and not isinstance(frame["voice"], str):
            raise ValueError("voice must be a string")
        if "speed" in frame and not isinstance(frame["speed"], (int, float)):
            raise ValueError("speed must be a number")
    elif kind == "listen":
        if not isinstance(frame.get("on"), bool):
            raise ValueError("listen needs on: true or false")
        if "open" in frame and not isinstance(frame["open"], bool):
            raise ValueError("open must be true or false")
    elif kind not in ("hush", "ping"):
        raise ValueError("unknown frame type")
    return frame


class Session:
    """One PC connection."""

    def __init__(self, service: Service, ws: ServerConnection):
        self.service = service
        self.ws = ws
        self.listening = False
        self.listener = Listener(service.models, service.hearing) if service.models else None
        self.hear_pool = ThreadPoolExecutor(1, "hearing")
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(MAX_QUEUE)
        self.generation = 0
        self.send_lock = asyncio.Lock()
        name = (ws.request.headers.get("X-Jarvis-Device", "") if ws.request else "")[:32]
        self.device = name if name and all(c.isalnum() or c in "-_" for c in name) else "unknown"

    async def send(self, frame: dict[str, Any]) -> None:
        async with self.send_lock:
            await self.ws.send(json.dumps({"v": PROTOCOL, **frame}))

    async def run(self) -> None:
        speaker = self.service.speaker
        await self.send({
            "type": "ready", "voice": speaker.default_voice, "speed": speaker.default_speed,
            "voices": speaker.engine.voices, "rate": SAMPLE_RATE, "micRate": 16000,
            "hearing": self.listener is not None,
            "gate": True,   # listen may carry open (push-to-talk skips the room's loudness bar)
        })
        speaking = asyncio.create_task(self.speak_loop())
        try:
            async for message in self.ws:
                if isinstance(message, bytes):
                    await self.on_audio(message)
                else:
                    await self.on_control(message)
        except ConnectionClosed:
            pass
        finally:
            speaking.cancel()
            self.hear_pool.shutdown(wait=False, cancel_futures=True)

    async def on_audio(self, data: bytes) -> None:
        if not self.listening or self.listener is None or len(data) > MAX_MIC_FRAME:
            return
        loop = asyncio.get_running_loop()
        events = await loop.run_in_executor(self.hear_pool, self.listener.feed, data)
        for event in events:
            if event["type"] in ("heard.final", "heard.none"):
                self.service.note_turn(event, self.listener.last_end, self.device)
            if event["type"] == "heard.final":
                end = self.listener.last_end
                log.info("heard: words=%d speech_ms=%d quiet_ms=%d flush_ms=%d floor_db=%.0f "
                         "detector=%s why=%s turn=%s",
                         len(event["text"].split()), event["ms"]["speech"], event["ms"]["quiet"],
                         event["ms"]["flush"], self.listener.floor_db(), end.get("detector", "-"),
                         end.get("why", "-"), end.get("turn", "-"))
            await self.send(event)

    async def on_control(self, raw: str) -> None:
        try:
            frame = parse(raw)
        except (ValueError, json.JSONDecodeError) as e:
            await self.send({"type": "error", "code": "BAD_FRAME", "message": str(e)})
            return
        kind = frame["type"]
        if kind == "listen":
            self.listening = frame["on"] and self.listener is not None
            if self.listener is not None:
                await asyncio.get_running_loop().run_in_executor(self.hear_pool, self.listener.reset)
                self.listener.open_gate = bool(frame.get("open", False))
            if frame["on"] and self.listener is None:
                await self.send({"type": "error", "code": "NO_HEARING", "message": "Hearing is not available."})
        elif kind == "speak":
            try:
                self.queue.put_nowait({**frame, "generation": self.generation})
            except asyncio.QueueFull:
                await self.send({"type": "error", "code": "BUSY", "message": "Too much to say at once.", "id": frame["id"]})
        elif kind == "hush":
            self.generation += 1
            while not self.queue.empty():
                self.queue.get_nowait()
        elif kind == "ping":
            await self.send({"type": "pong", "at": int(time.time() * 1000)})

    async def speak_loop(self) -> None:
        loop = asyncio.get_running_loop()
        speaker = self.service.speaker
        while True:
            job = await self.queue.get()
            if job["generation"] != self.generation:
                continue
            t0 = time.monotonic()
            try:
                spoken = await loop.run_in_executor(
                    self.service.speech_pool, speaker.speak, job["text"], job.get("voice"), job.get("speed"))
            except Exception as e:  # a bad piece must not end the voice
                log.warning("speak failed: %s", type(e).__name__)
                await self.send({"type": "error", "code": "SPEAK_FAILED", "message": "I couldn't say that piece.", "id": job["id"]})
                continue
            if job["generation"] != self.generation:
                continue
            if not spoken.pcm:
                await self.send({"type": "audio.none", "id": job["id"]})
                continue
            ms = int((time.monotonic() - t0) * 1000)
            log.info("spoke: chars=%d make_ms=%d cached=%s", len(job["text"]), ms, spoken.cached)
            await self.send({"type": "audio.start", "id": job["id"], "rate": SAMPLE_RATE,
                             "bytes": len(spoken.pcm), "makeMs": ms})
            for i in range(0, len(spoken.pcm), AUDIO_CHUNK):
                if job["generation"] != self.generation:
                    break
                async with self.send_lock:
                    await self.ws.send(spoken.pcm[i:i + AUDIO_CHUNK])
            await self.send({"type": "audio.end", "id": job["id"]})


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    token = env("JARVIS_UPSTREAM_TOKEN", "")
    if len(token) < 24:
        raise SystemExit("JARVIS_UPSTREAM_TOKEN (24+ characters) is required")
    models_dir = env("JARVIS_VOICE_MODELS", "/models")
    threads = min(16, max(1, int(env("JARVIS_VOICE_THREADS", "3"))))
    engine = KokoroEngine(f"{models_dir}/kokoro-v1.0.onnx", f"{models_dir}/voices-v1.0.bin", threads)
    speaker = Speaker(engine, env("JARVIS_VOICE_NAME", DEFAULT_VOICE), float(env("JARVIS_VOICE_SPEED", "1.0")))
    detector = env("JARVIS_TURN_DETECTOR", "sava").lower()
    if detector not in ("sava", "classic"):
        log.error("JARVIS_TURN_DETECTOR=%s is not sava or classic: using classic", detector)
        detector = "classic"
    turns = None
    if detector == "sava":
        try:
            turns = SavaTurns(f"{models_dir}/sava.safetensors", threads=1)
        except Exception as e:  # missing file, torch missing or broken: Dan still hears
            log.error("SAVA off, using the classic turn detector: %s: %s", type(e).__name__, e)
            detector = "classic"
    try:
        models: Models | None = Models(f"{models_dir}/asr", f"{models_dir}/silero_vad.onnx", turns=turns)
    except FileNotFoundError as e:
        log.error("hearing off: %s", e)
        models = None
    end_ms = min(2000, max(300, int(env("JARVIS_END_OF_TURN_MS", "800"))))
    hold_ms = min(4000, max(end_ms, int(env("JARVIS_HOLD_MS", "1600"))))
    margin = min(30.0, max(0.0, float(env("JARVIS_SPEECH_MARGIN_DB", "6"))))
    turn_threshold = min(0.99, max(0.5, float(env("JARVIS_TURN_THRESHOLD", "0.9"))))
    min_pause = min(1000, max(120, int(env("JARVIS_SAVA_MIN_PAUSE_MS", "200"))))
    hold_below = min(0.5, max(0.0, float(env("JARVIS_SAVA_HOLD_BELOW", "0.1"))))
    hearing = HearingSettings(end_of_turn_ms=end_ms, hold_ms=hold_ms, margin_db=margin,
                              detector=detector, turn_threshold=turn_threshold,
                              sava_min_pause_ms=min_pause, sava_hold_below=hold_below)
    service = Service(speaker, models, token, hearing)
    # Warm up so the first real piece and the first turn are not the slow ones.
    loop = asyncio.get_running_loop()
    await loop.run_in_executor(service.speech_pool, speaker.speak, "Ready.")
    if models is not None:
        await loop.run_in_executor(None, models.warm_up)
    host, _, port = env("JARVIS_VOICE_LISTEN", "127.0.0.1:8792").rpartition(":")

    async def handler(ws: ServerConnection) -> None:
        log.info("orb connected")
        await Session(service, ws).run()
        log.info("orb disconnected")

    async with serve(handler, host, int(port), process_request=make_process_request(service),
                     max_size=64 * 1024, ping_interval=20, ping_timeout=20):
        log.info("jarvis-voice ready on %s:%s (voice %s, hearing %s, end %d ms, hold %d ms, margin %.0f dB, "
                 "turns %s%s)", host, port, speaker.default_voice, "on" if models else "off", end_ms, hold_ms,
                 margin, detector,
                 f" threshold {turn_threshold:.2f} min pause {min_pause} ms hold below {hold_below:.2f}"
                 if detector == "sava" else "")
        await asyncio.Future()


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(main())
