# missions: an objective that outlives the conversation

Part of the [Quality loop](quality-loop.md).

Status: **built** — `server/relay/src/missions.ts`, 12 unit tests, relay wiring (patch 0002 in
the handover). This is the fourth loop after verify (claims), adversary (tests) and apprentice
(procedures): the horizon.

## 1. Why

Dan can check a claim (`verify`), keep a procedure (`apprentice`) and grow his test set
(`adversary`). None of those can hold one objective across days. He has a per-session goal
(DSH's goal tools), one-shot Alfred jobs and schedule events, but “get the folder feature to a
state I'd ship” lives only in the chat and dies with it. A mission is the durable object: what
we are trying to finish, which step is next, and what would count as done.

## 2. What a mission is

```ts
interface Mission {
  id: string                 // m1, m2… never reused
  title: string
  why: string                // so a later day knows when to stop
  steps: Array<{ text: string; done: boolean; doneAt?: number; evidence?: string }>
  due?: string               // YYYY-MM-DD, the user's local date
  status: 'active' | 'paused' | 'done' | 'abandoned'
  createdAt: number; updatedAt: number; closedAt?: number; note?: string
}
```

- **A step is closed only with evidence** — a `verify` verdict line, or “the user said it is
  done”. The tool refuses empty or one-word evidence, so “done” is a record, not a feeling.
- **When every step is done the mission closes itself** (`status: done`). A mission whose
  objective is dropped is closed by the user, not deleted; `mission_status` still shows it.
- **A rewritten plan keeps what is done**: a step whose text is unchanged keeps its done flag,
  evidence and date; a changed step is a new step.

## 3. Where it sits

| Piece | Where |
|---|---|
| module | `server/relay/src/missions.ts` |
| tests | `server/relay/test/missions.test.mjs` — 12 unit tests |
| wiring | `server/relay/src/index.ts`, after apprentice; `JARVIS_MISSIONS=0` off |
| store | `$DSH_HOME/jarvis-missions/missions.json` — one file, 0600, atomic write |
| env | `JARVIS_MISSIONS_DIR` (default `$DSH_HOME/jarvis-missions`), `JARVIS_MISSIONS=0` |
| prompt | `MISSION_RULES` + the open missions, section `deployment:missions` (order +9) |

No Dockerfile, entrypoint or profile change.

## 4. Tool surface

| Tool | What it does |
|---|---|
| `mission_save({ id?, title, why, steps, due? })` | Creates a mission (m1…), or rewrites the plan of an open one. Steps: 1–40, each ≤ 200 chars; title ≤ 120; why ≤ 500; due `YYYY-MM-DD`. |
| `mission_step({ id, step?, evidence })` | Closes one step — the first open one, a number (“2”), or words from it. Evidence ≤ 400, at least 3 characters. |
| `mission_status({ id? })` | Without an id: the open ones (≤ 20) and the last three closed. With one: the mission, its steps, each evidence, its due date. |
| `mission_close({ id, outcome, note? })` | `done` or `abandoned`, with a one-line note. The mission is kept. |

Bounds: 50 open missions (refuse a new one, ask to close first), 40 steps, evidence 400 chars,
store file read capped at 2 MB. A corrupt or unreadable store is an empty store, never a throw.

## 5. The prompt section

The rules plus the open missions, oldest due first, at most five:

```
Your missions:
- m1 Ship the folder feature — 1/3 steps, next: "Test it on the PC" (due today)
- m2 Repair the backup — 0/2 steps, next: "Find the missing key" (overdue, due 2026-12-01)
```

It is built once per conversation (like the apprentice list): a mission created mid-conversation
is reached with `mission_status`, not the prompt. A paused mission is listed as paused; it does
not nag with a due marker change.

## 6. What it deliberately does not do (v1)

- **No autonomous turns.** A mission does not wake Dan. The due date is a marker in the prompt
  and the status; the morning review can carry a line in v2. Nothing starts a model turn at 3am.
- **No Work-window panel.** The tools and the prompt are the surface; the Work window section
  (`work_open`) is the v2 UI.
- **No reminders or notifications** — `schedule` and `reminder` already exist; a mission is not a
  calendar.
- **No verify call inside `mission_step`.** Dan runs `verify` (or the user says so) and pastes
  the verdict as evidence. Running it from the step would couple two tools and make the evidence
  Dan's own claim again.
- **No dependencies between steps**, no per-step due dates, no assignees, no time budget.
- A plan rewrite that changes a step's wording loses that step's done mark (the text is the
  identity). The docs say so; v2 could match by position or a stable id.

## 7. Tests

`server/relay/test/missions.test.mjs` — 12 tests, no model, no network:

| # | Test |
|---|---|
| 1 | a save creates m1, trims, keeps the steps, 0600 |
| 2 | titles, whys, steps, duplicates and dates are checked |
| 3 | ids go up; a full shelf (50) refuses another |
| 4 | rewriting a plan keeps the done steps whose text did not change |
| 5 | a closed mission cannot be rewritten |
| 6 | a step needs evidence; the last one closes the mission |
| 7 | a step by number or words; unknown and already-done refused |
| 8 | status lists the open ones and shows one in full with evidence |
| 9 | the prompt lists at most five, oldest due first, with due markers |
| 10 | closing is done or abandoned; the closed mission stays visible |
| 11 | the store is atomic and 0600; a corrupt file is an empty store |
| 12 | only Dan; no agent session is needed |

## 8. Next (v2, in value order)

1. **A due line**: a mission due today/overdue appears in the morning review, once — the same
   channel as the adversary line, not a 3am turn.
2. **The Work window**: a Missions section beside the to-dos and waiting items.
3. **`mission_step` can take a verify request** and run it in-process (the two tools share the
   relay), so the evidence is the verdict, not Dan's quote of it.
4. **Stable step ids** so a reworded step keeps its history.
5. **A weekly “what moved?”** line in the scorecard, using the step timeline.

## 9. After the review (Claude, 11 Dec 2026)

Must-fix, fixed on top of Dan's two patches:

1. **The prompt section was never wired.** `MISSION_RULES` and `missionPrompt` were imported but no
   `deployment:missions` section was added, so Dan never saw the rules or his open missions at
   the start of a conversation. Now added (order +9, the user's local date for the markers).
2. **"Evidence" was only Dan's word.** Any 3+ character text closed a step, including
   `NOT VERIFIED: 0/1 checks passed`. Now `checkEvidence` checks the record: a failed verdict
   never closes a step; evidence that names verify needs a passing verdict in the verify log from
   the last two hours (the logged claim and time are kept with the step); anything else counts
   as the user's say-so only in a reply the user started, and their own words are kept with the
   step (`[the user said: "…"]`). In a helper or card turn, or with no user words, the step stays open.

Should-fix, also done: words that match more than one open step are refused (give the number),
not silently the first; a plan rewrite that leaves only done steps closes the mission as done.
Tests: 15 unit (3 new), and an e2e check (plan, user's word, failed verdict refused, logged
verdict closes, status shows both records, 0600).

Also: a store file that exists but cannot be read (corrupt, too big, a read error) is moved aside
as `missions.damaged-<time>-<id>.json` before the empty store is used, and a file whose entries
partly fail to load is copied aside first, so the next save cannot write over missions.

Not changed: `paused` exists in the type but no tool sets it (v2 can add pause/resume); the
store is read and written with no `await` between, so parallel tool calls cannot lose an update.

### Manj's review (11 Dec 2026): evidence tied to the step

1. **The user's words must confirm this step.** A sentence in the user's own words in this reply
   with a yes-word, no negation, and the step's number ("step 2", "#2") or one of its key words
   (4+ letters, matched by the first four: write/written). Only that sentence is kept
   (`the user said: "…"`). "What is the weather?" never closes a step.
2. **A verdict must be this step's.** Evidence shaped like a verdict line must quote its claim
   (`VERIFIED: n/n checks passed for "…"`); the claim must match a passing verdict in the log from
   the last day whose every check passed (`readVerdicts` now returns passed/total), and the claim
   must share a key word with the step. No claim, no match, or another task's claim: refused;
   nothing falls back to the newest verdict.
3. **Routing by shape, not by the word "verify".** Only a line that starts with VERIFIED/NOT VERIFIED
   or carries "n/m checks passed" takes the verdict path; "I verified it myself" is the user path.
   Any count that is not all-passed never closes. The window is one day (the log read), not 2 h.
4. **mission_close** needs the user's own word in this reply (done: a confirming sentence naming
   the mission or its id; abandoned: drop/abandon/cancel/stop/forget + the mission), unless every
   step already has its evidence. Their sentence is kept in the note.
5. **Store**: a root that is not an object with a missions array is damage (moved aside); if the
   damaged file cannot be moved aside, loading fails (the prompt says so) instead of offering an
   empty store; dropped entries: the file is renamed aside and the readable missions written back.
6. Tests for every probe case (unrelated words, unrelated verdict, "I verified it myself" with and
   without a verdict, 2/4, non-array store, unmovable store); the e2e verifies the step's own claim
   and shows the other task's verdict refused.

## In the morning brief

The spoken morning review (and the written brief) says which missions need the user's eye,
right after the weather and before the news: active missions that are overdue, due today or
due in the next two days, most urgent first, at most three (the rest are counted: "and 2
more; ask me for your missions"). Each line gives the title, when it is due, the steps done
and the next step, e.g. "Write the clinic page is due today, with 1 of 3 steps done. Next:
draft the opening." Paused, finished and undated missions are left out, and when none is due
nothing is said, so the brief stays the news. The part has no tile and no pause. It is code
(`missionDueLines` in missions.ts, `withMissions` in review.ts), no model call, and it is off
with the rest of missions (`JARVIS_MISSIONS=0` or `JARVIS_QUALITY_LOOP=0`).
