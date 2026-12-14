# Dan's performance numbers

One tool, `performance(days, by)`, answers "am I slower than last week?" with numbers.
Dan wrote it for himself on 8 Dec as a separate DSH plugin (`jarvis-performance`), which the
entrypoint drops on every restart; it now lives in the relay (`server/relay/src/performance.ts`).

It reads the relay's activity log (`$DSH_HOME/jarvis-activity/*.jsonl`, see `activity.ts`), which
holds turns and tool calls but never message text, and reports for the last N days (default 7,
at most 30) against the N days before:

- turns: total, completed, failed, cancelled
- time to first word: p50 and p95, marked when p95 is over the 2 s budget
- where the first word went (turns logged since 12 Dec), p50/p95 of four legs on the server's
  clock: until the model was asked (our side: prompt, compaction), the model's first token
  (provider), tools and earlier model steps, and the last step to the first word. Each turn line
  in the activity log carries them as `legs: { ask, token, textStep, steps }` (ms from the relay
  receiving the request; timestamps and a count only, never text). `steps` counts distinct model
  steps: a retried attempt of the same step is not counted twice. Only frames of the request's own
  model turn count (`frame-gate.ts`): a late start or chunk from a stopped request adds no step,
  moves no leg and puts no text into this reply. The device legs (speech end,
  first spoken word) are not measured: they need app changes and agreed clocks.
- whole-turn time: p50 and p95
- tool calls and failures, the slowest tools, the tools that failed
- by device (PC, phone)

Only the user's own requests count as turns; Jeeves's and other background turns are left out,
as in `health_check`. It keeps nothing. `JARVIS_PERFORMANCE=0` turns it off.

It cannot tell a fast wrong answer from a good one; that needs an eval set.

## Dan's conversation (`about: "conversation"`)

"How big is your conversation, and when was it last summarised?" calls `performance` with
`about: "conversation"`. It answers:

- the conversation's name (`jarvis-main-N`) and its size now (DSH's token meter);
- where a summary starts (25% of the model's window for DeepSeek's own models, DSH's 80% for any
  other; read from the model each time) and where the relay starts a fresh conversation
  (`JARVIS_CONTEXT_RESET_TOKENS`), or that the summariser is off;
- the last summary since the relay started: when, done or failed, how long, how much it folded
  (kept in memory, so it resets on a restart);
- from the activity log (survives restarts): the size at the start of the last 5 turns
  (`ctxTokens`, any turn in Dan's conversation, helper ones included) and the turns that waited on
  a summary (`compactMs`).

Times are in the user's zone. See docs/context-budget.md for the summariser itself.
