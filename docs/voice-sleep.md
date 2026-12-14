# Sleep and wake (Dan's voice, phone first)

Manj can say **"sleep"** (or "go to sleep", "mute", "stop listening", with "Dan", "please" or
"now" around it) and Dan stops picking up speech until he is woken. **"Sleep for ten minutes"**
(or "for an hour", "for half an hour", "for 2 hours", up to 12 hours) ends by itself. Dan wakes
when Manj **taps the microphone button**, says **"wake up Dan"** (phone, see below), types "wake
up" (Dan calls `voice_listen wake`), or the timed sleep ends.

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
  under the orb says "Asleep since 19:20 (until 19:30). Tap the mic to wake me." (or "Say "wake up Dan"
  or tap the mic." while the phrase listener runs)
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
  capabilities `voice.sleep` and `voice.wake_phrase`.
- SAVA and the turn settings (`JARVIS_TURN_THRESHOLD`, `JARVIS_SAVA_MIN_PAUSE_MS`,
  `JARVIS_SAVA_HOLD_BELOW`, the detector) are untouched.

## "Wake up Dan" (phone only)

While asleep no sound leaves the phone, so the spoken wake is heard **on the phone itself**:
`app/android/kotlin/DanWake.kt`, sherpa-onnx's keyword spotter (the same family as the voice
service's hearing) with model `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01` (int8) and
the phrases in `app/android/wake/keywords.txt`: **"wake up Dan"** and "Dan, wake up". "Dan" alone
is too short to tell from noise, and "wake up" alone too common.

- It runs **only while asleep**, after the page has closed its own microphone (300 ms later), and
  stops before the page opens it again on waking. Resting (screen off and idle, DanService) stops
  it; coming back from rest while still asleep starts it again. Voice off stops it.
- On the phrase it tells the page `wake-phrase` (awake.js), which wakes Dan as the button does
  (`by: wake-phrase` in `voice.state` and health), with his "I'm listening." line.
- Nothing it hears is kept, logged or sent: audio goes from `AudioRecord` into the spotter and is
  dropped. One thread, 100 ms reads at 16 kHz.
- Settings > Voice: "While Dan is asleep, listen for \"wake up Dan\"" (`dan.wakePhrase`, on by
  default), with what it has cost so far on this phone (minutes listened, % of one core, times
  heard; DanWake measures its own thread). With "Keep Dan running" off, Android lets it hear only
  while the app is on screen.
- Model and library are pinned by hash in `app/android/wake/fetch.py` (sherpa-onnx Android AAR
  v2.0.4, only the phone's ABI unpacked): the APK grows by about 34 MB (onnxruntime 22 MB, the
  sherpa JNI library 7 MB, model 5 MB).
- The asleep line under the orb reads "Asleep since 19:20. Say "wake up Dan" or tap the mic."
  while it listens.

### Measured

`app/android/wake/check_wake.py` (CI job `wake-phrase` in app-android.yml, same model, keywords
and sherpa-onnx version as the app): Kokoro says the phrases in 6 voices, 3 speeds, 2 noise levels,
after other speech; 16 other sentences (including "Wake up.", "Dan.", "Good morning Dan.",
"Danny, wake the kids up.", "Take up dance lessons.") and a minute of room noise must never wake.
14 Dec 2026, build container (x86, one thread):

| | |
|---|---|
| Heard | 144 of 144 "wake up Dan" phrasings |
| False wakes | 0 in 96 other sentences, 0 in a minute of noise |
| CPU | 19.7-21.6 ms per second of audio (about 2% of one core) |
| Memory | +36 MB once loaded, about +52 MB while running |
| Model files | 5.2 MB (encoder 4.8 MB, decoder 0.3, joiner 0.2) |

Synthetic voices are kinder than a real room. Still to measure on the real phone: battery per
hour asleep, false wakes with the TV on, and how well it hears Manj's own voice. On a phone core
expect roughly 2-3 times the CPU above (about 5-7% of one core) while asleep.

The emulator check (`app/android/emulator-check.sh`) starts the listener through the debug
build's web view and reads its stats, so a model or native-library failure shows in CI.
