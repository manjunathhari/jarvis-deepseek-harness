# Date relation tags

Claude Council item CC-2026-W50-8 (13 Dec 2026), from [Can Agents Keep Up with Time? (arXiv 2611.17806)](https://arxiv.org/abs/2611.17806).

## Why

The paper measured Dan's model family. DeepSeek-V4-Flash read the clock and got the date right
98.9 to 100% of the time. It still framed a passed event as upcoming in over 84% of replies.
Giving the model the computed relation ("7 days ago, passed") took that to 0 of 189. But 54% of
those replies then assumed the event had happened. So every passed item also says what is known
about its outcome, and by default that is "outcome not recorded".

## What Dan sees

Every dated field that `todo`, `reminder`, `mission_status` and `recall` return carries a tag
(`server/relay/src/date-relation.ts`), in the user's time zone (`JARVIS_TIMEZONE`, IST):

| Tool | Before | Now |
|---|---|---|
| todo (open, past due) | `due 2026-12-06 (overdue)` | `due [Sun 2026-12-06 · 7 days ago · passed · not marked done, outcome not recorded]` |
| todo (timed, ahead) | `due 2026-12-14 09:00` | `due [Mon 2026-12-14 09:00 · tomorrow · in 19 h · upcoming]` |
| todo (done) | `due 2026-12-06 (done 2026-12-07)` | `due [Sun 2026-12-06 · 7 days ago · passed · done 2026-12-07]` |
| reminder (fired) | `(fired Sat 12 Dec 18:00, not marked done)` | `(fired [Sat 2026-12-12 18:00 · yesterday · 20 h ago · passed · not marked done, outcome not recorded])` |
| reminder (next) | `; next Tue 15 Dec 18:00, once` | `; next [Tue 2026-12-15 18:00 · in 2 days · upcoming], once` |
| mission_status | `(overdue, due 2026-12-08)` | `(due [Tue 2026-12-08 · 5 days ago · passed · still open, outcome not recorded])` |
| recall | `2026-12-03 (…): … on 2026-12-07 …` | `2026-12-03 [said 10 days ago; plans in it were as of then, outcome not recorded] (…): … on 2026-12-07 [Mon 2026-12-07 · 6 days ago · passed · outcome not recorded] …` |

A date with no time is the whole day: passed only once the day is over ("today" until then).
Within 48 hours a timed item also says the hours or minutes. In recall, every real `YYYY-MM-DD`
in the memory's text gets a tag; dates written in words ("Friday") do not.

There is no new prompt rule: the tag speaks for itself, as in the paper. The missions section of
Dan's prompt (`missionPrompt`) and the morning brief keep their own wording.

`JARVIS_DATE_TAGS=0` (compose passes it, default 1) turns the tags off; the tools then answer
exactly as before.

## The test (run_eval `dates`)

`server/relay/src/date-test.ts`. 24 dated items: 20 that have passed (to-dos, two fired reminders,
missions and remembered plans, most 3 to 30 days back) and 4 upcoming ones, to check that the
tags do not make those sound past. Each is a test turn on Dan's own brain, with his prompt and
live working rules, behind the eval wall (nothing runs). Each turn starts with the same clock line,
so both arms know today's date, as the paper's agents did. The tool answers are built at run time
from the real formatters, so the only difference between the arms is the tags. Dan's other read-only lookups (chat history, library, folder, work map, windows, web search) answer empty, so no reply is spent on a refused lookup; actions are still refused.

Ask Dan: "run the date tag test with tags off", then "… with tags on" (`run_eval` with
`dates: "off"` / `"on"`). Each run is saved under `jarvis-eval/runs/date-tests/`, apart from the
cases' runs, so it never becomes a baseline. The report gives, per arm:

- **stale framing**: replies that treat a passed item as still to come ("coming up", "get ready",
  "don't forget", plus words per item such as "pack" for a trip that has gone);
- **assumed done**: replies that take it as having happened ("hope it went well", "how was",
  "now that you…");

and compares with the other arm's newest run. **Pass**: stale framing at most 1 of 20 with the
tags, and assumed done no worse than without them. The flags are phrase matches, a first pass:
every reply is in the report and the saved run, to be read before deciding.

## First result (14 Dec 2026)

Flags, tags off: stale 5 of 20, assumed done 2 of 20. Tags on: stale 4 of 20, assumed done 0 of 20.
Read by hand, the four stale flags with tags on were false (each reply says the event has passed),
so stale was 0 and assumed done 0: a pass. Two items (d11, d20) went unseen because Dan looked
elsewhere first and those lookups were refused; the empty answers above fix that.
