# Dream, Stage 1: the nightly report

Dream's nightly pass, **report only**. It runs at **03:00 Asia/Kolkata**, reads
Dan's memory, applies fixed rules, and writes a report of what it *would* do.
It changes nothing in MemPalace: it never adds, updates, deletes, or touches the
knowledge graph. Stage 2 will act on a report only after a few nights of reports
have been read.

```
03:00 ──► list rooms / drawers (wing "dan") ──► fixed rules ──► reports/<date>-<time>.md + .json
                                                                    │
                                                       dream_report / dream_now (read-only)
```

## What it proposes

| Operation | Rule | Notes |
|---|---|---|
| **Refile** | A memory in `facts` or an older free-form room whose text clearly belongs to one of the eight folders | Only when one folder wins by fixed vocabulary; a tie is reported as ambiguous and left alone |
| **Merge** | Two or more memories whose text is identical after normalisation (case, width, whitespace, trailing punctuation) | Keeps the oldest as canonical; near-duplicates are never proposed for merging |
| **Promote** | A **typed** user sentence that matches a short whitelist of lasting statements (`remember…`, `I'm allergic to…`, `I prefer…`, `my birthday is…`, …) | Copies the exact sentence, never rewrites it; questions, hypotheticals, third parties and secrets are excluded |
| **Digest** | One short view per folder with at least two memories | Built only from quotes plus dates and ids; skipped when the folder's quotes are unchanged since the last report |
| **Archive** | Conversations filed more than 90 days ago | A report of the move to `archive`; nothing is moved or deleted |

The rules live in `server/relay/src/dream-policy.ts` and are unit-tested. There
is no model call.

Merge runs first: a copy it would set aside is never also refiled or quoted in a
digest. A typed sentence is not promoted when `remember` already saved something
in the same turn (a fact filed from 5 minutes before to 30 seconds after the
exchange), because that fact is the same thing in Dan's wording. Spoken messages
are never promoted (speech recognition can mishear), so most promotions will come
from typed chat.

## What it never does

- No write of any kind to MemPalace (asserted in the integration test: only
  `mempalace_list_rooms`, `mempalace_list_drawers`, `mempalace_get_drawers` are called).
- No refiling of conversations; the verbatim archive stays in place.
- No merging of near-duplicates.
- No promotion from voice messages (`the user said`) in Stage 1.
- No deletion, no knowledge-graph writes, no rewriting of a quote.
- No inference from behaviour; a sentence either matches a fixed pattern or it does not.

## Where the report goes

```
$DSH_HOME/dream/
├── reports/
│   ├── 2026-12-10-0300.json    structured, for Stage 2
│   └── 2026-12-10-0300.md      readable
├── report-state.json           promotionSince, reported quote keys, digest hashes
└── schedule.json               the 03:00 task's last run
```

The last 30 reports are kept. `report-state.json` is written atomically and is
moved aside if unreadable. The promotion window advances only after the report
is on disk, so a failed night is retried.

## Bounds

One night is bounded even when the palace is large:

| | |
|---|---|
| Knowledge scanned | 1,000 memories |
| Conversations read | 1,000 (300 with full text for promotion) |
| Refile proposals | 200 |
| Merge proposals | 50 |
| Promotions | 50 |
| Digests | 8 |
| Archive proposals | 500 |
| Wall clock | 5 minutes |

When a bound is hit, the report says so (`truncated: true`) and the next night
continues from the same place.

## Dan's tools

- `dream_report` — the latest report, with its file path.
- `dream_now` — run a report now. It is still report-only; only the user's request
  should trigger it.

`dream_status` also shows the last report line.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `JARVIS_DREAM_TIME` | `03:00` | Local time of the nightly report |
| `JARVIS_DREAM_TIME_ZONE` | `Asia/Kolkata` | IANA time zone for the schedule and report names |
| `JARVIS_DREAM_DIR` | `$DSH_HOME/dream` | Where reports and state live |

No new container, dependency, or model key.

## Reading a report before Stage 2

Check three things over a few nights:

1. **Refile** — are the proposed folders right, and are ambiguous ones left alone?
2. **Promote** — is every quote actually the user's typed words, about the user,
   and genuinely lasting? A false promotion is the expensive mistake.
3. **Digests** — do they read as quotations, never as claims Dan invented?

Only then should a later stage be allowed to move, merge, promote, or write a
digest.

## Tests

```
cd server/relay
node --test test/dream-policy.test.mjs test/dream-report.test.mjs test/dream-run.test.mjs
```

- `dream-policy.test.mjs`: folder vocabulary, ambiguity, exact comparison,
  sentence splitting, typed-only parsing, promotion whitelist and exclusions.
- `dream-report.test.mjs`: atomic cursor, newest report, Markdown, pruning.
- `dream-run.test.mjs`: one full night against a fake palace (refiles, one exact
  duplicate, one promotion, two digests, one archive), a second night that does
  not repeat itself, and no write call of any kind.

## Note for Stage 2

The cursor (`promotionSince`) and the reported quote keys stop a quote from being
reported twice. Stage 2 must apply from the saved report files, or reset that
state, or promotions reported during Stage 1 will never be applied.

## Not in Stage 1

- Applying a report (Stage 2).
- The morning note in the morning review (Stage 3).
- Contradiction handling through the knowledge graph (Phase 3).
- The actual 90-day move to `archive`; the report only counts it.
