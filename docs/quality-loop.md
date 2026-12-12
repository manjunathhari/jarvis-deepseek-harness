# The Quality loop

The user's name (11 Dec 2026) for the five relay modules that let Dan check and improve his own work:

| step | module | what it does | own switch |
|---|---|---|---|
| 1 | [verify](verify.md) | checks a claim against a file or a public page and logs the verdict | `JARVIS_VERIFY` |
| 2 | [eval](eval.md) | measures Dan against fixed cases (run_eval, nightly 03:30 IST) | `JARVIS_EVAL` |
| 3 | [adversary](adversary.md) | drafts new eval cases from his own failures, added only on a person's yes | `JARVIS_ADVERSARY` (needs eval) |
| 4 | [apprentice](apprentice.md) | saves a worked procedure as a skill, after a person's yes | `JARVIS_APPRENTICE` |
| 5 | [missions](missions.md) | carries an objective across days, steps closed only with evidence | `JARVIS_MISSIONS` |

- **One shared switch:** `JARVIS_QUALITY_LOOP=0` turns all five off. Each module keeps its own
  switch (`"0"` = off). With nothing set, everything is on (the default; nothing changed when the
  loop got its name).
- **Startup log:** after the per-module lines, one summary line:
  `jarvis-relay: Quality loop: verify on, eval on, adversary on, apprentice on, missions on`.
- Code: `server/relay/src/quality-loop.ts` (`qualityLoop()`, `qualityLoopLine()`).

## The week, on Monday morning

On Mondays (in the morning room's time zone) the morning review reads "the week in the
Quality loop" after the weather and the missions part, before the news. One line per module
that is on:

- **Missions:** steps done, missions finished and missions started in the last 7 days.
- **Eval:** the newest run's score against the newest run at least a week older (or the
  oldest run of the week), with the cases fixed and regressed, spoken by number ("case 14");
  renamed cases are followed. "Nothing regressed" is said out loud. No run this week, no line.
- **Apprentice:** skills saved in the last 7 days, by name (at most three named).

A week with nothing to report is one line: "The week in the Quality loop: nothing moved."
It is code (`quality-week.ts`, `withWeek` in review.ts), no model call; a module that is off
is left out, and with the whole loop off (`JARVIS_QUALITY_LOOP=0`) there is no week part.
