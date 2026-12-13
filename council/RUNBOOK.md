# Running an Outside Council session

You are the **chair**. This runbook is written for a fresh conversation started by the Sunday
schedule, and it also works when the user says "run the Council now".

Read `CHARTER.md` first. It is the law; this file is the procedure.

**Definitions vs state.** The charter, this runbook, the seat briefs and `tools/council.mjs` live
in the repository's `council/` directory. The running copy is synced to `COUNCIL_HOME` (default
`/data/dsh/jarvis-council`). State — `ledger.json`, `reports/`, `seats/`, `DECISIONS.md`,
`NEXT.md`, `archive/` — lives only in `COUNCIL_HOME` and is never committed. All relative paths
below are under `COUNCIL_HOME`.

---

## 0. Preconditions

- Work only inside `COUNCIL_HOME` (default `/data/dsh/jarvis-council/`). **Never** read `/data/dsh/jarvis-*` logs,
  sessions, activity, changes, or the Jeeves backlog. That is the whole point of the Council.
- You have `subagent`, file tools, `bash`, `lookout_*`, `documents_save`, and `open_artifact`.
- Five seats run in parallel, in their own contexts. You do not research their beat for them.

## 1. Open the week

```bash
COUNCIL_HOME="${COUNCIL_HOME:-/data/dsh/jarvis-council}"
node "$COUNCIL_HOME/tools/council.mjs" status
```

Then read:
- `CHARTER.md`
- `NEXT.md` if it exists: this week's special assignment
- the last ~10 lines of each `seats/<seat>.md` notebook
- the newest report in `reports/` (for continuity, not for copying)

The status command prints the ISO week and the ids already used. Use it; do not guess the week.

After changing a definition in the repository, sync it to the running state:

```bash
COUNCIL_HOME=/data/dsh/jarvis-council node council/tools/council.mjs sync
```

`sync` copies the definitions and leaves the ledger, reports and notebooks untouched.

## 2. Fan out all five seats in one message

For each seat in `papers`, `systems`, `models`, `human`, `wild`:

1. Read `prompts/<seat>.md`.
2. Build the subagent prompt as:

```
<entire contents of prompts/<seat>.md>

## Your notebook from previous weeks
<contents of seats/<seat>.md, or "Empty — this is your first session.">

## Housekeeping
- Today is <date>. Search the live web; do not rely on memory.
- Return only your report, in the format the prompt asks for.
- Do not read /data/dsh/jarvis-* logs or sessions. Do not open other seats' files.
```

3. Call `subagent` with a short description (`OC Papers`, `OC Systems`, ...).

Put **all five calls in one assistant message** so they run concurrently. Do not wait for one
before starting the next. Record the five agent names.

If `NEXT.md` exists, also spawn the special assessor described there, using
`prompts/upgrade.md`, in the same message. Its assessment goes in the report under
**Upgrade assessment**; it never replaces a seat.

If the runtime refuses a call, note which seat failed and continue with the rest.

## 3. While they run

- Do not spawn extra seats or start your own literature review.
- You may spend at most 10 minutes checking one public thing: the DSH releases page
  (`https://github.com/deepseek-ai/deepseek-harness/releases`) and the public project README, so
  the report's "why now" is anchored.
- Draft the empty report skeleton and the candidate JSON shape.

## 4. Collect

- Completion notices arrive on their own. Do not busy-poll.
- A seat is **usable** if it returns at least 2 signals, each with a real link and a date.
- If a seat fails or returns no links, mark it `failed` in the report and continue. Re-spawn at
  most once, and only if four other seats succeeded.
- Never fill in a failed seat's findings yourself.

## 5. Red team the strongest five

Before scoring, pick the five most consequential candidates across all seats (not the five
friendliest). Write them to `/tmp/oc-redteam.md` with:

```
## Candidate 1
Title:
Claim:
Mechanism:
Evidence: <links + dates>
```

Remove seat names and scores. Spawn one subagent with `prompts/red-team.md` plus that file.
Ask it for `keep / reshape / kill`, the strongest objection, an evidence check, a security and
privacy failure mode, and a cheaper one-day test. It may not invent new proposals.

## 6. Synthesize

1. **Merge** duplicates across seats (same mechanism, different wording).
2. **Dedupe against the ledger**: same mechanism seen in the last 12 weeks is `recurring`; cite the
   earlier id and say what changed. If an earlier idea was rejected, it does not return unchanged.
3. **Score** per CHARTER §6. Promote at most three. Reject additive-only moves: every top move
   names what the project would **stop** doing.
4. **Write the candidates** to `/tmp/oc-candidates.json` (array) and add them:

```bash
node "$COUNCIL_HOME/tools/council.mjs" add /tmp/oc-candidates.json
```

5. **Write the report** `reports/YYYY-MM-DD.md` in the exact section order of CHARTER §7.
6. **Append each seat's notebook** with 2–4 lines: what it proposed, and what it should look for
   next week. Keep it short; it is a memory aid, not a transcript.
7. If the red team killed a promoted candidate, demote it and say why in "Killed this week".
8. If `NEXT.md` existed, move it to `archive/` once the report is written; it is a one-week
   assignment, not a standing one.

## 7. Surface it

- `documents_save` with title `Outside Council — YYYY-MM-DD`, folder `Outside Council`.
- `open_artifact` type `markdown`, title `Outside Council · W<week>`, content = the report.
- Spoken summary: at most six sentences. One top move, the wildcard, one thing killed, one
  question for the user. Detail belongs in the artifact.
- **Do not** open an Alfred job, install a plugin, change a setting, or edit the repo. The user
  promotes an idea in their own words ("build OC-2026-W50-2").

## 8. Verify before you say it is done

```bash
node "$COUNCIL_HOME/tools/council.mjs" check
```

Then:
- Open at least three cited URLs and confirm they support the claim they are attached to.
- Confirm the report file exists and the artifact is open.
- Any claim you could not verify is labelled `unverified` in the report **before** publishing.

If the check fails, fix the files or publish a degraded note; never claim a clean run you did not
verify.

## 9. When things go wrong

| Situation | What to do |
|---|---|
| One seat times out | Publish with four; mark the seat `failed`; its notebook unchanged |
| Three or more seats fail | Do not publish a normal report. Write a short degraded note, keep the ledger unchanged, say what failed |
| All links are vendor blogs | Mark the week "low evidence"; promote nothing; say so |
| A candidate repeats a rejected idea | Keep it out unless the evidence is materially new; cite the rejection |
| The red team kills everything | Publish the signals and the kills anyway; a week with no move is a real result |
| Model budget near $2 | Drop the red team, say so, finish with fewer sources |

## 9b. Mixed-model pilot (from 20 Dec 2026)

Two seats may be run on Claude by Dan, before the 09:00 session:

> **Not ready yet (13 Dec review).** On today's main, a helper asked for Haiku or Sonnet runs on
> Dan's own brain when that brain is not Claude (`helperModel()` in `server/relay/src/index.ts`),
> and Dan's brain is DeepSeek Flash. Until a Claude-only helper model ships and the helper audit
> records the real model id, both "Claude" seats would quietly run on DeepSeek and the comparison
> would mean nothing. These seats also spend Anthropic API credit. Do not start the pilot until
> that fix (PR 168: helper models `claude-haiku` and `claude-sonnet`, always on the Anthropic route,
> real model id in the result and the helper audit) is live. Nothing yet makes Dan run the two
> seats before 09:00 on Sunday; that trigger is a separate change.

- **Papers** — Claude Haiku 5.5 (helper model `claude-haiku`), brief `prompts/papers.md`.
- **Wildcard** — Claude Sonnet 5.5 (helper model `claude-sonnet`), brief `prompts/wild.md`.

Dan runs each with `spawn_helper` (role researcher, timeout 600) and saves the full report as a
library document: `OC Claude Papers — YYYY-MM-DD` and `OC Claude Wildcard — YYYY-MM-DD`. The run
sheet is the library document **OC Claude run sheet**.

At the start of the session, search the library:

```
documents_find("OC Claude", since: <today>)
```

- **Both present:** use them as the Papers and Wildcard seats, tag them `Claude` in the report and
  ledger, and do **not** spawn the DeepSeek versions of those two. Spawn Systems, Models and Human
  on DeepSeek as usual. The red team stays DeepSeek for this pilot.
- **One present:** use it, run the other seat on DeepSeek, and say so.
- **None:** run all five DeepSeek seats as before and add one line: "Claude half missing this week."

The Claude seat must not see the DeepSeek seat outputs before submitting; the shared library is the
only handoff. The chair records the model beside each seat. Do not make the pilot permanent until
it has one full week of comparison.

## 10. Manual deep dive

When the user asks for a topic ("go deeper on memory"), skip the five-seat fan-out. Spawn one
seat whose prompt is `prompts/<closest seat>.md` plus the user's question, add one red-team pass,
and file it as `reports/YYYY-MM-DD-<topic>.md`. Keep the same evidence bar.

---

## Appendix A — candidate JSON shape

```json
{
  "title": "One line, at most 120 characters",
  "category": "CORE | JARVIS | PROCESS | ECOSYSTEM",
  "claim": "What is true now that was not true before, in 1-3 sentences",
  "whyNow": "Why this matters to this project at this point",
  "mechanism": "The precise change, not a theme",
  "smallestTest": "One day or less, with a pass/fail number",
  "stopDoing": "What this replaces or removes",
  "evidence": [{"url": "https://...", "date": "YYYY-MM-DD", "what": "primary paper/repo/release"}],
  "score": {"impact": 1, "evidence": 1, "fit": 1, "novelty": 1},
  "effort": "S | M | L",
  "risk": "low | medium | high",
  "riskNote": "The specific failure this could cause",
  "sourceSeats": ["papers", "systems"],
  "recurringOf": null
}
```

`council.mjs add` assigns the id (`OC-YYYY-Www-N`), the date, and `status: "new"`. Do not invent ids.

## Appendix B — report skeleton

```markdown
# Outside Council — Week YYYY-Www (DD Mon YYYY)

## The week in one paragraph

## Signals
- **Title** — what changed, with [source](url) (date).

## Top moves

### OC-YYYY-Www-1 · Title
- **Category:** JARVIS
- **Claim:**
- **Why now:**
- **Mechanism:**
- **Smallest test:**
- **What we stop doing:**
- **Evidence:** [title](url) (date)
- **Score:** impact 4 · evidence 4 · fit 5 · novelty 3 · effort S · risk low
- **Risk:**
- **Files likely touched:**

## The wildcard

## Killed this week
- **Idea** — killed because ...

## Assumption to question
...

## Questions for you
1. ...

## Sources
- [title](url) — date
```
