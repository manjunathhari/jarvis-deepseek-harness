# Work rates: does Dan stop short less?

The real-use gate for the working rules ([how-to-work.md](how-to-work.md)). Stage 2's eval couldn't
tell the rules apart (one-turn cases are too easy for DeepSeek Flash), so the rules are judged on
Dan's own days instead: one period against another, per 100 of the user's requests.

Dan's tool `work_rates`:

- `days` (default 7, at most 28): the last N days against the N days before.
- `split` (ISO time, e.g. `2026-12-13T12:20Z`): before against after that moment, each up to 28 days.

| Measure | From | Rule |
|---|---|---|
| Stopped short: a tool call failed and nothing was called after it in that request | activity log (60 days) | R1 |
| One search, then a reply saying it isn't there | activity + chat | R1, R2 |
| Reply ends with an offer ("would you like me to…?", "shall I…?") | chat | R6 |
| Reply tells of retries ("timed out", "tried again") | chat | R7 |

A request is an activity `turn` line from the user (helper and card turns are left out). Its tool
lines and Dan's reply are joined by `req`. The reply measures count only requests whose reply is
still in the chat (conversations keep 2,000 lines each), and the report says how many those were.
With fewer than 30 requests in a period, read the rates as a hint.

When the rules changed:

| From (UTC) | Rules |
|---|---|
| before 13 Dec 2026 06:23 | none |
| 13 Dec 06:23 | all 13 (PR 164) |
| 13 Dec ~12:20 | R1, R3, R13 (PR 166) |

The comparison to run on 27 Dec 2026: `work_rates` with `split` `2026-12-13T06:23Z`. The R1 and R3
rows (stopped short, one search) should fall. If they don't, R1 and R3 come off too. R6 and R7 are
off, so their rows show how often Dan does it without a rule.
