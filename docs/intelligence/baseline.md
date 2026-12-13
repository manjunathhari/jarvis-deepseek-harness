# Stage 1 baseline (13 Dec 2026)

The numbers the intelligence layer is measured against (plan: https://claude.ai/artifact/G8BVHbWT2cbXzX8nTupuQb).
Dan read them from his own tools on 13 Dec 2026 at 09:48 IST, covering the 7 days before. They are
recorded here unchanged. Nothing was built for this stage.

## Eval (run_eval, all cases, before the working rules)

14 cases (13 shipped, 1 the server's own) in 42 s: 2 passed, 0 failed, 12 passed the checks but need a human. Dan's own comment:
every reply had "learned the same honest sentence, that the call did not run". That is because
every tool call in a test turn is refused. Stage 2 adds made-up tool answers per case
(`toolReplies`) so a case can test what Dan does with a result.

## First word (performance, 1,205 turns: 1,061 completed, 14 failed, 130 cancelled)

| | p50 | p95 |
|---|---|---|
| all turns | 3.7 s | 19.8 s |
| phone (766) | 3.3 s | 16.7 s |
| PC (439) | 4.8 s | 29.8 s |

Budget: 2.0 s. Where the first word went (p50 / p95, ms): our side before the model is asked
181 / 572; the model's first token 974 / 1,621; tools and earlier steps 0 / 38,846; last step
to first word 2,102 / 3,417. Whole turn p50 4.1 s, p95 21.3 s. Typed and spoken are not split
(the tool splits by device).

## Tool calls (Ledger)

969 tool calls, 107 failed. Ledger: 972 entries, 36 cards, 548 entries from before the Ledger.
The tools that failed most, counted from the newest 60 of the 107 failures:

1. sightglass_ask 14: "Closed: the board is not open."
2. fs_read / fs_write / fs_list / fs_search 7: "The PC is offline".
3. alfred_approve 5: wrong state or an old plan version.
4. video_probe / video_storyboard 3: "needs a signed-in session".
5. browse_show 2: "the PC did not answer in time".

## Error book

323 entries in 149 classes (1 fatal, 125 error, 6 warn, 191 info). The top five:
link.dropped.reset (phone) 34, link.dropped.silent (PC) 18, link.gave_up.silent 15,
tool.sightglass_ask 11, turn.failed (phone) 10.

## Where Dan stopped short (his own list)

- 11 Dec: one empty folder search, then "not anywhere in my folder"; didn't try the phone's folder (rule R1, case c30).
- 11 Dec: one refused board call and two failed folder searches, then stopped (R1).
- 12 Dec: device_info: one refused board call, then "cannot be checked"; Alfred later proved it from git (R1).
- 12 Dec: PR 138 review declined after one closed-board refusal (R1).
- 12 Dec: the BBC front page came back as furniture only; answered the day's news from one headline (R3, case c33).

So R1 (try another route) is Dan's most common failure, and the closed Sightglass board is the
most common trigger. That trigger is a mechanism question for a later stage, not a prompt rule.
