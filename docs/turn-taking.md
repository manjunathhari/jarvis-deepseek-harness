# Turn-taking: wait for the user to finish, not for the first pause

Manj's rules (11 Dec 2026), and where each one lives.

| Rule | Where | How |
|---|---|---|
| 1. A pause under about a second inside a sentence is not the end | voice service, `hearing.py` | The turn ends after `JARVIS_END_OF_TURN_MS` (800) of quiet when the words sound finished. A loud window the speech detector has not yet called speech (it takes 300 ms to say so again) holds the clock, so the next words are not cut off. |
| 2. End on a real silence, a "done", or a plain question | `hearing.py` | 800 ms after a finished-sounding sentence or a question mark (the recognizer adds punctuation); "that's all" is a finished sentence. |
| 3. Never answer into a gap | `hearing.py` + Dan's prompt | A turn whose last word cannot end a sentence ("and", "the", "to", "my", "um") waits `JARVIS_HOLD_MS` (1600). Dan's `deployment:voice-turns` prompt section: a fragment is not acted on. |
| 4. Noise does not open a turn | `hearing.py` | Speech must last `min_speech_ms` (300) and 5 of its first 10 windows (320 ms) must be `JARVIS_SPEECH_MARGIN_DB` (6) above the room: the 90th-percentile level of the last 8 s outside a turn. A television that keeps talking raises that bar; a voice near the microphone clears it. Holding the mic (push-to-talk) skips the bar (`listen` with `open`). Short sounds and one-word "um"s were already dropped. |
| 5. An unclear fragment: say so, ask again | Dan's prompt (`VOICE_TURN_RULES` in `listing.ts`) | One line, never a guess, never an action. |
| 6. Listing problems: take them down, read back at the end | relay, `listing.ts` | "I'm going to list some problems" / "take these down" starts a list on that device ("Go ahead, I'm listening."); each thing said after is noted with no model call and only a ✓ in the chat (nothing spoken); "that's all", "that's it", "I'm done", "read it back" or "stop" ends it and Dan gets the list in one turn to read back without comment. A list left 15 minutes is read back the next time the user speaks. |

Also from Dan's restatement: echo cancellation and noise suppression are the web view's own
(`getUserMedia` with `echoCancellation`, `noiseSuppression`, `autoGainControl`); no RNNoise on top
for now, since cleaning the sound twice can garble words. No audio is kept anywhere: the voice
service logs only counts and timings (now also `quiet_ms` and the room's `floor_db`).

## Limits

- **The first seconds.** The room is learnt as it is heard, so for a few seconds after the
  microphone opens, a television already talking may still open a turn.
- **A television as loud as the user.** Speech is speech: if the TV is as loud at the microphone
  as the user, it clears the bar. Push-to-talk (hold the mic) is the answer in that room; a
  "say Dan first" wake word is the next step if needed.
- **Automatic gain control** in the web view lifts quiet rooms; the bar is relative, so this
  mostly cancels out, but a long silence then a loud TV may let one line through.
- **The cost.** A finished sentence now waits 800 ms (was 600), so the heard text arrives about
  0.2 s later; a sentence left on "and" waits 1.6 s. The waiting tone covers the gap.
  The tone is Manj's own sound (app/ui/sounds/wait-tone.ogg, loops from 6 s; volume in
  Settings > While Dan thinks, default 60%), with the made-up chord as a fallback.

## Tuning on the server (voice container environment)

`JARVIS_END_OF_TURN_MS` (800, 300-2000), `JARVIS_HOLD_MS` (1600, up to 4000),
`JARVIS_SPEECH_MARGIN_DB` (6, 0 turns the loudness bar off). The voice log's ready line shows
all three; each `heard:` line shows `quiet_ms` and `floor_db`.
