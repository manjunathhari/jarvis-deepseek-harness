# The Outside Council

A standing research circle that looks at AI, agentic AI, LLM systems and adjacent fields from
**outside** the project, and brings back a small number of evidence-backed, buildable moves.

Its product is not a news digest. It is a weekly brief, a scored ledger, and a clear account of
what it rejected and why.

## Definitions vs state

- **Definitions** live here, in the repository: the charter, the runbook, the seat briefs and
  this bookkeeping tool. They are versioned and reviewable.
- **State** lives in `COUNCIL_HOME` (default `/data/dsh/jarvis-council`): `ledger.json`,
  `reports/`, `seats/`, `DECISIONS.md`, `NEXT.md`, `archive/`. It is user data and is never
  committed.

`sync` copies the definitions into `COUNCIL_HOME` and leaves the state alone.

## Layout

```
council/
  CHARTER.md          the rules: independence, evidence bar, scoring, promotion
  RUNBOOK.md          the weekly procedure
  prompts/            one brief per seat, plus the red team and upgrade assessor
  tools/council.mjs   sync, status, add, close, search, check
  seats/              README only: notebooks are state
  reports/            README only: weekly reports are state
  examples/           the first brief, as an example
```

## Run it

On the server, after a checkout of this repository:

```bash
COUNCIL_HOME=/data/dsh/jarvis-council node council/tools/council.mjs sync
COUNCIL_HOME=/data/dsh/jarvis-council node council/tools/council.mjs status
```

The Sunday session reads `$COUNCIL_HOME/CHARTER.md`, `$COUNCIL_HOME/RUNBOOK.md` and the seat
briefs under `$COUNCIL_HOME/prompts/`. The schedule is a normal DSH scheduled task; see the
runbook.

## Why it is outside

The seats may read papers, repositories, specifications and studies. They may **not** read the
project's logs, sessions, activity data or the Jeeves backlog. The chair may read the Council's
own ledger for deduplication only. The point is to import a view the project cannot generate
from its own traces.

## Mixed models

The weekly procedure allows two seats to run on Claude through Dan, with the other three on
DeepSeek. The first pilot is Papers and Wildcard. The Claude reports are saved as documents in
the shared library (`OC Claude Papers — <date>`, `OC Claude Wildcard — <date>`); the 09:00
session uses them if present. See `RUNBOOK.md` §9b. This is a one-week test, not a permanent
split.

## Status

The first brief (13 Dec 2026) is in `examples/`. The ledger, later reports and seat notebooks
are in `COUNCIL_HOME`.
