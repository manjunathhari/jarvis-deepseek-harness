import asyncio
import json

import numpy as np
import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import InvalidStatus

from jarvis_voice.server import Service, Session, make_process_request
from jarvis_voice.speech import Speaker
from tests.conftest import MODELS, needs_models

TOKEN = "upstream-secret-0123456789abcdef"


async def start(engine, models=None):
    service = Service(Speaker(engine, "bm_george"), models, TOKEN)

    async def handler(ws):
        await Session(service, ws).run()

    server = await serve(handler, "127.0.0.1", 0, process_request=make_process_request(service))
    port = server.sockets[0].getsockname()[1]
    return server, f"ws://127.0.0.1:{port}"


async def next_json(ws):
    while True:
        m = await asyncio.wait_for(ws.recv(), 10)
        if isinstance(m, str):
            return json.loads(m)


async def test_refuses_a_wrong_token(fake_engine):
    server, url = await start(fake_engine)
    with pytest.raises(InvalidStatus):
        async with connect(url + "/v1", additional_headers={"Authorization": "Bearer nope"}):
            pass
    server.close()


def get_json(url, token=None):
    import urllib.error
    import urllib.request
    req = urllib.request.Request(url.replace("ws://", "http://"))
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, None


async def test_turn_records_need_the_token(fake_engine):
    server, url = await start(fake_engine)
    assert (await asyncio.to_thread(get_json, url + "/turns"))[0] == 401
    assert (await asyncio.to_thread(get_json, url + "/turns", "nope"))[0] == 401
    status, body = await asyncio.to_thread(get_json, url + "/turns", TOKEN)
    assert status == 200
    assert body["turns"] == [] and body["detector"] in ("sava", "classic")
    assert body["heardSinceStart"] == 0 and body["startedAt"] > 0
    server.close()


async def test_speaks_pieces_in_order_and_hushes(fake_engine):
    server, url = await start(fake_engine)
    async with connect(url + "/v1", additional_headers={"Authorization": f"Bearer {TOKEN}"}) as ws:
        ready = await next_json(ws)
        assert ready["type"] == "ready" and ready["voice"] == "bm_george" and ready["rate"] == 24000
        for i, text in enumerate(["Good evening, sir.", "—", "The news is ready."]):
            await ws.send(json.dumps({"v": 1, "type": "speak", "id": f"p{i}", "text": text}))
        got, audio = [], 0
        while len(got) < 5:
            m = await asyncio.wait_for(ws.recv(), 10)
            if isinstance(m, bytes):
                audio += len(m)
            else:
                f = json.loads(m)
                got.append((f["type"], f.get("id")))
        assert got == [("audio.start", "p0"), ("audio.end", "p0"), ("audio.none", "p1"),
                       ("audio.start", "p2"), ("audio.end", "p2")]
        assert audio > 0
        await ws.send(json.dumps({"v": 1, "type": "speak", "id": "x", "text": "x" * 601}))
        assert (await next_json(ws))["code"] == "BAD_FRAME"
        await ws.send(json.dumps({"v": 1, "type": "listen", "on": True}))
        assert (await next_json(ws))["code"] == "NO_HEARING"
        await ws.send(json.dumps({"v": 1, "type": "ping"}))
        assert (await next_json(ws))["type"] == "pong"
    server.close()


@needs_models
async def test_hears_through_the_socket(fake_engine):
    from jarvis_voice.hearing import Models
    from jarvis_voice.speech import KokoroEngine
    models = Models(f"{MODELS}/asr", f"{MODELS}/silero_vad.onnx")
    kokoro = KokoroEngine(f"{MODELS}/kokoro-v1.0.onnx", f"{MODELS}/voices-v1.0.bin")
    pcm24 = kokoro.synth("What's on my calendar tomorrow?", "bf_emma", 1.0).astype(np.float32)
    speech = np.interp(np.arange(0, pcm24.size, 1.5), np.arange(pcm24.size), pcm24).astype("<i2")
    audio = np.concatenate([np.zeros(8000, "<i2"), speech, np.zeros(24000, "<i2")])
    server, url = await start(fake_engine, models)
    headers = {"Authorization": f"Bearer {TOKEN}", "X-Jarvis-Device": "mypc"}
    async with connect(url + "/v1", additional_headers=headers) as ws:
        assert (await next_json(ws))["hearing"] is True
        await ws.send(json.dumps({"v": 1, "type": "listen", "on": True}))
        for i in range(0, audio.size, 640):
            await ws.send(audio[i:i + 640].tobytes())
        kinds = []
        while True:
            f = await next_json(ws)
            kinds.append(f["type"])
            if f["type"] == "heard.final":
                assert "calendar tomorrow" in f["text"].lower()
                break
        assert kinds[0] == "speech.start"
    status, body = await asyncio.to_thread(get_json, url + "/turns", TOKEN)
    assert status == 200
    [rec] = body["turns"]
    assert rec["device"] == "mypc" and rec["heard"] is True and rec["words"] >= 4
    assert rec["seq"] == 1 and body["heardSinceStart"] == 1
    assert rec["why"] and rec["quietMs"] > 0
    assert "text" not in rec   # numbers only, never the words
    server.close()


def test_listen_may_open_the_gate_for_push_to_talk():
    import pytest as _pytest
    from jarvis_voice.server import parse
    assert parse('{"v":1,"type":"listen","on":true,"open":true}')["open"] is True
    assert "open" not in parse('{"v":1,"type":"listen","on":true}')
    with _pytest.raises(ValueError):
        parse('{"v":1,"type":"listen","on":true,"open":"yes"}')
