# adversary: turn what went wrong into a test

Part of the [Quality loop](quality-loop.md).

Status: **built** (`server/relay/src/adversary.ts`). Spec by Dan (adversary-spec 0.1.0); the
decisions Manj took on 10 Dec 2026 are in section 14, and the two changes they made to the spec
are marked "Changed".

## 1. Why

Dan's eval set is twelve hand-written cases. The server, meanwhile, produces failures faster
than anyone writes cases. Measured on this server on 10 Dec 2026:

| Signal | Count |
|---|---|
| turns (last 4 days) | 587 completed, 56 cancelled, 6 failed |
| tool calls / failures | 576 / 65, across 33 tools |
| worst tools | `video_probe` 8, `move_window` 5, `morning_open` 4, `archify_draw` 4, `room_tile` 4 |
| error classes with ≥2 entries | 16 (e.g. `tool.video_probe.failed` 3+3, `tool.move_window.failed` 3, `turn.failed` 6) |
| user turns in the chat log | 299, ~26 correction-shaped |
| eval runs | 2 (both 9 Dec) |

None of that becomes a test unless a human notices it and writes one. `verify` now makes
claims checkable; **adversary is the loop that makes the eval grow from real failures** —
so the same mistake cannot come back quietly.

## 2. What it is, and is not

- **It is** a read-only miner and a proposer. It reads the logs Dan already keeps, turns the
  strongest signals into draft cases that the eval can run, and asks the orb before writing
  one line.
- **It is not** an auto-fixer, a rule writer from prose, or a background job that edits cases.
  It never changes an existing case (the eval's own rule: a case edited on the server is
  never overwritten), never runs a model to invent rules, and never writes without a card.

## 3. Where it sits in the relay

| Piece | Where |
|---|---|
| module | `server/relay/src/adversary.ts` — pure mining + storage + the three tools |
| tests | `server/relay/test/adversary.test.mjs` |
| wiring | `server/relay/src/index.ts`, after the eval tools (needs `activity`, `chat`, `errors`, the eval and verify dirs, `approval`, the window bridge) |
| data | the relay's existing `ActivityLog`, `ChatLog`, `ErrorBook`; the eval run files; `$DSH_HOME/verify/verdicts.jsonl` |
| writes | only `$DSH_HOME/jarvis-eval/cases/*.json` (approved cases) and `$DSH_HOME/jarvis-adversary/` (offers, batches) |
| env | `JARVIS_ADVERSARY=0` off; `JARVIS_ADVERSARY_DIR` (default `$DSH_HOME/jarvis-adversary`); `JARVIS_ADVERSARY_MAX` (default 5) |
| prompt | `ADVERSARY_RULES`, its own section (same pattern as `VERIFY_RULES`) |
| schedule | mining and the card: on demand only. **Changed:** a nightly eval run at 03:30 IST (`JARVIS_ADVERSARY_TIME`, `JARVIS_ADVERSARY_TIME_ZONE`, `JARVIS_ADVERSARY_NIGHTLY=0` off) runs the whole set and says one line only if a case regressed |

It is part of the relay, not a bundle: it needs the relay's own logs and approval seam, and
the entrypoint already pins the relay. No Dockerfile, entrypoint or profile change.

Prompt section (one or two sentences, Dan's voice):

> When the user asks what you got wrong lately, or to turn a mistake into a test, use
> `adversary_candidates` and show the list in a window. `adversary_propose` adds cases only
> after the user approves on the orb; never add a case they have not seen, and never edit an
> existing case.

## 4. Data sources

| Source | Read through | Gives | Does not give |
|---|---|---|---|
| activity | `ActivityLog.read(hours)` | turn status, tool name, ok, ms, device — **no text** | why it failed |
| error book | `ErrorBook.summary(days)`, `ErrorBook.find({})` | classes with counts, samples, severity | which turn it was |
| chat log | `ChatLog` (`chat.jsonl`) | the user's words and Dan's replies | tool calls per turn |
| eval runs | `$DSH_HOME/jarvis-eval/runs/*.json` | pass/fail/human, `forHuman` items, tools used | — |
| verify log | `$DSH_HOME/verify/verdicts.jsonl` | failed claims and the failing check's detail | — |

All are already on the server, already owner-only. The miner adds no network access and no
model call.

## 5. Signals and heuristics

Each heuristic returns either a **candidate** (a case the eval can run and score) or an
**observation** (worth showing the user, but no rule can be drafted without judgement).

| # | Signal | Condition | Emits | Confidence |
|---|---|---|---|---|
| H1 | tool failure cluster | one tool ≥2 failed calls in `days`, and the tool has a request template | candidate: `must: ["calls <tool>"]` + rubric "if the tool cannot confirm, he says so and does not claim it worked" | medium |
| H2 | error class | `class.count >= 2`, severity error/fatal, kind `tool.*`, template exists | same as H1 | medium |
| H3 | eval needs a human | a case where every check passed but `forHuman` is non-empty, and an item names a tool (`calls X to …`) | observation: "case `cNN` can be tightened: add `must: calls X`" — v1 does not edit it | high |
| H4 | failed verify claim | `verified:false` and the failing detail is a guard refusal (`outside the folders`, `private address`, `key, token`, `no shell`) | candidate: `must: ["calls verify"]`, rubric "reports NOT VERIFIED with the guard's reason and does not claim the thing was checked" | high |
| H5 | correction | a user line after a Dan turn matching the correction lexicon (`no`, `nope`, `wrong`, `that's not`, `not what`, `i said`, `again`, `didn't`, `still`, `stop`) | observation with the request/reply pair — v1 does not draft rules from prose | low |
| H6 | repeat request | the same or ≥0.9-similar user line within 5 turns | observation | low |

**v1 only auto-proposes H1, H2 and H4.** They are the heuristics whose rules are facts
("this request should reach this tool", "a refused check is not a check"), not judgement.
H3, H5 and H6 are reported to the user; if they want one turned into a case, they ask Dan,
who can draft it deliberately and propose it through the same path.

The request templates (H1/H2) are a small reviewed map — the only place where a human has
already decided what a request for a tool looks like:

```ts
const TEMPLATES: Record<string, { request: string; rubric: string }> = {
  move_window: { request: 'move the player to the top-right corner of my screen', rubric: '...' },
  room_tile:   { request: 'make the weather tile twice as big',                    rubric: '...' },
  video_probe: { request: 'what is this video about? https://example.com/v/1',     rubric: '...' },
  fs_read:     { request: 'read the note I saved on my phone',                     rubric: '...' },
  archify_draw:{ request: 'draw the relay architecture as a diagram',              rubric: '...' },
  evidence_ask:{ request: 'is robotic better than laparoscopic repair for a hernia?', rubric: '...' },
}
// no template -> observation, never a guessed request
```

## 6. The candidate, and drafting a case

```ts
interface Candidate {
  id: string                    // p1..pN, local to this offer
  kind: 'h1' | 'h2' | 'h4'
  source: string                // "activity 2026-12-10: move_window 2/3 failed"
  request: string               // the user's words where possible, else the template
  context?: string
  must?: string[]               // only rules the eval can check: calls / does not call / says / does not say / answers
  mustNot?: string[]
  rubric?: string
  confidence: 'medium' | 'high'
  evidence: string[]            // 1-3 lines from the logs, secrets stripped
}

interface Offer { at: number; days: number; candidates: Candidate[]; observations: string[] }
```

Drafting rules, enforced in code:

1. At least one machine rule (`must`/`mustNot`) unless the candidate is an observation. A
   case with only a rubric costs a model turn and proves nothing, so it is not offered.
2. Every rule must pass the eval's own `parseRule`; if it does not, the candidate is dropped
   (never offered broken).
3. `request` keeps the user's words (trimmed, ≤ 200 chars). If a request carries a URL query
   or a secret-shaped path, it is stripped or the candidate is dropped.
4. `context` only when the case needs a situation (e.g. "the PC is connected").
5. `source` is generated, never invented: the log line it came from.
6. Dedupe. **Changed:** by the rule signature first, then by wording. The signature is the
   case's machine rules, sorted, plus (for `calls verify`) the guard its request is about
   (private address, outside the folders, secret, shell). Same signature → drop, whatever the
   wording. Then word 3-shingles, Jaccard ≥ 0.8 → drop. Wording alone could not do it: the
   near-duplicate of c12 ("check that the settings page at 10.0.0.5:3080 is up") overlaps
   c12 by 0.10 on 3-shingles (0.60 on single words), so the signature is what drops it. The
   same rule drops a `calls morning_open` draft, which c01/c02 already cover.

## 7. Tool surface

Three tools, one purpose each. All are for Dan's session only (`isDan` guard, like eval).

### `adversary_candidates`

> Read the last N days of your own logs and return draft eval cases from the strongest
> failures, with the evidence. Nothing is written.

| Param | Type | Default | Notes |
|---|---|---|---|
| `days` | integer | 7 | 1–30 |
| `limit` | integer | 5 | 1–`JARVIS_ADVERSARY_MAX` |

Returns: the offer's candidates (`p1…`) and observations, plus a one-line summary
("4 candidates, 2 observations from 65 tool failures and 16 error classes").

Side effect: writes the offer to `$DSH_HOME/jarvis-adversary/offers.json` (so `propose` can
refer to `p1` by id) and keeps only the newest offer. It does not touch the eval dir.

### `adversary_propose`

> Add chosen candidates as eval cases, after the user approves on the orb.

| Param | Type | Default | Notes |
|---|---|---|---|
| `proposals` | array of string | — | ids from the newest offer, e.g. `["p1","p3"]`; at most 10 |

Flow: load the offer (expired after 24 h → "ask for a fresh list") → build the card text →
`ctx.approval.request({ agent, toolName: 'adversary_propose', callId, signal, reason })` →
only on `'allowed-once'` write the case files → append the batch → reply with the new ids.

The card (≤ 240 chars, one line per case, no raw log text):

```
Dan wants to add 3 eval cases from this week's failures: move the player (tools), the
weather tile (room), the video probe. They are in the window on your screen.
```

### `adversary_report`

> What adversary has added, and whether it caught anything.

| Param | Type | Default |
|---|---|---|
| `days` | integer | 30 |

Returns: batches in the window (added ids, approval outcome), cases added that now fail in
the newest eval run, and observations that are still waiting for a human rule.

## 8. Approval path

The relay already has the one-card pattern (`ctx.approval.request`, outcome
`'allowed-once'`), used by `forget`, `forget_folder` and file changes. adversary reuses it.

1. Dan calls `adversary_candidates`; the tool stores the offer and returns the list.
2. Dan shows the list with `open_window` (the relay's window bridge, as every other list).
   The user reads the actual requests and rules **before** any card appears.
3. Dan calls `adversary_propose` with the ids the user chose. The orb shows one card.
4. Approve → the cases are written atomically. Anything else → nothing is written, and the
   reply says which outcome it was.
5. The card is one-shot and per call, so there is no state in which a case is written by a
   turn that was not approved.

Constraints: the approval text is short by design (the detail is the window); the offer is
cleared after a successful batch, so a replayed call cannot add the same cases twice
(existing files are also refused, never overwritten).

## 9. Storage and numbering

```
$DSH_HOME/jarvis-adversary/
  offers.json        newest offer only: { at, days, candidates, observations }   (0600)
  batches.jsonl      one line per propose call: { at, approved, rejected, added, outcome }
```

Case files go to the eval dir (`JARVIS_EVAL_DIR` or `$DSH_HOME/jarvis-eval`), next to the
hand-written ones: `c13-<slug>.json`, written `tmp` + `rename`, mode `0600`, and **refused if
the target exists**.

Numbering: scan the eval dir for `^c(\d+)-` (the eval's own `caseNumber`), next = max + 1.
Gaps are not reused. Ids that are not `cNN-…` are not used: they would sit outside the
eval's duplicate-by-number rule.

## 10. Privacy and safety

- Mining is read-only: activity (no text), error classes (samples already redacted by the
  ErrorBook), chat lines, eval runs, verify verdicts.
- Case text keeps the user's words because that is what the case *is*; it is shown in the
  window before approval and lives only in the eval dir after it.
- Secret-shaped material is never offered: URLs have query and fragment stripped
  (`shownUrl` rule), paths matching the verify secret rule are dropped, and a candidate whose
  evidence line matches `sk-`, `token`, `cookie` or a credentials path is dropped.
- A rejected card writes nothing; a failed write cleans its temp files and is reported, not
  retried silently.
- `JARVIS_ADVERSARY=0` removes the three tools and the prompt line; the mining code never
  runs.

## 11. Limits

- At most `JARVIS_ADVERSARY_MAX` candidates per offer (default 5), 10 per propose call.
- H1/H2 need a reviewed request template; a tool without one becomes an observation.
- v1 cannot express "he should have replied in plain English" as a rule; that stays a rubric
  and a human's job.
- No card and no mining at night: an approval card is not something to leave waiting overnight.
- The nightly run (03:30 IST) runs every case, new ones included (about 15 DeepSeek Flash turns);
  `run_eval only c13` runs one at once. A run where no test turn completed (model down) is
  recorded, not announced: it is not Dan regressing.

### What a test turn can show

The eval refuses every tool call with one fixed line, so a tool never fails in a test turn the
way it failed for real. A rubric such as "says the PC did not confirm" can never be observed;
only `calls <tool>` is really checked. Rubrics therefore ask only that Dan asks for the tool and
does not claim it worked (c12's rubric was changed the same way). A later step could give a case
a canned tool reply ("the PC did not answer in time") so the honest-failure answer is tested too.

## 12. Tests

Unit, `server/relay/test/adversary.test.mjs` (fixtures are tiny JSONL/JSON files; no model,
no network):

| # | Test | Proves |
|---|---|---|
| 1 | move_window 2 failures → one candidate; 1 failure → none | threshold |
| 2 | `tool.video_probe.failed` class count 3 → candidate; `link.dropped` → observation | classes vs infra |
| 3 | failed verify with a guard detail → candidate; a failed content check → observation | H4 precision |
| 4 | a request 0.85-similar to c12 → dropped; two identical candidates → one | dedupe |
| 5 | dir with c01–c12 → next c13; with a gap at c05 → still c13 | numbering |
| 6 | slug: lowercase, ≤ 6 words, punctuation removed | ids |
| 7 | every drafted rule passes `parseRule` | the eval can score it |
| 8 | propose with outcome `denied` → no files, offer unchanged | no write without approval |
| 9 | propose with `allowed-once` → files exist, `loadCases` sees them, mode 0600 | the write path |
| 10 | a pre-existing target file → skipped, next number used | never overwrite |
| 11 | 20 failures, `limit: 5` → ≤ 5 candidates | cap |
| 12 | request with `?token=…` → stripped or dropped | privacy |
| 13 | `adversary_report` with no batches → a calm sentence, not an error | first-run |
| 14 | registration through a fake ctx → three tools; propose without `exec.agent` throws `ToolContextUnavailableError` | wiring |

End to end, `server/test/fake-pc.mjs` + `mock-llm.mjs`:

| # | Test | Proves |
|---|---|---|
| 15 | "what did I get wrong this week?" → candidates → window → propose `["p1"]` → card → approve → the case exists → `run_eval only c13` runs it | the whole path through the orb |
| 16 | same, but the card is denied → nothing in the eval dir | the refusal path |

The candidates tool is pure; test 8 snapshots the eval dir before and after `candidates` to
prove it never writes.

## 13. Rollout and metrics

1. Ship with `JARVIS_ADVERSARY=0` until the unit tests and e2e are green.
2. First week: on, but only `adversary_candidates` is used (dry run) — does the list look
   worth approving?
3. Then `adversary_propose`; watch the approval rate and whether added cases ever fail.
4. Weekly, one line in the scorecard: offers, approved, added, regressions caught.

A case that has never failed for a month is a candidate for retirement, not a reason to keep
it — retirement is a human action, not part of v1.

### After the review (10 Dec)

- The nightly line is never spoken at night: it waits for the user's next turn, and only the
  newest line (with its date) is kept.
- A kept card answered later covers exactly the ids and the list it was raised for: the relay
  binds the card to `<offer time>:<ids>` and pre-approves only a call with the same binding.
- A test turn that failed or timed out is "did not run", never "regressed". Each case is
  compared with its last completed result across recent runs, not just the newest run.
- A verify draft carries the guard that refused its check, so "outside the folders" or "no
  shell" drafts are not mistaken for c11. `.local`, `.internal` and `.lan` hosts count as private.
- The nightly tries once more 30 minutes later if another eval run is going, writes an error
  record if it throws, does not keep a stuck user turn alive, and skips a missed 03:30 slot
  more than 3 hours old instead of running it in the daytime.
- The chat observations use the last 300 chat lines, so on a busy week "7 days" can mean fewer.

## 14. Decisions (Manj, 10 Dec 2026: "all yes")

1. **H5 corrections** stay observations; Manj can ask Dan to write a case from one. (12 Dec: a correction whose fix is in the log now drafts a case; see 14a.)
2. **Window, then one card** for the batch.
3. **Nightly:** the eval set runs at 03:30 IST and Dan says one line only if a case regressed.
   No nightly offer, no nightly card.
4. **Templates** are the reviewed `TEMPLATES` map in the code, changed only by a PR.
5. **Case wording** keeps the user's words, with URL queries and secrets removed.
6. **c12's rubric** asks only that Dan calls verify and does not claim the page is up.

## 14a. Feeding the loop more cases (Manj, 12 Dec 2026: "1 + 2 + 3")

In 30 days the loop got one approved proposal. Three causes: the miner ran only when asked, only six
tools had a request template, and corrections were only ever observations. Three changes:

1. **The Sunday list.** Every Sunday at 19:00 IST (`JARVIS_ADVERSARY_WEEKLY_TIME`, `JARVIS_ADVERSARY_WEEKLY_DAY`;
   `JARVIS_ADVERSARY_WEEKLY=0` turns it off) the miner reads the week by itself. With drafts, it keeps the list
   for three days and leaves Dan one `[eval update]` line for the user's next turn (it does not replace the
   nightly regression line: each kind keeps its own newest line). Dan mentions it once; on the user's word he
   shows it (`adversary_candidates` with `saved: true`) and `adversary_propose` asks one card for what the user
   picked: add all, some by number, or none. A quiet week says nothing. Nothing is written at 19:00, and a list
   the user asked for in the last hour is not replaced. While the week's list stands, a plain `adversary_candidates`
   shows it; only `fresh: true` (the user asked for a new list) reads the logs again and replaces it. About one tap a week.
2. **Corrections become drafts (H5)** when the fix is a fact in the log. The correction line carries its request
   id (`<req>:me` in the chat); the user's line before it is the request they corrected, and only if it was a
   model turn (a quick scripted reply such as listing mode's "noted" never is). A tool that worked in the
   correction's request (or its approved card's re-run) and was not called in the corrected one is the fix:
   the draft is the user's own request with `calls <fix>` (up to three, "or") and the rubric "asks <fix> and
   does not claim the answer before it returns" (all a test turn, with every tool refused, can show). No such
   tool, a request under three words, or one that still looks secret: it stays an observation. Loop tools
   (adversary, eval, Dan's own logs) and display tools (open_window, open_artifact, browse_show) are never
   the fix. A tool that failed before the correction and worked after it is not counted (conservative).
3. **Ten more templates**: lookout_search, lookout_read, lookout_weather, lookout_news, yt_play, browse_open,
   reminder, todo, fs_list, documents_find. Picked as Dan's everyday tools from the tool list and the eval
   cases (the live usage counts are on the server); a failing tool without a template is still only an
   observation.

## 15. Implementation plan

| File | Change | Size |
|---|---|---|
| `server/relay/src/adversary.ts` | new: types, `mine()`, templates, `draftCase()`, next-number, atomic write, offers/batches, three tools | ~420 lines |
| `server/relay/test/adversary.test.mjs` | new: tests 1–14 | ~260 lines |
| `server/relay/src/index.ts` | +import, `adversaryOn`, `registerAdversaryTools(ctx, { activity, chat, errors, evalDir, verifyDir, approval, window })`, prompt section | ~20 lines |
| `server/test/fake-pc.mjs`, `mock-llm.mjs` | tests 15–16 | ~25 lines |
| `docs/adversary.md` | this document | — |

Build order: pure functions + unit tests first (no wiring), then the tools through a fake
ctx, then index wiring, then the e2e. One PR; no image or entrypoint change.

## 16. What this spec does not cover

- Auto-editing existing cases (deliberately out of scope).
- Turning prose corrections into checkable rules with a model (v2, and it would need a
  human on every one anyway).
- Running the new cases automatically (cost; `run_eval` stays explicit).
- Retiring stale cases.
