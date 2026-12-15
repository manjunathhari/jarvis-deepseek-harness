# Dan's holding line

Jeeves J-36 (15 Dec 2026). Manj chose "fixed lines".

Sometimes a spoken request makes Dan run a chain of tools before he can answer. One turn on 14 Dec ran 19 rounds in 156 s of silence. The waiting tone or a filler covers only the first seconds, and the tone gives up after 45 s. So the device now says one short line, so the user knows Dan has not frozen.

## What plays, and when

- **When the relay sends one.** The relay sends a `hold` frame to the request's device once all of these are true:
  - Dan has run **2 tool rounds** with nothing said (`preRounds`, see [tool-rounds.md](tool-rounds.md));
  - **8 s** have passed since the request;
  - the request was **spoken**;
  - **no card** is waiting for the user's answer.

  After that, it sends at most one more every **25 s**, and **3** in all. A steered message that takes the reply over starts the count afresh. Code: `server/relay/src/hold-line.ts`.
- **What the frame carries.** No words, only the request id and the line's number. The lines live on the device (`app/ui/hold.js`): "Still on it, sir.", "A few more steps, bear with me.", "Still working through it." They are fixed text, never written by the model, so a line can never guess or hint at the outcome. They are not put in the chat, the transcript or Dan's conversation.
- **When the device plays one.** Only if all of these hold:
  - the user is waiting on a spoken request;
  - Dan has said nothing of his reply;
  - nothing is playing;
  - the user is not talking (no speech start or partial in the last 1.5 s).

  With the waiting tone on (Settings > While Dan thinks: Tone), the tone comes first: a line that falls due while it plays waits, and is said only if the tone gives up (after 45 s) with Dan still silent. Later lines follow as usual. So most long turns hear only the tone. It is cut short, like a filler, when his answer's sound is ready.
- **Voice.** The lines are made by the same Kokoro voice as the fillers. They are made once while the voice is idle, and kept on the device.

## Switches

- Server: `JARVIS_HOLD_LINES=0` turns it off (the compose default is `1`). The startup log line reads `holding line after 2 silent tool rounds and 8 s, every 25 s, 3 at most`.
- Each device: Settings > While Dan thinks > During long work, either "A short line" (the default) or "Nothing" (`dan.holdLines`).

## Measuring it

- **Turn log line.** Each turn's line adds `holds N at MS`. Its activity record adds `legs.holds` and `legs.holdMs`, the time of the first line counted from the request.
- **dan_activity and performance.** The tool-rounds line adds "A holding line played in N of the two-or-more turns; first sound from Dan there p50 X s". "First sound" means the holding line or his first word, whichever came first.
- **Before and after.** 14 Dec (from Jeeves): 19 turns had two or more rounds before speaking, with a median first word of 17.4 s.

## Not this

The speak cap (`JARVIS_SPEAK_AFTER_ROUNDS`, [tool-rounds.md](tool-rounds.md)) asks the model to write a sentence. It stays off. Manj turned down model-written "one moment" lines on 6 Dec.
