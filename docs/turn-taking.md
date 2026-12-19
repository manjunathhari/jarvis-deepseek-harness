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

## SAVA: the model that hears the end of a sentence (13 Dec 2026)

Since PR (this one), the end of a turn is decided by SAVA (Inworld, Apache-2.0 code and
weights, `jarvis_voice/turns.py`): one 25.5M-parameter model that gives, every 40 ms, the
chance that a frame is speech and the chance that the speaker's turn has ended. It hears the
shape of a sentence, not just the silence after it.

- **Opening a turn**: unchanged, exactly as classic (Silero, 300 ms, the loudness bar). SAVA
  hears quiet speech as speech at any level, so on its own it let a quiet television open
  turns in the tests; Silero's level sensitivity is part of why rule 4 works.
- **Ending a turn**, from SAVA's end-of-turn chance during the pause:
  - at least `JARVIS_TURN_THRESHOLD` (0.9): ends after `JARVIS_SAVA_MIN_PAUSE_MS` (200), or
    after `JARVIS_END_OF_TURN_MS` (800) on a dangling word (rule 3);
  - below `JARVIS_SAVA_HOLD_BELOW` (0.1), "the sentence goes on": held up to `JARVIS_HOLD_MS` (1600);
  - in between: the classic timing (800, or 1600 on a dangling word).
  So SAVA can only make a finished sentence end sooner, or hold a pause it is sure of; when
  it is unsure, Dan waits exactly as long as before.
  The pause is counted inside the turn only (fix of 15 Dec 2026): SAVA's count of quiet frames
  starts again when a turn opens, and no pause is counted while Silero still hears speech.
  Before, a turn Silero opened before SAVA had judged a speech frame ended at once on the
  minutes of quiet before it (chopping one sentence into several 0.3 s turns, each reported
  with a "pause" of minutes, such as the 193 s wait in the 14 Dec report).
- **Fallback**: `JARVIS_TURN_DETECTOR=classic` brings back exactly the rules above (Silero
  and a fixed silence). The service also falls back to classic by itself, with an error line
  in the log, if SAVA's weights or PyTorch cannot be loaded.
- **Cost** (job j22, on the server): 13.7-15.9 ms per 40 ms frame on ONE torch thread, about
  a third of a core per open microphone, ~460 MB. Torch is pinned to one thread: three
  threads under the container's CPU limit spiked to 164 ms a frame. CPU-only torch wheel.
- **Before and after**: `server/voice/bench_turns.py` runs both detectors on the same Kokoro
  recordings (finished requests, pauses inside a sentence, fan/typing/coughs, a television);
  CI prints the table in the voice-test job's summary.
- The log's `heard:` line now ends with `detector=sava why=turn|silence|long turn=0.97`, so
  how each turn ended can be read without keeping any audio.

## Tuning on the server (voice container environment)

`JARVIS_END_OF_TURN_MS` (800, 300-2000), `JARVIS_HOLD_MS` (1600, up to 4000),
`JARVIS_SPEECH_MARGIN_DB` (6, 0 turns the loudness bar off). The voice log's ready line shows
all three; each `heard:` line shows `quiet_ms` and `floor_db`.

## Dan reads his own turn log (`voice_turns`)

The voice service keeps the last 50 turn records in memory (lost on restart). Each is
numbers only, never the words: when it ended, which device (the gate passes the token
name as `X-Jarvis-Device`), whether anything was heard, word count, speech and quiet
times, detector, why it ended (`turn`, `pause`, `silence`, `long`) and SAVA's P(turn).
The relay reads them from `GET http://127.0.0.1:8792/turns` (same Bearer token as `/v1`).

Dan's `voice_turns` tool summarises them: counts and median quiet per reason, devices,
and possible cut-offs (a new turn that began within 1.5 s of the previous one ending,
on the same device). His rule: say what the records show and propose one change
(threshold, minimum pause, hold-below, or classic). He cannot change the settings:
they need Manj's yes and a voice restart.

## Watching the voice path (measurement only, 14 Dec 2026)

`server/relay/src/voice-watch.ts` reads the same 50-turn ring every 15 s
(`JARVIS_VOICE_WATCH_MS`, 0 = off). It changes nothing about the detector.

- **Health check `voice.turns`** (scope `voice`, in `health_check` and the board's health and
  trace): `up; detector sava; threshold 0.90, min pause 200 ms, hold below 0.10; N turns heard
  since HH:MM`, or `down: not reachable (ECONNREFUSED)` (fail) when the service is stopped.
- **Error class `voice.turn.cutoff`** (info, source `voice`, rule v2): at most one entry per turn,
  when a SAVA turn ended with P(turn) in the plausible band — at least 0.6 and below the
  threshold (`reason: low-confidence`) — or the user began speaking again within 1.5 s of it
  ending, on the same device (`reason: spoke-again`, `gapMs`; the new turn's start is its end
  less `speechMs`, which already includes its closing pause). Never when the turn ended because
  the hold ran out after a long silence (`why: silence`). The detail has reason, detector, turn,
  speechMs, quietMs, device, the threshold (and the gap for spoke-again), and the rule version only. Entry ids are
  `voice-<voice start>-<seq>`, so a repeat is ignored. The first read after a relay start only
  sets the cursor.
- **Nightly line** in Dream's 03:00 report: turns heard, median P(turn), cut-off events, turns
  that fell back to classic (SAVA mode ended by the 800 ms rule, or SAVA failed on that
  microphone), and the longest wait (quiet after the user stopped, until the turn ended; a pause longer
  than its own turn is the old stale count and is left out). The
  day's counts are kept in memory only; after a relay restart the line says since when.
- Sightglass capability `voice.turns` ("turn detection"), evidenced by the `voice_turns` tool.

## Room quiet: Dan stops answering room noise (19 Dec 2026)

Jeeves's brief of 19 Dec (R-12, with J-49 folded in): on 18 Dec about 45 of 60 voice turns were
stray room talk, each answered with "I can't make that out". At one of them Dan said he would
stay quiet, then answered 35 more. A prompt rule only adds another promise, so the relay keeps
the state, like listing mode (`server/relay/src/room-quiet.ts`).

- Dan still judges every spoken turn. When one was plainly not for him (a fragment he can't make
  sense of, room talk, the television) he opens his reply with `[room]`. The relay takes the tag
  off before anything is shown or spoken. When unsure, he answers without the tag.
- Two tagged spoken replies in a row (per device) turn room quiet on. The relay adds one line to
  that reply: "That all sounds like the room rather than me, so I'll keep quiet until you say my
  name. Say "go to sleep" if you'd like the microphone off."
- While quiet, a spoken turn gets no model call and nothing is spoken: the chat shows 🤫 on the
  device. The words are not kept on the server (no chat line, no turn log); the activity log
  counts `room-quiet` events with no text.
- Quiet ends, and the turn is answered as usual, on: anything typed, "Dan" in what was said,
  sleep/wake/stop-listening words, a card waiting for an answer, listing mode, the device going
  to sleep, or 10 minutes with nothing heard. Any untagged spoken reply or typed turn resets the
  count.
- Settings (relay environment): `JARVIS_ROOM_QUIET=0` turns it off (Dan's tag rule goes too);
  `JARVIS_ROOM_QUIET_AFTER` (2-10, default 2); `JARVIS_ROOM_QUIET_IDLE_MS` (1 min to 6 h, default
  10 min).
- Trade-off: while quiet, a real request without Dan's name is not answered (the device shows 🤫).
  Measure: `room-quiet` events and corrections in Dan's activity log, before and after.
