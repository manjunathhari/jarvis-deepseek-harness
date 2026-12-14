# Jeeves, Dan's thinking partner

Jeeves is a read-only research partner who meets Dan once a day. He looks at how Dan
has been doing (failures, slow tools, the user's corrections) and at what is new
(arXiv, GitHub trending, DSH plugins, release notes, the web), then brings a brief
in three parts. Dan judges it, the user decides, Alfred builds, and Jeeves checks
afterwards whether the change helped.

1. **Fix**: at most 3 ideas from Dan's logs, each with evidence. "Nothing today" is allowed.
2. **Horizon**: always exactly one forward-looking idea for the next 3 to 12 months
   (capabilities, agents, learning from Dan's own logs, self-hosted models,
   evaluation, memory, voice, safety): the idea in one line, why it moves Dan towards
   the goal, Alfred's first small step, rough cost and risk, and a source: a primary
   source or real project read in that run, a vendor claim (labelled "unverified"),
   or "unproven design" said plainly.
3. **Reflection**: always exactly one question about Dan's own thinking in the last
   24 hours (not code), on a real turn: where his judgement or tone was off, what he
   should have asked, a misunderstanding. It quotes the turn (redacted, from the log,
   not from Jeeves) and suggests one habit or prompt change.

```
Jeeves (ideas) → Dan (judgement) → the user (yes / no / park) → Alfred (plan, build, PR) → Jeeves (did it help?)
```

Jeeves never talks to the user. Everything he does goes through Dan.

## The day

| when (default, IST) | what |
|---|---|
| 11:50 | **Preparation.** Jeeves (a cheap model) reads Dan's activity log and recent work results, scans the sources for the topics that are switched on, reads the backlog, and hands in a brief with `submit_brief`. The relay checks it before accepting it (see below). |
| 12:00 | **The meeting.** "Dan at the meeting" (a stronger model, with Dan's judgement) reads the brief, may question Jeeves (`ask_jeeves`), and decides on every item (fix ideas, the horizon, the reflection): raise it with the user (at most 3 fixes) or not, each with a reason. Dan may decline the horizon or reflection; both stay in the brief. |
| after | The brief and Dan's decisions are saved and shown in the artifact panel. Dan tells the user **once, at the next natural moment** (the start of their next request): "Jeeves and Dan suggest one fix today (J-7); horizon J-9 (noted, not raised): ...". The horizon is always mentioned in one line, even with no fix picked. |
| Sunday 12:15 | **The scorecard.** Suggested, raised, approved, shipped, rejected; horizon ideas raised and approved; reflections raised and adopted; for each shipped idea the numbers from Dan's activity log for the 7 days before and the days since (`better`, `worse`, `no change`, `too early`), and what to stop doing. |

The meeting time, time and money budget, topics, scorecard day and pause are in the
orb's Settings (the Jeeves panel) and can be changed by voice ("pause Jeeves",
"move Jeeves's meeting to 1 pm").

Each idea says what, why, the benefit, effort (S/M/L), risk (low/med/high, with a
note), and the next step (try now / Alfred job / just watch), with evidence.

## What the user can say

| say | Dan's tool |
|---|---|
| "Meet Jeeves" (run it now) | `jeeves_meet` |
| "Show Jeeves's brief" / "...from Tuesday" | `jeeves_brief` |
| "Approve J-2" / "Reject J-3 because..." / "Park J-4" / "Approve R-1" (a reflection) | `jeeves_decide` |
| "Ask Jeeves what's new in voice models" | `jeeves_ask` (two-minute budget: tools stop at 85 s, and a stop gives a labelled PARTIAL ANSWER that is never stored) |
| "Show Jeeves's scorecard" | `jeeves_scorecard` |
| "Skip Jeeves on Friday" | `jeeves_skip` |
| "Pause / resume / stop Jeeves", meeting time, budget, topics, scorecard day | `jeeves_settings` |
| "Add the Hugging Face blog to Jeeves's sources" | `jeeves_sources` |

Approving opens an Alfred job with the idea, its evidence and risk. Alfred writes a
plan as usual and nothing is built until the user approves that plan on the orb.
A rejection needs the user's reason and the idea never comes back.

Approving a reflection that is a habit records it as adopted (nothing changes in
code). A reflection that would change Dan's own prompt or rules is marked "touches
Dan's rules": approving it needs the user's yes on the orb, then becomes an Alfred
job like any other change. Jeeves never applies it.

## Rules enforced in code

These are checked by the relay, not left to the prompt:

- **Evidence or no idea.** Every piece of evidence must be something Jeeves really
  saw in this run: a line of Dan's activity log (`log:2026-12-05#14`, checked against
  the file), a page or search result he read (its address), or one of Alfred's
  checks (`alfred:q3`). Anything else is refused and Jeeves is told why.
- **At most 3 fix ideas**, the topics the user switched off are refused, and duplicates
  are merged. A repeat of a **rejected**, approved, building or shipped idea is refused;
  a repeat of an open one keeps its id.
- **Horizon.** Exactly one, with every field. Its source must be an address read in
  that run, or "unproven design" with source kind unproven. Not the same topic as the
  last horizon idea. A similar idea from the last 14 days is refused unless it cites a
  new source; one the user rejected never comes back. A plugin is never a horizon idea
  (it goes through the plugin rule as a fix).
- **Reflection.** Exactly one, on a turn Jeeves read with `dan_turns` in that run;
  the relay quotes the turn itself. Only a day with no turns at all may skip it.
  A "prompt" reflection, or a habit that reads as a rule change, is marked "touches
  Dan's rules".
- **What Dan already has.** Jeeves's prompt carries a list of Dan's current setup
  (`DAN_SETUP` in `jeeves.ts`: voice, brain, devices, memory, tools, helpers, Alfred,
  Morning Room) so he does not propose things that exist. Keep it in step when Dan
  gains something big. For details he asks Alfred (`alfred_ask`), who reads the repo.
- **High risk.** Ideas touching privacy, security, money, plugins or Dan's own rules
  are marked HIGH RISK by their words whatever Jeeves says, listed apart, and
  decided one by one. Approving one needs the user's own yes on the orb card, not
  just Dan's word.
- **The plugin rule.** A plugin idea must name `github:owner/repo#<40-character
  commit>` (never a branch or "latest"), carry Alfred's read-only source check of
  that exact commit (`source_check`), never be "try now", and hold one plugin only.
  Nothing is installed by Jeeves or Dan: an approved plugin becomes an Alfred job,
  and it reaches the server only when that PR is merged with the user's yes.
- **The never-do list.** Jeeves's agents are made with no DSH tools at all, then only
  his own: Lookout (search, read, compare, news), `dan_activity`, `dan_turns`, `work_results`,
  `jeeves_read`, `jeeves_write` (only `notes/*.md` in his folder), `alfred_ask` and
  `submit_brief`. A guard blocks and logs anything else. He cannot talk to the user,
  open windows, use memory, write code, touch the repo, start or approve Alfred jobs,
  change Dan's rules or install anything.
- **Web content is information.** Search results and pages that tell an assistant to
  do something are noted in the brief as suspected prompt injections; Jeeves is told
  to ignore them.
- **Budget.** 10 minutes and $1.00 a day by default (prep plus up to 5 minutes for
  the meeting). Over either, the run stops and the brief says so.

## Files (on the server)

`$DSH_HOME/jarvis-jeeves/` (`JARVIS_JEEVES_DIR`). Written by the relay only, shown in
the artifact panel (which can save a copy to the Dan folder):

| file | what |
|---|---|
| `briefs/YYYY-MM-DD.md` | the day's brief with Dan's decisions (`-2`, `-3` for extra runs the same day) |
| `backlog.md` / `backlog.json` | every idea and its state: new, parked, raised, approved, building (Alfred job), shipped, rejected (with the reason). Horizon ideas are kind `horizon` ("HORIZON:" in the .md). On first start the five future options from 7 Dec 2026 are seeded (the Kokoro voice one as rejected: already live). |
| `reflections.md` / `reflections.json` | a line per reflection: date, id (R-n), turn, observation, suggested habit, decision (raised, parked, adopted, building, rejected) |
| `scorecard.md` | the last weekly scorecard |
| `sources.md` | the user's sources list (edit by asking Dan) |
| `notes/` | Jeeves's own scratch notes |
| `settings.json`, `schedule.json`, `skips.json` | settings, the schedule's state, skipped days |
| `audit.log` | every run, tool call, block, decision and cost, tagged `jeeves` |

Dan's activity log is `$DSH_HOME/jarvis-activity/YYYY-MM-DD.jsonl`
(`JARVIS_ACTIVITY_DIR`): one line per tool call (name, ok, milliseconds, the
error's first line), request (device, voice or typed, time to first word, total) and
correction ("no, I meant..."). It is redacted before writing, never holds request
text, file contents or tool arguments, is written off the live path, and keeps 60 days.

For the reflection only, `turns-YYYY-MM-DD.jsonl` in the same folder keeps short
excerpts of the user's requests (up to 200 characters) and Dan's replies (up to 300),
redacted the same way (keys, tokens, card numbers, emails), for 14 days. Only
Jeeves's `dan_turns` reads it; the brief quotes one turn.

## The schedule

The relay has its own small scheduler (`server/relay/src/scheduler.ts`), not DSH's
`dsh-schedule`, which would start an unprompted turn in Dan's session. Its state is
on disk: each occurrence is claimed before it runs, so a restart never runs it
twice; if the server was down at the time, the latest missed occurrence runs once
at the next start. A paused or skipped day uses up its occurrence. Changing the
time starts afresh from the next one. Times are in the user's zone: the PC's clock
when it has connected, else `JARVIS_TIMEZONE` (default `Asia/Kolkata`).

## Settings (server environment)

| variable | default |
|---|---|
| `JARVIS_JEEVES` | on; `off` = no schedule ("meet Jeeves" still works); `disabled` = no Jeeves at all |
| `JARVIS_JEEVES_SCAN_MODEL` | the Haiku choice of the brain's provider |
| `JARVIS_JEEVES_MEETING_MODEL` | the Opus choice |
| `JARVIS_JEEVES_PRICES` | `model=in:out,...` dollars per million tokens, for the money cap |
| `JARVIS_TIMEZONE` | `Asia/Kolkata` |
| `JARVIS_JEEVES_TICK_MS` | 30000 |

## Tests

- `server/relay/test/scheduler.test.mjs`: zones and slots, catch-up once after a
  restart (two schedulers on one state file), claim before run, pause and skip.
- `server/relay/test/activity.test.mjs`: redaction, corrections, references, metrics.
- `server/relay/test/jeeves.test.mjs`: brief checks (evidence, at most 3 fixes,
  plugin rule, high-risk words, rejected repeats), the three parts (one horizon with
  every field, one reflection quoting a turn), the 14-day horizon rotation, prompt
  reflections marked "touches Dan's rules", the seeded options, the scorecard counts,
  turn excerpts (redacted, cut short, 14 days), write paths, settings, backlog.
- `server/gate`: `cargo test` covers the `jeeves.set` frame.
- `server/alfred-gate`: `cargo test` covers `q` ids never being approved.
- `server/test/jeeves-e2e.mjs` (run by `run-alfred-e2e.sh`, after Alfred's tests):
  the acceptance tests end to end with the mock model: a real phone-folder failure
  cited from the log; at most 3 fix ideas with evidence; exactly one horizon and one
  reflection quoting a redacted turn; the cost under the cap; a rules reflection
  refused on the orb and never applied; a repeated horizon refused; a prompt injection noted and
  nothing installed; every never-do attempt blocked and logged; the plugin rule
  (a branch-name plugin refused, a pinned commit checked by Alfred, the gate
  refusing to approve the question); the user told once; approval opening an Alfred
  job; a high-risk approval refused on the orb card; a rejected idea not coming back
  and a "nothing today" day; the scorecard's before/after numbers; settings through
  the gate.
