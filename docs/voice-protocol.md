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
- **Streaming hearing.** Words are recognised while the user talks. The turn ends after 800 ms
  of quiet when the words so far sound finished, or 1.6 s when they stop on a word a sentence
  cannot end on ("and", "the", "to"); then the stream is flushed (about 40 ms) and the text is
  final. A turn opens only on speech that lasts 300 ms and is 6 dB louder than the room's
  background. Details: [turn-taking.md](turn-taking.md). (Tauri's web view has no browser speech recognition, which is what made
  web-assistant fast.)
- **Pieces and a filler** (from web-assistant's widget.js). The first piece is the first
  sentence (or its first clause), later pieces grow (8, 10, 14, 18, 24, 32 words) so each is made
  while the one before plays.
- **While Dan thinks** (Settings on each device, `dan.waitSound`): a low **tone** (the default,
  `app/ui/wait-tone.js`), a **filler line**, or nothing. The tone fades in over 1.5 s from the
  same moment a filler would play, and fades out over 600 ms as Dan's first sound starts under
  it; it also stops when the user talks again, when the reply has nothing to say aloud, and
  after 45 s.
- **Fillers** (`app/ui/filler.js`, played by `voice.js`, the same on the PC orb and the phone).
  If Dan has not started 1.5 s after the user stopped talking, one short filler plays: "One
  moment.", "Let me see." or "Just a second.", never the same one twice in a row. No filler
  starts once the reply's first words (text) have arrived, since his sound follows within about
  a second. If a filler is playing when the answer's first sound is ready, it fades out over
  80 ms and the answer starts there. "Start after" 1, 1.5, 2 or 3 s (`dan.fillerAfter`, 0 =
  never) counts from when the user stopped, using the quiet the server waited (`ms.quiet`). With Opus, Dan's first
  text usually takes 2.7 to 3.2 s, so most spoken replies still get a filler at 1.5 s; set 3 s
  or Off for fewer.

Measured before the filler rules above (filler then at 1.2 s, played to the end) with `server/test/run-voice-e2e.sh` (4-CPU container, brain pretending to answer
800 ms after the request): text final at 0.76 s, filler at 1.23 to 1.36 s, the answer's first
word right after the filler (about 2.3 s). Kokoro made the 3-word first piece in about 0.6 s and
a 10-word piece in about 1 s.

### Checking fillers on a real phone (and the PC)

1. Settings > Fillers: the switch is on and "Filler after" shows 1.5 s.
2. Say "Dan?" If "Yes, sir?" starts within 1.5 s, no filler plays. (With Opus it often starts
   later; then exactly one filler plays and is cut off as he starts.)
3. Ask something slow ("What's the news in Bengaluru?"): exactly one filler, then the answer,
   never both voices at once, and no long filler tail before the answer.
4. Ask 10 slow questions in a row: the filler line never repeats twice running.
5. Turn the switch off: ask again, no filler at all. Turn it on, set 3 s: fillers only on
   replies slower than 3 s.
6. Repeat 2 to 5 on the PC orb.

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
| `{"v":1,"type":"listen","on":true,"open"?:true}` | start or stop hearing (also resets it). `open` (push-to-talk, only to a server whose `ready` has `gate`): any speech starts a turn, however loud the room |
| `{"v":1,"type":"speak","id":"t3-1","text":"Good evening, sir."}` | say one piece (1 to 600 characters); optional `voice` (a Kokoro name) and `speed` (0.5 to 2.0, the service clamps to 0.7 to 1.3) |
| `{"v":1,"type":"hush"}` | drop every piece not yet sent and stop sending the current one |
| `{"v":1,"type":"ping","at":0}` | answered with `pong` |

The gate allows at most 240 `speak` frames a minute.

## Server → PC

| frame | meaning |
|---|---|
| `ready` | `voice`, `speed`, `voices`, `rate` (24000), `micRate` (16000), `hearing` (false if the hearing models are missing), `gate` (listen takes `open`) |
| `speech.start` | someone started talking (the orb dips George's volume) |
| `heard.partial` | `text` so far |
| `heard.final` | `text` of the finished turn, `ms` (`speech`, `quiet` waited before ending, `flush`) |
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

## Turn records (`GET /turns`, relay only)

`GET /turns` with `Authorization: Bearer <upstream token>` answers JSON:
`{detector, endOfTurnMs, holdMs, turnThreshold, minPauseMs, holdBelow, startedAt, heardSinceStart, turns: [...]}`,
the last 50 turns, oldest first, each `{seq, at, device, heard, words, speechMs, quietMs,
detector, why, turn}` (`seq` counts records since `startedAt`). Numbers only; no words are kept. Used by Dan's `voice_turns` tool
(docs/turn-taking.md).

## Settings (server, compose environment)

| variable | default | |
|---|---|---|
| `JARVIS_VOICE_NAME` | `bm_daniel` | any Kokoro v1.0 voice |
| `JARVIS_VOICE_SPEED` | `1.0` | 0.7 to 1.3 |
| `JARVIS_END_OF_TURN_MS` | `800` | quiet that ends a finished-sounding turn, 300 to 2000 |
| `JARVIS_TURN_DETECTOR` | `sava` | `sava` or `classic`; see docs/turn-taking.md |
| `JARVIS_TURN_THRESHOLD` | `0.9` | SAVA: how sure it must be that the turn ended, 0.5 to 0.99 |
| `JARVIS_SAVA_MIN_PAUSE_MS` | `200` | SAVA: the shortest pause a finished sentence may end on, 120 to 1000 |
| `JARVIS_SAVA_HOLD_BELOW` | `0.1` | SAVA: below this the sentence goes on and is held (up to `JARVIS_HOLD_MS`), 0 to 0.5 |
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
