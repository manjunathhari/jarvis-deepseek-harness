# Sightglass · the board

A read-only window into Dan's own harness. Dan can ask the DeepSeek Harness platform a **fixed set
of factual questions** (which plugins loaded, which tools are registered, what a few allowed settings
say, the newest errors, whether a capability exists) at will, and the platform answers from its own
state. No model writes an answer. While the user has the page open they see every question and answer
as it happens; with it closed, Dan's asks are answered read-only and logged apart. Nothing on the
board changes the system.

The everyday word is "the board": "open the board", "ask the board". The code name is `sightglass`
(a sightglass is the small window on the side of a machine: you can look, you cannot reach in).

It fixes one thing: Dan guessing about the machine he runs on instead of checking. That is the
whole claim.

Spec: the "Sightglass · the board" pack written with the DSH admin chat on 9 Dec 2026 (SPEC,
ARCHITECTURE, API, UI, PLAN, DEMO, NAMES). Where this file and the pack differ, this file is what
was built.

## Where it is

`https://<admin host>/jarvis-sightglass/` on the tailnet: the admin screen's web server serves it,
exactly like the Errors panel. Open it in the admin screen's right-side Browser panel or any browser
tab on the tailnet, on the PC or the phone (a browser tab is the phone's v1; there is no native card).

## Who can do what

| Who | Can | Cannot |
|---|---|---|
| The user | open the board (the page's **Open the board** button), watch, approve or reject proposals, close it | — |
| Dan | `sightglass_status`, `sightglass_ask` at will (board open or not; a closed board's answers are not shown on the page), `sightglass_propose` only after asking the user and only with a board open | open it, close it, apply anything, ask free text |
| The platform | answer from its own state, in fixed shapes | call a model, write anywhere but its own session log and summary |

There is **no tool that opens the board**. Only `POST /jarvis-sightglass/session` from the page (a
user action on a tailnet device) creates a session.

## Dan's access (policy, 11 Dec 2026)

Dan may call `sightglass_ask` at will, whether or not the board is open. For status questions
("what's going on?", "anything wrong?") he starts with `now`; for a narrow question he goes straight
to the kind that answers it (Manj's choice, 10 Dec: `now` runs every health check, so it is not a
preamble to every ask). He asks whichever kinds answer the question — `capability`, `tools`,
`plugins`, `errors`, `config`, `model`, `logs`, `health`, `ui`, `resources`, `code`, `changes`,
`secrets`, `sessions`, `trace` — several in one turn. A question about health, plugins or errors is
reason enough for him to ask on his own, without being told. He quotes each answer as given.

The permission is read-only. Dan never proposes a change to the board, and never acts on a proposal,
without asking the user in conversation first; a proposal needs an open board and remains a record
for the user's decision. Findings may be used in Dan's answers and shared with Alfred's jobs and
Jeeves's brief.

With the board closed the answer is read-only and does not appear on the user's page: it is written
to `$DSH_HOME/sightglass/sessions/headless/<YYYY-MM-DD>.jsonl`, one file a day (mode 0600), kept like
the session logs (30 days). Dan says the board was not open if it matters, and gives the address if
the user wants to watch.

- **The audit.** Each ask and its answer are one write of two lines (`ask`, `answer`), each with
  `boot` (an id for this relay start: `seq` starts at 0 again after a restart), `seq`, and where it
  came from: `chat` (Dan's conversation id), `turn` (its turn number) and `turnSeq` (the seq of that
  turn's `turn/start` in the conversation log, absent between turns). A field that is not known is
  left out. A day's file stops at 4 MB: one `full` line, one `sightglass.headless.full` warning, and
  later asks that day are answered but not logged. A write that fails is said as
  `sightglass.audit.failed` (at most every 10 min); the answer still goes to Dan. A write cut short
  uses up its numbers (never reused), and the next write first ends the torn line. The question is
  scrubbed and secret-checked like the answer (it can hold Dan's grep text or capability name), in
  both logs and on the page.
- **Limits with no board open.** `now`, `health` and `resources` read a lot of live state, so one
  clean answer serves for 15 s (a "Not known", refused or failed one is asked fresh; the audit marks
  a reuse `cached` and Dan's result says "cached N s ago"); at most 30 questions a minute, refused
  ones included;
  `sessions` (earlier boards' transcripts) and `now` (the user's pending work: Alfred's questions,
  approval cards) are asked only with a board open (Manj, 12 Dec), so neither is read unseen; for a
  status question with no board Dan asks `health` and `errors` instead. An open board is never cached or rate-limited.
- **What the user does not see.** Headless asks are not on the page and not in the `sessions` kind
  (which reads board sessions only). The record is the day file above and the error book's
  `headless:` findings. Residual risk, accepted: a read-only answer Dan gets with nobody watching can
  still end up in his reply, or in Alfred's or Jeeves's work; the kinds never return a secret value.
- **No admin web server.** `sightglass_status` says the page is not served (status `no-page`) and
  that asking still works; only `SIGHTGLASS=0` or a board that failed to start is "unavailable".
- **Closed mid-ask.** If the board closes while an answer is read, the answer is dropped and Dan is
  told why (`Closed while answering: board … closed (reason) …`) and that he can simply ask again
  (on the new board if the user opened one, otherwise with none open).

## Presence: it closes when you go

- **Heartbeat** (is the page still there?): the page posts every 15 s while it is visible. No
  heartbeat for **90 s** (`SIGHTGLASS_GONE_SECONDS`) and the board closes itself (`no-heartbeat`).
  A hidden tab or a locked phone stops the heartbeat.
- **Idle** (is anyone using it?): no click or key for **15 min** (`SIGHTGLASS_IDLE_SECONDS`) and it
  closes (`idle`), even with heartbeats. The header warns at 3 min and 1 min left. A question
  from Dan (`sightglass_ask`) may postpone the idle close, by at most one idle period past the
  user's last click or key (so at most 30 min after it), so the board does not close in the middle
  of a conversation about it. It never keeps a board open without its page (the heartbeat still
  decides). The header shows both clocks: "your last interaction ... · Dan asked N s ago · closes in ...".
- **Dan says why it closed.** With no board open a question is answered headless (see Dan's
  access); a proposal gets the reason and when ("the board closed 4 min ago because its page
  stopped checking in for 90 s ..."). A question whose board closed while it was being answered
  gets "Closed while answering: board … closed before the answer was ready, because … The answer
  was dropped; ask again …" (on the new board if the user has opened one, otherwise with none
  open), and Dan tells the user the reason once. It never tells Dan not to ask again.
  `sightglass_status` gives the same reason.
- **Close is final.** A closed board is never reopened; **Open a new board** starts a new session.
- **One at a time.** A second device gets "A board is already open since …. Close it there first."
  It sees the holder, not the transcript, and cannot heartbeat or close it.
- **A relay restart ends it** (`relay-restart`); afterwards there is no session until the user opens one.
- Leaving or reloading the page does not close it: a reload re-attaches (the browser keeps its page cookie), and a page that is really gone is closed by the heartbeat clock as "stepped away".

## The questions

`sightglass_ask(kind, why?, …)`. No free text, no paths, no commands. The page shows the platform's
own wording of the question, plus Dan's one-line "why" labelled as his.

| kind | Parameters | Answers from |
|---|---|---|
| `capability` | `name` (1–60 letters, digits, spaces, `._-`) | the capability manifest (`server/relay/src/sightglass-capabilities.ts`): present (with evidence), absent (declared, with the reason), or not known |
| `tools` | `group` (optional, a manifest group) | the manifest's expected tools against the tool registry: registered and missing. It never claims a complete list |
| `plugins` | none | the profile's `package.json` (`DSH_PROFILE_DIR`, else `$DSH_HOME/profiles/$DSH_PROFILE`), each module's installed version, and load failures from the server log, **only from this start** (lines after the entrypoint's last `relay: shipped …` banner). "loaded" only with evidence (the relay itself; a tool the bundle registers); "failed" only when the newest line about it from this start says so; a failure from an earlier start is "unknown"; the entrypoint's `bundles: not loading X (added at runtime …)` makes X "not loaded", never "failed" |
| `errors` | `hours` 1–24 (24), `limit` 1–20 (10) | the error book's newest entries and the busiest class today |
| `config` | `keys` (≤ 12, from the allowlist; default all) | the allowlist below. Anything else is refused and never read |
| `model` | none | Dan's model, the newest failure in 24 h among `alfred.model.call.failed`, `alfred.job.failed` and `turn.failed` (a failed reply carries no provider detail yet, and says so), and 24 h counts (Dan's replies ok/failed from the activity log; Alfred's counts read at most 200 each and say "at least 200" at the cap) |
| `logs` | `pattern` (required: `startup`, `plugin`, `tool`, `model`), `since` 1–60 min (10) | `SIGHTGLASS_SERVER_LOG` only, the last 512 KB, at most 40 lines, each shown as quoted data behind a `│` gutter. Lines with a leading ISO time get the window; lines without one are counted and shown apart as "with no timestamp (possibly older)" |
| `health` | `scope` (health_check's scopes, default all) | the same checks `health_check` runs: the summary line and only what is not ok |
| `ui` | none | the surfaces each part registers ([below](#ui-the-surfaces)): the relay's web routes, the admin screen's client plugins (DSH's client module table) and settings pages, the window kinds the harness sends, each app's build and the windows (PC) or cards and notifications (phone) it shows, windows an app refused, and anything registered but never reachable |
| `now` | none | Also a **Now screen** at the top of the page (the user's own page reads it: `POST /session/<id>/now`, at most one fresh read per 15 s, refreshed every 30 s while visible; nothing appears in the transcript). **Ask this one for "what's going on?" or "anything wrong?"** Three sections, each with a count and "nothing" when empty: WHAT IS HAPPENING (open Alfred jobs and their current step, running helpers, jobs that ended in the last hour), WHAT IS WAITING FOR YOU (pending and parked approval cards, Alfred plans and receipts awaiting a yes (each pull request checked on GitHub through the gate's `/board/prs`, so one merged or closed on GitHub directly is noted, not listed as waiting), Alfred's open questions, this board's pending proposals), WHAT IS BROKEN (failing health checks, the newest fatal error in 7 days, Dan's first word over its 2 s budget this hour, checks that hit their own time limit). No request or message text, only ids, states and steps |
| `resources` | none | the box's cores and memory; each service's declared limits from the deployment file shipped in the image (`/opt/jarvis/compose.yaml`, with the image's commit); use from the relay's own cgroup and Alfred's worker (`GET /resources`). The relay has no Docker socket by design, so every other service's use is "not known". The last finished run of each GitHub workflow on main (through the gate, `/board/ci`) and Alfred's newest 4 test runs with their durations |
| `code` | `op` (`files`, `grep`, `read`), `path`, `text` (2–100), `from`/`to` | the repository's main branch in the gate's mirror, by `git ls-tree`, `git grep -F -i` and `git cat-file` only (gate `/board/code`, the mirror refreshed at most every 10 min). At most 80 files, 40 hits, 50 lines per read; no binary or files over 400 KB. Any other op is refused in one line: "the board only reads code …; it never writes or runs anything". Answers pass the redactor |
| `changes` | `hours` 1–168 (24) | the change journal (`$DSH_HOME/jarvis-changes.jsonl`, 30 days, 2000 lines): config (`JARVIS_*`, `SIGHTGLASS_*`, `DSH_*`, `ALFRED_*` and any key or token, which is kept only as an 8-hex fingerprint and shown as "changed (value not kept: a secret)"), Dan's model, plugins and their versions, the images (DSH, image commit, relay), and profile files rewritten. Looked at each start and every 5 min; a change found at a start says so, with "changed after" the last look |
| `secrets` | none | presence only, never a value: each key's set/not set, provider, where it lives (relay or Alfred's gate) and expiry: the GitHub token's from GitHub's own expiry header (or "refused (401)"), the YouTube cookies' from the cookie file, "does not expire" or "expiry not known (the provider does not say)" otherwise |
| `sessions` | `session` (an id), or `limit` 1–10 (5) and `text` 2–60 | the board's own session logs: the last sessions with their questions, answers' first lines and proposals; one session in full; or the sessions that mention a word |
| `trace` | `item` (a check id, window kind or `room.*`) | the chain behind it from records only: the window journal (opened, refused, closed from the app, closed by Dan, lost with the link; newest 60, in `jarvis-surfaces.json`), each app's hello, the health checks and the error book's text. A cause when the records give one, "Fine" for a working item, otherwise "Not known" |

Every answer has a status: `ok`, `unknown` ("Not known: …", the system being honest, never a
guess), `refused` (one line saying what is allowed), or `closed` (the board closed while the answer
was read, or a proposal with no board open; with the reason or the address).

The seven kinds after `ui` were added 10 Dec (Manj's "now view and six more kinds"). They are
read-only like the rest; a test (`server/relay/test/sightglass-more.test.mjs`, A8) asks each one and
checks that no file but the board's session log changed and that Alfred only got GETs. The gate's
`/board/code`, `/board/ci`, `/board/secrets`, `/board/prs` and `/board/audit` (Dan's `alfred_audit`) and the worker's `/resources` are relay-only reads.

### ui: the surfaces

Added 10 Dec (Manj's ask: a window kind was refused as "unknown window kind work" by an app that
was simply older, and the board could not say why). Everything comes from a registration or from
what an app says about itself, never from a guess:

- **Web routes**: the relay notes each route as it registers it with the admin web server
  (`server/relay/src/surfaces.ts`): path, exact or prefix, what it is and who opens it, served,
  refused, or unregistered since (its plugin stopped). The web server keeps no list it shares, so
  other plugins' routes are "not known".
- **Admin screen client plugins**: DSH's `clientModules` table (the one the admin screen boots
  from): `graph()` for the entries and `clientPath(id)` for where each bundle lives. A bundle under
  the profile's `node_modules` is "pinned in the image" (in the profile's bundles) or "installed in
  the profile, not in its bundles"; any other path is "from the DSH install"; no path is "not known".
  The version is the `package.json` that owns the bundle. At most 300 rows are read, and the total
  is always given. **Settings pages** are the client plugins that inject the settings base
  (`@deepseek-ai/dsh-client-ui-settings`), never the base itself. Without the table: "not known".
- **Apps**: on every link the app sends `client.hello` (gate- and relay-checked), at most once per
  link (a repeat is ignored and writes nothing): its platform, the build number and commit CI
  stamped in (`DAN_BUILD` = the workflow run number, so build 281 is `dan-windows-281`; `local` for
  a hand build), the window kinds it shows (the phone shows them as cards and never gets `work`)
  and, on the phone, the notification kinds it handles on its own (it shows any kind). A new link
  forgets the last hello, so a stale build is never shown: until the app says hello again it is
  "build not known (it did not report itself on this link: an older build, or its hello was not
  sent or refused)". While the board is on (never with `SIGHTGLASS=0`), the last word from each
  device (at most 12, checked on load) is kept in `$DSH_HOME/jarvis-surfaces.json`.
- **Refusals**: the newest 10 `window.ack` failures, in the app's own words, redacted before they
  are kept, with device and time.
- **Never reachable** (each also a `sightglass.finding` line): a route registered but not served;
  a window kind the harness sends that an app's build does not list (`work` on the phone is by
  design). Apps not seen for 7 days are listed but not checked. An app that shows a kind this relay
  does not send is a **note**, not a fault (a newer app on an older relay).

### The config allowlist (day one, 9 Dec)

`dsh.version`, `dsh.profile`, `model.provider`, `model.id`, `model.voice_id`, `JARVIS_MEMORY`
(on when MemPalace's address and token are both set; the values are never read out),
`JARVIS_ERRORS`, `JARVIS_VIDEO`, `JARVIS_EVIDENCE` (on when not `0` and its token is set),
`JARVIS_DREAM` (this relay build has no Dream switch, so it answers "not known" and says so), and the
board's own `SIGHTGLASS`, `SIGHTGLASS_IDLE_SECONDS`, `SIGHTGLASS_GONE_SECONDS`. Never keys,
tokens, passwords, cookies, device ids or paths. Extend it by review.

### What the board refuses

Free text, globs, commands, and paths outside `code`; a `code` op other than files, grep or read; `logs` without a pattern from the list; whole-log dumps; config
keys off the allowlist ("all config" is the allowlist); a text search in `errors`; with the board closed, a proposal,
`sessions`, and more than 30 questions a minute.

### No secrets

1. Config is allowlist-first: unlisted values are never fetched.
2. Every answer (refusals too, which never echo the caller's input), Dan's "why", rejection reasons and each proposal pass the error book's redactor (keys, tokens, JWTs,
   emails, card and phone numbers).
3. Then a final check: if any configured secret value (a setting whose name says KEY, TOKEN,
   SECRET, PASSWORD, COOKIE, CREDENTIAL or AUTH) still appears, the whole answer is replaced with
   "Not known: answer withheld (secret match)"; a "why" or rejection reason becomes "[withheld: secret match]"; a proposal is refused.

## Proposals

`sightglass_propose(title, diff, risk, rationale)` puts a change on the board's side pane. The user
can **Approve** (records it; changes nothing), **Reject…** (needs a reason), **Copy diff**, or
**Copy for Alfred** (a request to hand to Alfred through Dan; Alfred's normal plan approval still
applies). The board has no code path that applies anything. Rung 2, applying one approved
reversible change, is a separate spec and not built.

## Records

- **Session log** `$DSH_HOME/sightglass/sessions/<id>.jsonl`: one line per event (`open`, `ask`,
  `answer`, `propose`, `decide`, `heartbeat-gap`, `close`) with the session id, written as it
  happens. Answers are stored as shown (redacted).
- **Summary** `$DSH_HOME/sightglass/sessions/<id>.md`, written at close: what was asked and found,
  the proposals and their status, next steps. The page shows the path and can copy it. A copy in
  the PC's Dan folder only when the user asks: Dan writes it with his normal `fs_write` (orb
  approval), e.g. `research/triage/<YYYY-MM-DD-HHMM>.md`. `sightglass_status` hands Dan the last
  summary for that.
- **Error book**: exactly one `sightglass.session` line per session (info, at close: id, counts,
  reason), plus `sightglass.ask.failed` (an answer's source failed) and `sightglass.finding` (e.g.
  a plugin failed to load), each one line with the session id. Never the transcript.
- Session files older than 30 days are deleted when the relay starts.

## Settings

| Var | Default | Meaning |
|---|---|---|
| `SIGHTGLASS` | `1` | `0` turns the board off: the page says so, and `sightglass_status` gives the reason |
| `SIGHTGLASS_IDLE_SECONDS` | `900` | close after no interaction (60–7200) |
| `SIGHTGLASS_GONE_SECONDS` | `90` | close after no heartbeat (20–900) |
| `SIGHTGLASS_TOKEN` | unset | optional shared token, `?t=` on every page address; unset = the tailnet is the wall, as for the admin screen |
| `SIGHTGLASS_SERVER_LOG` | `$DSH_HOME/logs/dsh.log` (set by the entrypoint) | a log file for `logs` (and plugin load errors). The entrypoint tees the container's output into it (docker logs keep everything too) and rotates it at 8 MB per start. A directory or missing file is rejected at start, never searched |
| `SIGHTGLASS_MAX_LINES` | `40` | cap on `logs` lines (1–40) |
| `SIGHTGLASS_RETENTION_DAYS` | `30` | session file retention |
| `SIGHTGLASS_LOG_DIR` | `$DSH_HOME/sightglass` | session logs and summaries |
| `SIGHTGLASS_MAX_DIFF_CHARS` | `20000` | proposal diff cap |

Odd values are clamped and logged once at start; they never stop the relay.

## Security notes

- The page and its JSON are served on the admin web server like the Errors panel: tailnet only.
  Changes are POSTs of JSON (a cross-site form cannot send one), from the same origin (a foreign
  `Origin` is refused), carrying the page's own `SameSite=Strict` cookie. Heartbeat, close and
  decide need the cookie of the page that opened the board.
- The page renders every platform line with `textContent`; nothing from the server is ever HTML.
- The board's modules import no writer, no process runner, no network client and no model client
  (the tests check the imports). The only writes are its own session log, summary and one
  error-book line.

## Decisions (9 Dec 2026, Manj)

- Name: Sightglass; "the board" in conversation.
- Timeouts: 90 s grace, 15 min idle.
- Phone: a browser tab in v1, no native card.
- Day-one allowlist: as above.
- Acceptance: T1–T15 as in the spec, plus T16 (a failed Alfred job shows up under `model`).

## Differences from the spec pack

- The page's cookie is kept across reloads of the same browser (the pack set a fresh one per
  load). A second Open from the browser that holds the open board attaches to it (200) instead of
  conflicting. There is no close on `pagehide` (DeepSeek review): it made every reload end the
  board, and a phone switching apps was recorded as "closed by you".
- With the board off, `GET state.json` answers 200 `{on:false, reason}` so the page can say so;
  POSTs stay 503. The cookie gets `Secure` when the request came over https (tailscale serve).
- The capability manifest is a TS module (`sightglass-capabilities.ts`), so it ships in the bundle.
- POST routes are served by one `prefix` route handler, because the web server's resource routes
  answer GET and HEAD only.
- "Hand to Alfred" is "Copy for Alfred" in v1: the board never creates a job.

## Refusals that help (Jeeves J-34, reduced; Manj's yes 14 Dec 2026)

sightglass_ask failed 18 of 72 calls in the week to 14 Dec; on 13 Dec three of them were refusals of an
intent the board could have served: `code` with path `"."` twice in one minute (then `"src"` worked), and
`config` with a key off the allowlist (the refusal listed every key and did not say which was wrong).

- **Code paths:** `"."` (and `"./"`) is the repository's top, the same as no path; `"./x"` is `x`; a path that
  differs from a plain relative one only by leading slashes (`"/server/relay/src"`) is read as relative,
  unless it starts at a system folder (`/etc`, `/data`, `/home`, ...). Every result still has to pass
  `CODE_PATH` (no `..`, plain characters), so nothing outside the repository becomes reachable. The refusal
  now gives an example of the wanted form.
- **Nearest allowed:** a wrong kind, tools group, health scope, logs pattern or config key gets the nearest
  allowlisted names (edit distance). A wrong config key is named by its place ("the 2nd key"). The caller's
  input is still never echoed (T8): only allowlisted names, and only sightglass_ask's own parameter names,
  come back in a refusal.
- **Measure:** sightglass_ask failures in Dan's activity log (Ledger), the week before and the week after.
