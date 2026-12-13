# Eval power: what a run can actually see

`run_eval` says how many cases passed. That is a count, not a comparison. With a few dozen
binary cases a five-point difference is indistinguishable from noise, so a change can look
good and be nothing. This is the gap the Outside Council put first (OC-2026-W50-2), after the
user chose a **5–10 point** target for the smallest effect worth claiming.

## What shipped

`src/eval-stats.ts` (pure functions, no session or disk):

- `pairsFor(mde, discordance = 0.5)` and `mdeFor(n, discordance)` — the sample-size arithmetic.
- `mcnemarExact(fixed, regressed)` — the two-sided exact test on the cases that changed.
- `pairedResults(now, before)` — cases completed in both runs with a deterministic verdict.
  `human` and unfinished turns are excluded, never counted as passes.
- `pairedSummary(pairs)` — difference, 95% percentile bootstrap interval over pairs, McNemar p,
  and the MDE at the current n (observed discordance and worst case).
- `formatPaired(summary)` — the plain-text line `run_eval` now adds after the before/after counts.

`reportText` in `src/eval.ts` adds the line when at least five cases are paired; below that it
says the difference is noise rather than showing a misleading interval.

## The arithmetic

Two-sided 5%, 80% power, paired binary outcomes. Conservative (discordance 0.5):

| Target | Paired cases needed |
|---|---|
| 5 points | ~1,570 |
| 10 points | ~393 |
| 5 points, discordance 0.2 | ~628 |
| 10 points, discordance 0.2 | ~157 |

The MDE at `n` pairs is `(1.96 + 0.84) × sqrt(discordance / n)`. At 20 pairs it is about 44
points; the paper that prompted this (AgenticSTS, arXiv 2607.02255) reports 3/10 vs 6/10 at
p≈0.37 and calls it directional, which is the same arithmetic in a different costume.

The trial count follows from the target: **twenty pairs cannot resolve five points**. A run
with twenty pairs can still be useful, but it must say what it cannot see, which is what
`formatPaired` does.

## How to read the line

```
Paired with the last run: 18 comparable cases, +11.1 points (95% CI -4.4 to +26.7),
McNemar p=0.23. At this size the design resolves only about ±37 points at 80% power;
a 5-point target needs about 1570 paired cases (10 points: 393; worst case, discordance 0.5).
```

- The interval is over **pairs**, not independent groups: the same case is measured twice.
- `human` cases and turns that did not complete are left out; the count `n` says what remained.
- The p-value is exact McNemar on the cases that changed either way (fixed vs regressed).
- The last sentence is the honest part: it states the smallest effect this run could have seen.

## Limits and next work

- Pairing is by exact case id. A renamed case is not paired yet (the `compared` path handles
  renames separately); that is a follow-up.
- The bootstrap is seeded from the data, so a report is reproducible; it is still a bootstrap,
  not an exact interval.
- Token cost per passed task (the other half of the harness-cost result) is not measured yet:
  the eval result does not carry token usage. Add it to `EvalResult` before claiming cost
  improvements.
- The 1,570 and 393 are **distinct** cases. Re-running the same 23 cases many times does not add
  independent pairs: it measures each case's flakiness, not the change.
- When the bootstrap interval leaves out zero but McNemar's p is 0.05 or more (small n), the line
  says to treat the difference as not shown.
- This module makes the comparison visible. It does not by itself run enough pairs for a
  5-point claim; that is a deliberate cost decision, not a code gap.
