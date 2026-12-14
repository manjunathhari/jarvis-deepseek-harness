# Sleep and wake (Dan's voice, phone first)

Manj can say **"sleep"** (or "go to sleep", "mute", "stop listening", with "Dan", "please" or
"now" around it) and Dan stops picking up speech until he is woken. **"Sleep for ten minutes"**
(or "for an hour", "for half an hour", "for 2 hours", up to 12 hours) ends by itself. Dan wakes
when Manj **taps the microphone button**, types "wake up" (Dan calls `voice_listen wake`), or the
timed sleep ends.

## Where it lives

Sleep lives **in the app** (`app/ui/voice.js`, words in `app/ui/sleep.js`), never on the server:

- While asleep the microphone is **closed** (`getUserMedia` tracks stopped): no audio frame
  leaves the device, the voice service is told `listen: false`, so no turn opens, nothing is
  recorded in `/turns`, and the voice watch files no `voice.turn.cutoff`.
- The sentence must be only the command. "I couldn't sleep last night" or "mute the TV" go to Dan as
  usual. The phone catches the words itself (on the final heard text), so it takes effect at
  once and asks nothing of the brain.
- The microphone button wakes him at once **with no network**: the mic opens on the device, and
  the voice link reconnects when it can.
- Sleep is never saved: killing and reopening the app (or any reload) always comes back awake,
  and the app says so to the relay when its link comes up (`by: start`).
- A tap while asleep only wakes him (it does not switch voice off); holding the button does
  nothing until he is awake. Switching voice off ends a sleep.
- Phrase catching is on for the phone only (`main.app.phone`); the PC orb is out of scope for
  now, though Dan's tool and the button work there too.

Dan still speaks replies while asleep (e.g. to a typed message): asleep means "not listening".

## What you see and hear

- Phone: the orb dims and slows (activity `asleep`), the mic button shows a moon, and the line
  under the orb says "Asleep since 19:20 (until 19:30). Tap the mic to wake me."
- Dan's two lines, "Going to sleep. Tap the microphone to wake me." and "I'm listening.", are
  made once per run, when the voice service has been idle for 20 s (asked for at once they
  queued ahead of the first reply and delayed Dan's first word), and kept on the device, so
  waking needs no network. Before then a sleep asks for its line on the spot.
  When Dan's tool did it, his own one-line reply is the line and the device adds none.

## Server side

- `voice.state` (app → relay, through the gate): `asleep`, `voice`, `since`, `until`, `by`,
  `requestId`. `voice.listen` (relay → app): `requestId`, `action`, `minutes`. Both checked by the
  gate (`server/gate/src/frames.rs`) and the relay (`protocol.ts`).
- `voice_listen` tool (`server/relay/src/voice-listen.ts`): `sleep` (with `minutes`), `wake`,
  `status`. It acts on the device asking, else the phone, else the PC; waits 4 s for the
  device's answer.
- Health check `voice.listening`: "phone: asleep since 19:20, until woken (when Manj said so)".
  Never a failure. The relay keeps the last report per device in memory only.
- Sightglass: tool group `voice` = `voice_turns`, `voice_listen` (88 tools in the manifest);
  capability `voice.sleep`; `voice.wake_phrase` declared absent.
- SAVA and the turn settings (`JARVIS_TURN_THRESHOLD`, `JARVIS_SAVA_MIN_PAUSE_MS`,
  `JARVIS_SAVA_HOLD_BELOW`, the detector) are untouched.

## A spoken wake phrase: measured, not shipped

While asleep no sound leaves the phone, so a spoken wake needs a detector **on the phone**.
The cheapest fit found is sherpa-onnx's keyword spotter (the same family as the voice service's
hearing), model `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`, int8, phrase
**"wake up Dan"** (three words; "Dan" alone is too short to tell from noise). Measured on 14 Dec
2026 with sherpa-onnx 2.0.4, one thread, in the build container (x86):

| | |
|---|---|
| CPU | 21.6 ms per second of audio (about 2% of one core) |
| Memory | +36 MB once loaded, about +52 MB while running |
| Model files | 5.2 MB (encoder 4.8 MB, decoder 0.3, joiner 0.2) |
| False wakes | none in 60 s of quiet room noise |

On a phone core expect roughly 2-3 times the CPU (about 5-7% of one core) while asleep. It would
run either as WebAssembly inside the app's page or natively in DanService (sherpa-onnx's Android
library). Not built: it needs real-phone measurements of battery and of false wakes with the TV
on, and a positive test on Manj's voice. The mic button is the wake for now.
