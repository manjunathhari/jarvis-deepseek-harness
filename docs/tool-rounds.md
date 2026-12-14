# Tool rounds and the pre-speech cap

From the Outside Council's brief of 13 Dec 2026 ("count the rounds"): Dan's p95 turn was 43.9 s
while the model's first token came at about 1.2 s, so nearly all the wait was tool round-trips,
and nothing limited how many ran before Dan said a word.

A **tool round** is one model step that calls tools and commits (several calls in one step are
one round; a failed or abandoned attempt that a retry replaces is not a round, so the live count
matches the eval's, which reads each step's final message). A call starts at its `tool-call`
block start, or its first argument piece for an adapter that sends no block start. A round is
**before the first word** when Dan had said no words yet in that request (blanks do not count)
when its first call started. A step that speaks and then calls a tool is a round after the first
word.

## Where the count shows

- **Activity log** (`jarvis-activity/YYYY-MM-DD.jsonl`): every `turn` line's `legs` now has
  `rounds` and `preRounds` (lines from before 14 Dec have neither). Counted from the model
  stream (`frame-gate.ts`), so a late frame of a stopped request adds nothing. A steered message
  that takes the reply over (docs/steering.md) starts its own count.
- **Relay log**: `turn ... legs=ask … steps N rounds R pre P`.
- **dan_activity** (Jeeves) and **performance**: a line with rounds p50/p95, rounds before the
  first word p50/p95, and how many turns had none, one, or two or more before speaking, each with
  its first-word p50. Performance also says how the before-the-word p95 moved against the
  period before.
- **Eval** (`run_eval` and the nightly run): every result keeps `rounds` and `preRounds`; the
  report has a line "Tool rounds (cap off): R in N test turns, P of them before the first word
  (most in one turn M); two or more before speaking: ids. Last run: …". The nightly record and its
  log line carry the same totals (`preRounds` in `nightly.json`). Most cases refuse their tools,
  so the eval count is a floor; cases with `toolReplies` show real multi-round behaviour.

## The cap (off by default)

`JARVIS_SPEAK_AFTER_ROUNDS` (compose default `0`, off). With `N` set (1 to 10), once `N` tool
rounds have run in a turn with no word from Dan, the next step gets one note
(`speak-cap.ts`, `SPEAK_NOTE`) asking him to open with one sentence of what he has found so far,
a real result and not a holding line, and then carry on with any tools he still needs. Once per
turn. Nothing is refused, stopped or cut short; the note is a `jarvis-speak-cap` notice message,
not the user's words. The relay logs `speak cap: …` each time it fires, and `speak cap off` /
`speak cap after N silent tool rounds` at start.

The cap counts per request, like the turn line: a steered message that takes the turn over
(docs/steering.md) starts afresh, from the step the steered message enters (the cap reads the
messages entering a step, so the note for that step is decided on the new request's rounds, not
the old one's). Eval test agents are one request each, whatever the live turn does. The note stays in the conversation (the DSH transcript shows it
as an inject row, and the model sees it in later turns), so it is worded as a one-off timing note.
It cannot fire when the Nth silent tool step itself ends the turn (no next step to note). Changing
the live cap starts a fresh eval baseline, as a change of the working rules does, so no case is
called regressed for the cap's sake.

Why off by default: on 6 Dec Manj turned down "speak before tools" as filler. The note asks for a
finding, not "one moment", but whether it reads as filler is his call, on numbers.

### Trying it without changing Dan

`run_eval speak_after: 1` runs the cases with the cap (0 = without it, whatever is live). Such a
run is a test: kept apart, never a baseline, never "regressed". Compare its rounds line and first
words with a plain run. Turning it on live is one env line and a relay restart.
