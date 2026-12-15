# Dream, Stage 1: the nightly report

Dream's nightly pass, **report only**. It runs at **03:00 Asia/Kolkata**, reads
Dan's memory, applies fixed rules, and writes a report of what it *would*
suggest. It changes nothing in MemPalace: it never adds, updates, deletes or
touches the knowledge graph.

**Refile is a suggestion even here, and will stay one in later stages** until the
rules have an accuracy the user has seen. A suggestion waits for a yes; nothing
in this pass moves a memory.

```
03:00 ──► rooms + drawers (wing "dan") ──► fixed evidence rules ──► reports/<date>-<time>.{md,json}
                                                                        │
                                                             dream_report / dream_now (read-only)
```

## What it suggests

| Operation | Rule |
|---|---|
| **Refile** | A memory in `facts` or an older free-form room whose text has **enough evidence** for one folder. Suggestions only. |
| **Merge** | Identical text after normalisation (case, width, whitespace, trailing punctuation). Oldest is canonical; extras are listed for `duplicates`. Near-duplicates are never proposed. |
| **Promote** | A **typed** user sentence matching a short whitelist of lasting statements (`remember…`, `I'm allergic to…`, `I prefer…`, `my birthday is…`, …), copied verbatim. Questions, hypotheticals, third parties, voice and secrets are excluded. |
| **Digest** | One short quote view per folder with ≥2 memories, skipped when the folder's quotes are unchanged. |
| **Archive** | Conversations filed more than 90 days ago, reported as a move. Nothing is moved or deleted. |

## Refile evidence: why a single word is not enough

A memory is suggested for another folder only when all of these hold:

1. **At least two independent signals** on the same text.
2. **At least one phrase**, not only single words.
3. **A score of at least 3** (a phrase is 2, a single word is 1).
4. **A margin of at least 2** over the next-best folder; otherwise it is "too
   close" and stays put.
5. **No shared word**: any term the folder definitions claim in more than one
   folder counts for neither. That list is derived from the definitions, not
   typed by hand. `task`, `note`, `plan`, `decision(s)`, `condition` and
   `my boss` are in it today.
6. **No source-folder word**: a room's own name and its singular/plural words do
   not count as evidence to leave that room (`tasks` contributes `task`/`tasks`,
   `work_notes` contributes `work`/`note`/`notes`).

The report prints, for every suggestion, the score and each matched term with a
quoted fragment of its sentence. For every memory that had some evidence but
failed, it prints a "not suggested" line with the score, the reason (only one
signal, no phrase, below threshold, two folders close) and the ignored shared or
source-folder words.

## Duplicates and remembered facts

Merge runs first: a copy it would set aside is never also suggested for refiling
or quoted in a digest. A typed sentence is not promoted when `remember` already
saved something in the same turn (a fact filed from 5 minutes before to 30
seconds after the exchange), because that fact is the same thing in Dan's
wording. Spoken messages are never promoted (speech recognition can mishear).

## What it never does

- No write to MemPalace (the integration test asserts only the three read tools
  are called).
- No refiling of conversations; the verbatim archive stays in place.
- No merging of near-duplicates.
- No promotion from voice messages in Stage 1.
- No deletion, no knowledge-graph writes, no rewriting of a quote.
- No inference from behaviour; a term either matches or it does not.

## The report states its window

The top of every report says:

- how many memories were read against the total;
- how many of those were folder memories (all folders are read);
- how many conversations were in the window, and the local timestamp the window
  starts at (the last report, or seven days ago on the first run);
- how many older conversations were deliberately not read;
- the bound that cut the run, if any, and the stage it came before.

Bounds: 1,000 knowledge memories · 300 per knowledge room ·
300 conversations read for promotion · 200 refile suggestions · 50 merges ·
50 promotions · 8 digests · 500 archive proposals · 5 minutes. When a bound is
hit the report names it (`bound`) and, if it stopped before digests, says so.

Conversations are listed twice, each time filtered by MemPalace on `filed_at`
before paging: once `since` the window start (for promotion) and once `before`
the 90-day line (for archive). Until 14 Dec there was one listing of the whole
archive capped at 1,000; MemPalace lists oldest first, so once Dan had more than
1,000 chats the cap cut off the newest ones, the very chats the window is for,
and the cursor then moved past them for good. The cursor moves only past an unbroken run of chats that were fully looked at.
Whatever stopped the night (the 300-chat listing cap, the 50-promotion cap, the
5-minute deadline, or a chat that could not be read), the next window starts
at the first chat not yet looked at. Chats filed in the same millisecond as
that one and already read are remembered by id (`doneAtCursor`), so a group is
neither skipped nor read twice. A chat that cannot be read three nights running
is passed over and named in the skipped list. If the memory server ignores the
date filter, the report says so, reads no chats and leaves the cursor alone.

## Digests and identical runs

A digest is skipped when the folder's full text hashes to the same value as the
last report. The report then says **"Unchanged since the last report: …"**
instead of a silent zero. If a bound stopped the run before the digest stage, it
says **"Digests were not reached before the bound."**

The scan is deterministic: rooms in the agreed order, then drawers by id, then
filing time. Two runs at the same instant over the same memories produce the same
report; the test asserts this byte for byte.

## Where the report goes

```
$DSH_HOME/dream/
├── reports/2026-12-10-0300.json
├── reports/2026-12-10-0300.md
├── report-state.json      promotionSince, reported quote keys, digest hashes
└── schedule.json
```

The last 30 reports are kept. The cursor advances only after the report is on
disk, so a failed night is retried.

## Dan's tools

- `dream_report` — the latest report and its path.
- `dream_now` — run one now (still report-only).
- `dream_status` shows the last report line.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `JARVIS_DREAM_TIME` | `03:00` | Local time |
| `JARVIS_DREAM_TIME_ZONE` | `Asia/Kolkata` | IANA zone |
| `JARVIS_DREAM_DIR` | `$DSH_HOME/dream` | Reports and state |

No new container, dependency, or model key.

## Tests

```
cd server/relay
node --test test/dream-policy.test.mjs test/dream-report.test.mjs test/dream-run.test.mjs
```

32 tests. They include the two bad refiles from the 9 Dec report, a genuine
health fact sitting in `tasks`, shared-word and source-room exclusion, the
two-fold ambiguity margin, identical-run determinism, the digest-unchanged
explanation, the pre-digest bound, and the no-write assertion.

## Note for Stage 2

The cursor (`promotionSince`) and the reported quote keys stop a quote from being
reported twice. Stage 2 must apply from the saved report files, or reset that
state, or promotions reported during Stage 1 will never be applied.

## Not in Stage 1

- Applying a suggestion (Stage 2; refile still waits for a yes).
- The morning note in the morning review (Stage 3).
- Contradiction handling through the knowledge graph.
- The actual 90-day move to `archive`; the report only counts it.
