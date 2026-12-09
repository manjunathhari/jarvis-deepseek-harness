# Dan's performance numbers

One tool, `performance(days, by)`, answers "am I slower than last week?" with numbers.
Dan wrote it for himself on 8 Dec as a separate DSH plugin (`jarvis-performance`), which the
entrypoint drops on every restart; it now lives in the relay (`server/relay/src/performance.ts`).

It reads the relay's activity log (`$DSH_HOME/jarvis-activity/*.jsonl`, see `activity.ts`), which
holds turns and tool calls but never message text, and reports for the last N days (default 7,
at most 30) against the N days before:

- turns: total, completed, failed, cancelled
- time to first word: p50 and p95, marked when p95 is over the 2 s budget
- whole-turn time: p50 and p95
- tool calls and failures, the slowest tools, the tools that failed
- by device (PC, phone)

Only the user's own requests count as turns; Jeeves's and other background turns are left out,
as in `health_check`. It keeps nothing. `JARVIS_PERFORMANCE=0` turns it off.

It cannot tell a fast wrong answer from a good one; that needs an eval set.
