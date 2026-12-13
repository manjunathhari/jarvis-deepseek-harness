# Skill-pool audit: measure marginal contribution before gating

`apprentice_learn` grows a pool of human-approved skills. The self-evolution literature says a
pool can become *contaminated*: past a critical size, added skills degrade performance, and
post-hoc rollback recovers only a small part of the loss (arXiv 2608.05810, Terminal-Bench 2).
That paper's driver is automatic distillation from traces, round after round. This project's
skills are approved by a person and are few, so the first question is not "build a three-critic
gate" but "is the disease here at all?" (Outside Council, OC-2026-W50-3).

## What shipped

`src/skill-audit.ts` (pure functions; it does not run an agent or delete a skill):

- `planAudit(skills, tasks, { maxSkills, maxTasks })` — one full-pool baseline, then one run per
  skill with that skill omitted, paired by task. The plan says how many runs that is and samples
  a large pool rather than hiding it.
- `summariseAudit(plan, outcomes)` — per skill, the full-pool pass rate minus the run without it,
  with the same paired interval and McNemar test as `eval-stats.ts`. Positive means the skill
  contributes.
- `formatAudit(summary)` — one line per skill and a recommendation.

## Decision rule

- **keep**: the interval is wholly above zero and the exact McNemar test agrees (p < 0.05) —
  removing the skill hurts. The bootstrap interval alone is too narrow at small n.
- **prune-candidate**: the interval is wholly at or below zero — removing it does not hurt — and
  the tasks are not at ceiling.
- **ceiling**: every task passed both with the full pool and without the skill. That cannot tell
  "the skill does nothing" from "the tasks are too easy to need it", so it is never a prune
  candidate. If every skill is at ceiling, audit again with harder tasks.
- **inconclusive**: the interval crosses zero, or the interval and the exact test disagree;
  gather more tasks.
- **more-data**: fewer than 10 paired tasks.

Run the full pool **twice**. A task whose two full-pool runs disagree is flaky and is left out of
every comparison (`unstable` in the summary); otherwise one flake in the shared baseline tilts
every skill's verdict the same way.

Three or more prune candidates is the report's threshold for pruning and adding a cap with
retirement. Fewer is not enough to justify a three-critic gate: keep the pool and re-audit next
quarter. No contamination detected is a real result, not a failure to find something.

## How to run it (next slice)

The module is the plan and the arithmetic. The runner still has to:

1. List the skills in the pool and pick 20 representative tasks (use eval cases where possible).
2. Run the full pool, then each skill omitted, through the same agent and prompt. The runner
   needs an "omit this skill from the catalog" switch; that does not exist yet.
3. Feed the outcomes to `summariseAudit` and show the table. **Do not delete a skill
   automatically**: pruning is a user decision after a second task set agrees.

Cost: `tasks × (skills + 1)` runs. Twenty tasks and five skills is 120 turns; with a cheap
model this is affordable, with the main model it is not. Run it off-peak.

## Privacy and safety

- Redact traces before any critic sees them; prefer local critics for the behavioral check.
- The audit reads skills and runs tasks; it never edits a skill file or a memory.
- A rejected skill is a proposal, not a deletion. The cap and retirement rule are separate
  changes and need their own approval.
