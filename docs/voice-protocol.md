# Jarvis voice (v1)

Jarvis listens and George answers out loud. Hearing and George's voice run on the server.
The PC only records the microphone and plays the sound.

```
PC: orb page ── mic (getUserMedia, echo cancellation) ──▶ Rust app ──WebSocket /v1/voice──▶ jarvis-gate :8790
     ▲  plays George (Web Audio, same page)                                                     │ localhost
     └──────────────────────────────── speech (16-bit PCM, 24 kHz) ◀────────────── jarvis-voice :8792 (Python)
                                                                                         ├─ hearing: Silero VAD + streaming Zipformer (sherpa-onnx, Kroko English)
                                                                                         └─ Dan: Kokoro v1.0, bm_daniel, en-GB   
```

The conversation itself is unchanged: what Jarvis heard is sent to the brain as a normal `say`
on `/v1` (docs/relay-protocol.md), and the reply's `text` deltas are cut into pieces and sent
back to the voice to be spoken. No database is in the live path, and nothing heard or said is
stored or logged (counts and timings only).

## Why it is built this way

- **Mic and speaker in the same web view.** WebView2's echo cancellation hears George, so his
  voice does not come back through the microphone and Jarvis can be talked over.
- **Streaming hearing.** Words are recognised while the user talks. When the speech detector has
  heard 600 ms of quiet, the stream is flushed (about 40 ms) and the text is final: about 0.75 s
  after the last word. (Tauri's web view has no browser speech recognition, which is what made
  web-assistant fast.)
- **Pieces and a filler** (from web-assistant's widget.js). The first piece is the first
  sentence (or its first clause), later pieces grow (8, 10, 14, 18, 24, 32 words) so each is made
  while the one before plays. If George has not started 1.2 s after the user stopped, a short
  filler ("One moment.") plays and the answer follows straight after it.

Measured with `server/test/run-voice-e2e.sh` (4-CPU container, brain pretending to answer
800 ms after the request): text final at 0.76 s, filler at 1.23 to 1.36 s, the answer's first
word right after the filler (about 2.3 s). Kokoro made the 3-word first piece in about 0.6 s and
a 10-word piece in about 1 s.

## Connection

- URL: the conversation's URL plus `/voice`, e.g. `ws://jarvis-brain:8790/v1/voice`.
- Same `Authorization: Bearer <device token>` and Tailscale check as `/v1`.
- The gate reaches jarvis-voice on `ws://127.0.0.1:8792/v1` with `JARVIS_UPSTREAM_TOKEN`.
- If jarvis-voice is down the gate answers `{"type":"error","code":"VOICE_OFFLINE"}` and closes.
  Text chat keeps working; the orb retries every 2 to 15 s.

## PC → server

| frame | meaning |
|---|---|
| binary | microphone audio: 16 kHz 16-bit mono little-endian PCM, at most 16 KiB a frame, at most about real time (the gate drops faster audio) |
| `{"v":1,"type":"listen","on":true}` | start or stop hearing (also resets it) |
| `{"v":1,"type":"speak","id":"t3-1","text":"Good evening, sir."}` | say one piece (1 to 600 characters); optional `voice` (a Kokoro name) and `speed` (0.5 to 2.0, the service clamps to 0.7 to 1.3) |
| `{"v":1,"type":"hush"}` | drop every piece not yet sent and stop sending the current one |
| `{"v":1,"type":"ping","at":0}` | answered with `pong` |

The gate allows at most 240 `speak` frames a minute.

## Server → PC

| frame | meaning |
|---|---|
| `ready` | `voice`, `speed`, `voices`, `rate` (24000), `micRate` (16000), `hearing` (false if the hearing models are missing) |
| `speech.start` | someone started talking (the orb dips George's volume) |
| `heard.partial` | `text` so far |
| `heard.final` | `text` of the finished turn, `ms` (`speech`, `flush`) |
| `heard.none` | the turn was only noise ("hmm") |
| `audio.start` | `id`, `rate`, `bytes`, `makeMs`; then binary frames of 16-bit PCM (at most 64 KiB each) |
| `audio.end` | `id`: the piece is complete |
| `audio.none` | `id`: nothing to say in that piece (only symbols, or a code block) |
| `error` | `code`, `message`, maybe `id` |

Pieces come back in the order they were sent. Each is trimmed to 30 ms of quiet before and
180 ms after, so pieces join without gaps. The last 96 pieces are cached (fillers and greetings
are made once).

## Talking over George

- "stop", "wait", "cancel", "quiet"…: George stops and the reply is cancelled.
- "yeah", "okay", "right"…: George dips and carries on (an idea from the dsh-voice-mode plugin).
- Anything else: George stops and Jarvis answers the new request.
- If the web view reports echo cancellation off, only stop words, Esc or a click on the orb
  interrupt George, so he cannot interrupt himself through the speakers.
- Esc or a click on the orb while George talks silences him.

## Settings (server, compose environment)

| variable | default | |
|---|---|---|
| `JARVIS_VOICE_NAME` | `bm_daniel` | any Kokoro v1.0 voice |
| `JARVIS_VOICE_SPEED` | `1.0` | 0.7 to 1.3 |
| `JARVIS_END_OF_TURN_MS` | `600` | quiet that ends a turn, 300 to 2000 |
| `JARVIS_VOICE_THREADS` | `3` | CPU threads for Kokoro; keep equal to the service's `cpus` limit (more threads than CPUs made pieces 2 to 3 times slower on the VPS) |

On the PC: the mic button in the middle of the voice line under the orb, or Ctrl+Shift+Space, turns voice on and off.
The choice is remembered.

## Models (baked into the jarvis-voice image, SHA-256 pinned in `fetch_models.py`)

- Kokoro v1.0 (`kokoro-v1.0.onnx`, `voices-v1.0.bin`): Apache-2.0. Its phonemes come from
  espeak-ng (GPL-3.0), fine for personal use; check before Jarvis is offered to others.
- Kroko streaming English Zipformer, sherpa-onnx build: Banafo's free community model,
  CC-BY-SA (credit Kroko ASR, huggingface.co/Banafo/Kroko-ASR). Fine for Jarvis; their paid
  models are more accurate if ever needed.
- Silero VAD: MIT.
