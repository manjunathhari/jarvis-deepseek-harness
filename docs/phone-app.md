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
- **Not in the first version:** a wake word with the screen off, notifications, and opening
  the admin screen from the phone.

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
- **Screen off:** Settings > Voice > "Keep reading aloud with the screen off" starts a quiet
  media notification (a foreground service, added by `app/android/patch.py`) and keeps the
  web view running in the background, so Dan's voice is not cut off. It uses more battery
  while on. The microphone does not listen in the background.

## The chat stays when the app closes

Swiping the app away, Android killing it, a reboot or an app update no longer empties the
chat. The phone keeps its last 200 messages in the app's own storage and shows them at once
on open; on every connect it asks the server for anything newer and merges by message id, so
nothing shows twice. Offline, the saved chat shows with an "Offline" note. Alfred questions
and plans waiting for you show in a "Waiting for you" strip, and an approval card that was up
when the app closed comes back while it is still open. Settings > "Clear chat on this phone"
clears only the phone's copy; Dan's memory and the server keep the conversation. The phone
shows only its own chat, not the PC's. Details: [relay-protocol.md](relay-protocol.md#chat-history).

## Build

`.github/workflows/app-android.yml` builds a debug-signed APK for arm64 (the phone) and x86_64
(an emulator smoke test that opens the app and saves a screenshot). A run started by hand, or a
push whose commit message contains `[publish]`, posts the APK as a GitHub pre-release.
