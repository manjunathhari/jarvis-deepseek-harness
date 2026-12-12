# Dan on an Android phone

The phone app is the same Tauri core as the Windows orb (`app/`), built for Android. It has
one full-screen page (`app/ui/phone.html`): the orb and voice line on top, the conversation
under it, the message box at the bottom. Windows Dan opens show as a stack of full-screen cards (swipe sideways between them, pull one down to close it, "All" shows every window, "‹ Chat" goes back), with Copy buttons on the whole window, each section heading (or long-press it) and each code block, and
Settings (server, token, brain models, Dan's prompt) is a sheet.

- **Same brain, same conversation.** The phone and the PC can be connected at once, both in
  the one Dan conversation (docs/relay-protocol.md). A request's reply, approval cards and
  notes go to the device that asked. Desk commands (move, arrange, screens) never go to a phone.
- **Same voice.** Hearing and Dan's voice (Kokoro) run on the server; the phone records the
  microphone and plays the sound in its web view, exactly as the PC does (docs/voice-protocol.md).
- **Not in the first version:** a wake word with the screen off.
- **Admin screen.** Settings > Brain > "Open admin screen" opens DSH's admin chat in the phone's
  browser, already signed in. The DSH web UI fits a phone (its side menu becomes a drawer). The
  login link (it changes on every server restart) comes in the settings frame and stays in the
  app's Rust side: the page only gets `adminUrl: true` to show the button, and the app opens
  only an `https://*.ts.net` link, so it needs Tailscale on the phone like Dan does.

## Set it up

1. **Server:** give the phone its own device token. Add `phone:<token>` (24+ characters,
   e.g. `openssl rand -hex 24`) to `JARVIS_PC_TOKENS` on the gate and redeploy. The device name
   must start with `phone` so the brain treats it as a phone.
2. **Phone:** install the Tailscale app and sign in to the same tailnet as the server.
3. **App:** open the latest `dan-android-*` pre-release on GitHub from the phone, download
   `Dan-android.apk` and install it (allow installs from the browser when Android asks).
4. **Connect:** in Settings enter `ws://jarvis-brain.<tailnet>.ts.net:8790/v1` and the phone's
   token, then tap Connect. Allow the microphone the first time you tap the mic.
5. **Location:** the app asks once for approximate location. Settings > Location picks City
   only (default), Precise or Off, and takes a town to use when the phone can't tell. Dan always
   gets the local time and zone; a 📍 next to "Dan" shows when the town goes with requests.
   The position is kept in memory for 30 minutes and refreshed when the app comes back.

## Reading and voice (step 2)

- **Windows:** text wraps to the screen and only code is monospace. Tables of up to three
  columns stay tables (scrolling sideways if needed); wider tables become one card per row.
  Text size follows Android's font-size setting, and light or dark follows the phone.
- **Screenshots:** tap one to open it full screen. Pinch to zoom, drag to pan, double-tap to
  zoom in or out. A long page is cut into screens you swipe through like photos ("2 / 6").
- **Voice:** tap the mic for hands-free; hold it to talk and let go to send. Tapping the mic
  or the orb while Dan talks stops him. 🔊 on a window reads it aloud, and "read me the
  report" makes Dan read the window in full.
- **Screen off:** see [Keeping Dan running with the screen off](#keeping-dan-running-with-the-screen-off).

## Keeping Dan running with the screen off

Settings > Voice > **Keep Dan running with the screen off** (on by default). While the app is
open, a "Dan is here" notification shows and Dan keeps speaking, listening (when the mic is on)
and connected with the screen off or locked: a long reply is read to the end, the morning
review carries on, and an Alfred or helper update is read out and lands in the chat.

- **Notification:** the line says what Dan is doing (Speaking, Thinking, 🎙 Listening, Ready,
  Resting, Paused for your call). Buttons: **Stop speaking** (stops this reply's voice; the text
  stays in the chat; during the morning review it asks Dan to stop the review), **Mute** (voice
  off: mic closed, Dan silent, replies still arrive as text; then **Unmute**, which opens the
  app because Android 14 lets the microphone start only with the app on screen) and
  **Disconnect** (voice off, the service and the notification end until the app is opened
  again). Tapping the notification opens Dan.
- **Microphone:** listened to with the screen off only while the mic (hands-free) is on, and
  then the notification says "🎙 listening". Resting closes it.
- **Calls and other sounds:** Dan takes audio focus while he speaks. A call pauses him; he
  carries on after it, or stops (the reply stays in the chat) if the call took more than
  2 minutes. A short sound such as a navigation prompt lowers his voice. Another app starting
  music stops him.
- **Battery:** the CPU is kept awake only with the screen off and only while Dan is in use.
  After **Let Dan rest after nothing happens for** (10 min / 30 min (default) / 1 h / 2 h) with
  no speech, no reply being written and the app off screen, he rests: the CPU lock is released
  and the mic closes. The notification stays ("Resting. Open Dan to wake him"); opening the app
  wakes him and reconnects at once.
- **Battery saver:** the first time, Dan asks in plain words to be let run in the background
  (Android's own prompt). Settings shows the state and keeps the button. On an Oppo (ColorOS),
  also open **Phone's settings for Dan** > Battery and allow background activity; do the same
  for the **Tailscale** app, or the link to the server drops with the screen off.
- **Read Alfred's and helpers' updates aloud with the screen off** (on by default): off keeps
  them in the chat only while the screen is off.
- **Link:** the link to the server retries 1 s, 2 s, 4 s ... up to 15 s after a drop; when the
  phone's network comes back or the app comes back on screen it retries (or checks the link)
  at once. A link that has not answered for 40 s is treated as dead and reopened. A reply being
  written follows the phone to its new link, and the full reply is in the chat after it ends.
- **Setting off:** no service, no notification, the old behaviour: Android may pause Dan when
  the screen goes off.

## What the phone tells you about, unasked

Besides reminders, five things reach the phone as a notification, with the screen off and the
app in the background ([notifications.md](notifications.md)): an **approval card waiting** (also
mirrored from the PC, and answerable on the phone), **Alfred** needing a decision, a plan, a
failure or a pull request, **Jeeves's brief** once a day, a **helper** that finished with a
result, and a **new fatal error class**. Two channels: "Dan needs you" (an approval or Alfred:
sound, vibration, heads-up) and "Dan" (the rest), so the quiet ones can be silenced in Android's
settings without silencing a card. They are deduped and held during quiet hours by the relay, so
a dropped link, a restart or a repeated event never buzzes twice. With the app killed they wait
for it to be opened: there is no push service behind them.

How it is built: `app/android/kotlin/DanService.kt` (the service, notification, CPU lock, audio
focus, network watch) and `DanAwake.kt` (its rules, no Android calls), copied into the Android
project by `app/android/patch.py`, which also keeps the web view running and its renderer
important in the background. The page side is `app/ui/awake.js` (reports what Dan is doing,
carries out the notification's actions) plus `pause/resume/duck`, `rest` and `stopTurn` in
`app/ui/voice.js`. The morning review now reports a line as spoken when its sound ends instead
of on a timer, which Android slows with the screen off. `link_kick` and `link_rules.rs` are the
Rust side.

### Tests

Each one separately:

1. `gradle -p app/android/awake-test test` — DanAwake rules: setting off, idle rest, the idle
   setting, mic only with voice on, Disconnect until reopened, calls pause/resume/stop, ducking.
2. `rustc --edition 2021 --test app/src-tauri/src/link_rules.rs -o /tmp/link_rules && /tmp/link_rules`
   — retry backoff and dead-link rules (also run by `cargo test --lib` in the Windows workflow).
3. `node --check app/ui/awake.js app/ui/voice.js app/ui/phone.js` — syntax.
4. `bash app/android/emulator-check.sh` (in the Android workflow, emulator API 34) — the
   service is a foreground service; with the screen off for 50 s the app stays alive, the page's
   heartbeat keeps coming and the `dan:awake` CPU lock is held; it is released once the screen
   is back on.

### On a real phone (manual checklist)

Note the phone and Android version when you run it. Tested so far: emulator, Android 14
(API 34). Real phone: not yet.

1. Ask a long question, press the power button: the whole reply is spoken to the end.
2. Start the morning review, turn the screen off: it carries on to the end.
3. Screen off for 10 minutes, then an Alfred update: Dan reads the one line (if the setting is
   on) and it is in the chat when you wake the screen.
4. Call the phone while Dan speaks: he pauses; after a short call he carries on; after a call
   longer than 2 minutes he has stopped and the reply is in the chat.
5. Notification > Stop speaking: silence at once. Disconnect: the notification goes away.
6. Leave it idle for 30 minutes with the screen off, then
   `adb shell dumpsys power | grep dan:awake` shows nothing (Settings > Battery > Dan shows no
   keep-awake). Open the app and say "Dan": he answers.
7. Setting off: no notification; the screen going off may pause Dan again (old behaviour).

## The chat stays when the app closes

Swiping the app away, Android killing it, a reboot or an app update no longer empties the
chat. The phone keeps its last 200 messages in the app's own storage and shows them at once
on open; on every connect it asks the server for anything newer and merges by message id, so
nothing shows twice. Offline, the saved chat shows with an "Offline" note. Alfred questions
and plans waiting for you show in a "Waiting for you" strip, and an approval card that was up
when the app closed comes back while it is still open. Settings > "Clear chat on this phone"
clears only the phone's copy; Dan's memory and the server keep the conversation. The phone
and the PC show one shared chat: lines said on the PC appear on the phone too. Details: [relay-protocol.md](relay-protocol.md#chat-history).

## Build

`.github/workflows/app-android.yml` builds a debug-signed APK for arm64 (the phone) and x86_64
(an emulator smoke test that opens the app and saves a screenshot). A run started by hand, or a
push whose commit message contains `[publish]`, posts the APK as a GitHub pre-release.
