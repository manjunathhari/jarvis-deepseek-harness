# Developer Alfred

Alfred is Dan's developer colleague. He is a DeepSeek Harness agent with a full
shell, working on the user's code (by default this repository). Dan and Alfred
discuss a job and agree on a plan. The user approves the plan on the orb. Alfred
builds it on a new branch, writes a receipt and opens a pull request. Merging
needs a second yes from the user.

Dan is the only one who talks to the user. Alfred only ever talks to Dan.

Alfred went live on 6 December 2026.

## Where things run, and why

DSH 0.2.2-rc.5 has no "Creative" mode. Its full-access setting
(`DSH_PERMISSION_MODE=danger-full-access`) turns the sandbox off and stops all
approval prompts. The shell then runs with the rights of whatever container DSH
is in, and it inherits that process's environment. Inside Dan's container, that
would expose the Anthropic key, the device tokens and the route to Dan's memory.
So Alfred gets his own sealed box, and that box is what "full access" means here:

| piece | where | holds |
|---|---|---|
| `alfred` (server/alfred) | its own container: DSH in full-access mode + the `jarvis-alfred-worker` plugin, with Node, Rust, Python and git | **no secrets at all**; one checkout per job under `/work/jobs/<job>/repo` |
| `alfred-gate` (server/alfred-gate, Rust) | its own small container | the GitHub token and Alfred's model key |
| Dan's relay (server/relay/src/alfred*.ts) | Dan's container | the job files, the approvals, the orb cards |

- **Network.** `alfred` and `alfred-gate` sit on a private `alfred` network. The
  relay reaches them there, because the Tailscale container joins it. Alfred's
  firewall is set as root at start, and then every capability is dropped. It lets
  him reach only the public internet (packages, documentation) and alfred-gate. It
  refuses private, Docker, tailnet and metadata addresses, so Dan's brain, memory,
  browser and the server's other sites are out of reach. Alfred has no Docker
  socket, no shared volumes, and caps of 2 CPUs (at low priority), 3 GB of RAM and
  1024 processes.
- **Model calls.** Alfred's DSH sends Anthropic-style requests to
  `http://alfred-gate:8795/llm` with a placeholder key. The gate swaps in the real
  key, reads the usage from every reply (streamed or not) and adds the cost to that
  job. Over the job's budget, it refuses the call. Since 9 Dec 2026 the gate forwards
  them to DeepSeek's Anthropic-style API (`https://api.deepseek.com/anthropic`,
  model `deepseek-v4-pro`, the server's `DEEPSEEK_API_KEY`); Claude is one setting
  away (`ALFRED_LLM_UPSTREAM=https://api.anthropic.com`, a `claude-*` `ALFRED_MODEL`).
- **When the model fails.** Before every job (and every read-only question) the
  relay asks the gate for one tiny model call (`POST /model/probe`, one token out).
  If it fails for a reason that will not pass by itself (bad key, no credit, no such
  model, no key), no job is opened and nothing is spent; a rate limit, an overload
  or a 5xx is left to the job's own retries. Dan gets one readable line,
  such as `Alfred's model call failed: DeepSeek 401 invalid API key (gate settings):
  Authentication Fails (model deepseek-v4-pro)`. A call that fails during a job ends
  the job with the same kind of line. Every failure is in the gate's audit log
  (`llm` or `model.probe`, `ok: false`, with provider, model, HTTP status, error
  code, the provider's message and its request id) and in Dan's error book as class
  `alfred.model.call.failed` (provider, status, code and model; never the user's
  words). `health_check` has a line `alfred.model` that makes the same probe.
- **Code.** Alfred never holds the GitHub token. He gets the base branch as a git
  bundle from the gate, and his checkout has no remote. After the build, the worker
  hands his branch back as a bundle. The gate checks that bundle, takes it into its
  own mirror and pushes it, but only under these conditions:
  - the branch is exactly the approved `alfred/<job>-<name>`;
  - the push is a fast-forward (never a force-push);
  - the plan text Alfred sends hashes to the plan the user approved;
  - the job is not cancelled.
- **Approvals, budgets, cancels and merges** reach the gate only from the relay,
  which proves itself with `ALFRED_SECRET`. Alfred's container never has that
  secret, so even an Alfred that ignored every rule could not approve his own plan,
  push anything else or merge.

### Where `alfred/jobs/<job-id>/` lives

The prompt put the job files in the Dan folder. The Dan folder is on the PC and the
phone, while Alfred is on the server and has no way to reach either. Even if he
could, a plan he can write to is a plan he could edit after approval. So the master
copy lives on the server, in the relay's data volume, and **only the relay writes
it**:

```
$DSH_HOME/jarvis-alfred/jobs/<job-id>/
  request.md            what the user asked, and Dan's context
  plan.v1.md, plan.v2.md ...   every version, kept
  plan.md               the latest version
  plan.approved.md      approver (device), time, version, SHA-256 of the plan text, branch
  receipt.md            Alfred's receipt (partial if he was stopped)
  audit.log             Dan's actions + Alfred's tool calls, tagged with the job id
  job.json              state
```

The user sees the plans and receipts in the **artifact panel**. Each job has one
plan artifact, and each plan version is a version of that artifact. The panel's
save button copies a plan or receipt into the Dan folder.

## A job

1. **Brief.** `alfred_start(request, context?, trusted?)` opens job `j<N>`. The
   relay sets the job's budget at the gate. The worker gets the code and Alfred
   reads it. His first answer (questions or an approach) reaches Dan as an
   `[alfred update]`. An exact copy of a request that is still open (same words, case,
   spaces and punctuation aside) opens nothing: Dan is told which job already has it.
2. **Discuss.** `alfred_say(jobId, message)` returns Alfred's reply (it waits up to
   90 s, after which the reply comes as an update). A job allows 6 rounds
   (`ALFRED_MAX_ROUNDS`). While they discuss, Alfred investigates as a developer would:
   any shell command (run the tests, try things), web search, helpers. Only the file
   tools that write (`write`, `edit`) wait for approval, and anything he changes with
   the shell meanwhile is stashed (`git stash`) when the build starts, so nothing
   unapproved is built on. He gets his project notes (`docs/alfred-notes.md`) and the
   closest matches from his work memory with the brief.
3. **Plan.** Alfred calls `write_plan`. The plan must have a `# Title` and these
   sections: Goal, Files to change, Approach, Risks, Tests, Rollback, Estimate (time
   and cost in dollars, which becomes the build's budget: see **Budget** below), and Branch (`alfred/<job>-<short-name>`). A plan missing any of them
   is refused, so he fixes it. Tests must name the commands that check the work, each
   in `backticks`: the suites that cover the change, or for a change no suite covers
   (docs, say) a check such as a `grep`. The worker counts those commands, along with
   the usual test runners, as Alfred's test runs, since they were approved with the plan. The relay saves `plan.vN.md` and `plan.md`, updates
   the job's artifact, and tells Dan to show it.

   What the discussion cost by the time the plan is written is measured, not guessed: the
   worker asks the gate for the job's totals (fresh tokens — input, output and cache
   writes, the token budget's own count — and dollars) and the minutes since the job
   opened, and records them as `planCost` on the job and `plan.cost` in the audit log.
   The relay puts them on the Jobs board beside the job (`plan: 183k tokens · $0.41 ·
   9 min`) and in the line that says the plan is ready. When the approved build starts,
   the worker records the same totals as `buildBase`, so the receipt's "Where the tokens
   went" line can separate the plan phase from the build. This is measurement only: it
   changes nothing about how Alfred works, and a gate that cannot answer leaves the
   numbers out rather than blocking the job.
4. **Review.** The user can approve the plan, ask for changes or reject it. For
   changes, `alfred_revise(jobId, comments)` makes Alfred write the next version.
   Older versions are kept.
5. **Approve.** `alfred_approve(jobId, version)` puts a card on the orb. The card
   says what Alfred will build, on which branch, the build's budget and the plan's
   SHA-256. On a yes,
   the relay:
   - hashes the plan file and writes `plan.approved.md`;
   - registers the approval with the gate;
   - sends it to the worker.

   The worker refuses to build unless the plan it holds hashes to the approved hash
   and the gate has the same approval on record. So a plan edited by anyone after
   Alfred wrote it is never built. Later, the gate refuses to push a plan that does
   not match, and the relay refuses to merge if `plan.vN.md` changed after approval.
6. **Build.** The worker sets aside anything changed while discussing, checks out
   `alfred/<job>-<name>` and waits for the warm setup (below). The build runs in a
   **fresh session** (`ALFRED_FRESH_BUILD`, on by default): the worker first asks the
   discussion's Alfred for a short handoff note (files, facts the plan does not say,
   quick checks, gotchas; at most 3 minutes, read-only), lets that session go, and starts
   the builder with the request, the handoff note, the project notes and the plan. The
   discussion can run to 150k+ tokens; every build step would re-send all of it (and a
   switch to the plan's model starts with no cache). It then sets a **DSH
   goal** for the build, and DSH's goal round driver keeps giving Alfred rounds until he
   marks it complete, up to `ALFRED_GOAL_ROUNDS` (30). How he builds, tests and reviews
   is his judgment, as it would be for a developer on their own machine (or a Claude
   Code session): his prompt describes what works well (tasks, helpers, tests after
   changes, a review of the whole diff), but nothing is forced on him. There is no cap on
   failed test runs and the receipt is not locked behind a test run. The worker still
   records every test run it sees (who ran it, pass or fail) and puts them beside his
   receipt, so a receipt can't claim tests that never ran. Completing the goal needs the
   receipt, and a change after the receipt discards it. If the plan must change beyond
   small fixes, he calls `request_amendment`. The build stops, the amendment becomes the
   next plan version, and the user must approve again (same card, same branch).
7. **Helpers.** Alfred's helpers run in his box, in his checkout, at most **5 at a
   time** (`maxActiveSubagents` in his profile, for the box's CPU and memory) and **one
   level deep** (a helper cannot start helpers). Each helper gets the same guard as
   Alfred (no secrets, no `git push`, writing only in the checkout, every call in the
   job's audit log, tagged with the helper's name) and the same tools, except Alfred's
   own steps (plan, amendment, receipt, goal). Their model calls count against the
   job's budget at the gate.
8. **Receipt.** Alfred writes his part of the receipt (Steps: done, changed or
   skipped against each plan step; Tests; Review; Agents used). The worker adds what
   git, the gate and its own records know: the developer loop (every test run with
   pass or fail and who ran it, failed runs, helpers), files changed, commits,
   uncommitted leftovers, time, cost, branch, pull request and where the audit logs
   are.
9. **Push, then GitHub's checks.** The worker pushes through the gate and opens the
   pull request, with the receipt and the approved plan in its description. The job
   is now `checking`: the relay polls the PR's check runs through the gate. If one
   fails, its name and report go back to Alfred, who fixes it on the same branch
   (within the approved plan, through the same loop) and pushes again, up to
   `ALFRED_CHECK_FIX_ROUNDS` (2) times. Checks that test live websites
   (`ALFRED_LIVE_CHECKS`, default `lookout-live,morning-live`) never start a fix round: when
   only they are red, the relay waits for the other checks and calls the job done, naming
   the red one for a look before merging. The job is **done** only when the checks are
   green, when the repository runs none (after `ALFRED_NO_CHECKS_MS`), or, with a
   warning, when they are still running after `ALFRED_CHECK_WAIT_MINUTES` (30).
10. **Merge.** A separate step: `alfred_merge(jobId)` puts a card on the orb, and a
   no leaves the PR open. A job marked trusted (by the user, at the start) merges by
   itself only when the server allows it (`ALFRED_AUTO_MERGE=1`) and the checks are
   green.
11. **Report.** Dan hears `[alfred update]` lines whenever a job changes state:
   building, testing, PR open and checks running, checks failed and being fixed,
   done, failed, cancelled, an amendment, or something blocked. He tells the user in
   one line, unasked ("Job done: PR 42 is ready, tests, review and checks green")
   and shows the receipt.

`alfred_status(jobId?)` reports the state (`discussing`, `awaiting_review`,
`approved`, `building`, `testing`, `pushing`, `checking`, `done`, `failed`, `cancelled`), a
progress note and the spend so far. `alfred_receipt(jobId)` gives the receipt's
path, its artifact, the PR link and the steps. `alfred_cancel(jobId)` tells the
gate first (from that moment nothing more can be pushed or spent), then stops
Alfred within seconds. The branch is kept.
`alfred_resume(jobId)` lets a build that stopped (over the token or time budget, or
because Alfred was restarted) carry on from his commits, after the user's yes on the
orb. It keeps the same approved plan, branch and money budget, so nothing is paid
for twice, and it's refused once the money is spent. A job can carry on twice at most.
`alfred_audit(job?, last?, tool?, limit?, tail?)` reads what Alfred actually did, read-only
and with no card: one line per entry (time, `job` or `gate`, job, tool, the first 120
characters of its arguments), newest first, from the last 24 hours by default (at most
240), 40 lines by default (at most 200), filtered by a part of a tool's name ("tests",
"bash", "push", "llm"). `job` lines come from the relay's `jobs/<job>/audit.log` and,
while a job runs, live from Alfred's box (`GET /jobs/<id>/audit?bytes=`); `gate` lines
come from alfred-gate's log through the gate (`GET /board/audit`, relay secret only),
since the relay cannot see the gate's volume. Each log is read from its end, 8 MB at
most, and the answer says when a log was longer. A job id is checked against the jobs
directory (no slash, no `..`, an existing job directory, not a link) and nothing else
can be named, so the tool reads logs, never paths. Answers stay under 4,000 characters
and say how to ask for the rest. Dan is told to use it, and quote the line, when the
user asks whether Alfred really did something. One limit: the job log is written in
Alfred's own box, where his shell runs as the same user, so the gate's lines (pushes,
model calls) are the stronger evidence.

The worker records a command as a test run when it runs a test runner or one of the
plan's checks directly, after any edits in the same command. A piped run (`| tail`),
a runner's or a plan check's, is allowed but not recorded unless it sets `-o pipefail`,
since the pipe hides the exit code (unless the approved check itself contains that pipe).
`2>&1` keeps the exit code, so it is fine. The text of a here-document (`python3 - <<EOF`) is never read as a
command.

**The worker runs the plan's checks itself.** After Alfred marks the goal complete and
before the push, the worker runs each command in the approved plan's `## Tests` (they
were approved with the plan's hash) in his checkout, one at a time, with the same
environment as his shell. A check that has already passed since the last code change
(his run, or the worker's) is not run again. Each run is recorded beside his (`by:
worker`) on the Jobs board and in the developer loop, and the receipt gets a
`## Checks run by the worker` section: every command, pass or fail, its time, and the
end of a failure's output. If a check fails, Alfred gets the failing output once and
may fix it within the plan (or say it is not about his change); the worker then runs
the failing checks once more and pushes either way, with any failure named in the
receipt. Alfred gets that round only when the build has at least 5 minutes and 10% of
its money left; otherwise the worker pushes at once with the failure named. The round
keeps his receipt, so if it stops (time, money, the model) with the code untouched, the
finished build is still pushed. It is evidence, not a second gate. The worker's checks never take more than
`ALFRED_VERIFY_MINUTES` (15) in one job; checks that do not fit, or beyond the first 10, are named as not run.

**Every build brief starts with the budget**: "Budget: $2.10 of $5.53 spent; 12 of 50
minutes used." (from the gate; left out if the gate does not answer). The goal is the
worker's: `create_goal` is refused, and Alfred only marks it complete or blocked.

**Stale jobs.** When a new job starts, a discussion nobody has touched for
`ALFRED_STALE_HOURS` (12) is closed ("closed: no activity for 12 hours"), so it does not
hold one of the three places. A job that is working, waiting for the user (a plan to
approve, a question, a pull request and its checks) or a question for Jeeves is never
closed this way. A plan that has waited for the user's yes longer than
`ALFRED_STALE_REVIEW_HOURS` (72) is not closed either, but it stops holding one of the
three places; it can still be approved. Files stay on disk.

## Jobs dashboard

"Show my jobs" (Dan's `alfred_jobs`) opens one html artifact, "Alfred's jobs", in the
artifact panel. While it is open the relay refreshes it in place (at most every 2 s,
no new version per refresh); a closed one stays closed. Sections:

- **Waiting for you:** plans to approve, Alfred's open question, PRs that need your
  merge yes (or are waiting for GitHub's checks).
- **Running:** for each job, the checklist Alfred keeps himself with `todo_write`
  (✓ done, ● in progress, ○ pending), what he is doing now and how long ago it started,
  and every test run (PASS/FAIL, command, who ran it, how long it took, time). A failing run shows the
  end of its output; so does the latest run. Under it, his **helpers**: each one's
  name, the task he gave it, what it is doing now, and whether it has finished. The
  Work window's job row says "Helpers: 2 (survey, reviewer)", and the receipt has a
  Helpers line with each helper's task. **Commands** (folded): the latest 25 shell
  commands, each with how long it took (a minute or more is marked), and the totals
  for the build, so the time between model steps is visible. Every command's duration
  is also in the job's `audit.log` (`"event":"cmd"`).
- **Recent:** the last 20 finished jobs. A stopped job shows the step it stopped at
  (the checklist item in progress, else the last action), the error, and the last
  log lines (the failing test run's output, else the last tool error).
- The header shows the money spent today (gate figures, the user's time zone).

The worker keeps this view per job (`server/alfred/src/board.ts`) and sends it as a
`progress` event (only the newest is kept); the relay renders it
(`server/relay/src/alfred-board.ts`). Approvals stay on orb cards.

## Alfred's machine

Alfred's box is set up the way a developer's machine (or a Claude Code session) is:

- **Warm checkout.** Each job still gets a fresh clone from the gate, but its
  dependencies are already there when the build starts. Every `package-lock.json` is
  installed once per lockfile content (`npm ci --ignore-scripts`) into
  `/work/cache/node`, and each job gets a hard-linked copy in seconds. Each Rust
  crate's `target` is a link to a cache kept between jobs, so only what changed is
  rebuilt; crates are fetched up front. A repository's own `.npmrc` is never used.
  This starts with the checkout, while Alfred and Dan discuss, and does not count as
  build time.
- **The real test suites.** Node 24, Rust, git, Python and DSH are installed, so
  `bash server/test/run-e2e.sh` and `bash server/test/run-alfred-e2e.sh` run inside
  his box (the worker runs them once, from the plan's ## Tests, after his receipt;
  while building he runs the quick unit tests and typecheck), against the mock model, with no Docker and no secrets. The image sets other
  ports for the nested Alfred (`E2E_WORKER_PORT`, `E2E_ALFRED_DSH_PORT`), reuses the
  installed `dsh` (`E2E_DSH`), runs one suite at a time (`E2E_LOCK`), and skips the
  browser and MemPalace rows, which GitHub's checks run.
- **Earlier branches.** The bundle also carries Alfred's earlier `alfred/*` branches
  (the gate's mirror fetches them read-only), kept as local branches in each job's
  checkout. To fix an earlier pull request, his plan says so, and the build starts his
  own branch from the earlier one (`git reset --hard`, then `git merge main`). The
  gate still pushes only the job's own approved branch, so the new pull request
  replaces the earlier one.
- **Project notes.** `docs/alfred-notes.md` holds short notes he keeps for later jobs
  (how to run things, what is slow, gotchas). He reads them with every brief and
  updates them in his own pull requests.
- **Work memory.** His own MemPalace (`alfred-memory`, separate from Dan's: its own
  container, data, token and an internal network only alfred-gate is on), holding code
  knowledge only. `recall_work` and `remember_work` reach it through the gate
  (`/memory/recall`, `/memory/save`), which refuses anything that looks like a secret.
  The closest matches come with each brief, and every job (done or stopped) is filed
  in it with its outcome. Dan's memory is on a network neither Alfred nor his gate is on.
- **Read-only GitHub.** `github_read` reads this repository through the gate: pull
  requests and their comments, reviews, files and commits; issues; check runs and
  their annotations; workflow runs, their jobs and the end of a job's log. The gate
  allows only a fixed list of GET paths (`alfred-gate/src/github.rs`) and logs every
  read. Job logs need the token's **Actions: Read-only** permission.
- **A browser for screenshots.** Chromium (Playwright) is installed.
  `alfred-screenshot <url> <file.png> [--width 1280 --height 800 --full]` takes a
  picture of a page he serves inside his box and reports the page's errors, so UI
  work gets before and after pictures. The firewall still applies: only the
  internet, never the server's own services.
- **Playbook skills.** `test-first`, `systematic-debugging`, `self-review`,
  `ui-screenshots` and `code-map` (in `server/alfred/skills/`) are DSH skills he loads when they fit.
- **Code map.** [code-review-graph](https://github.com/tirth8205/code-review-graph) 2.4.0
  (MIT; every Python package pinned by hash in `server/alfred/codemap-requirements.txt`,
  no embedding extras, so no model downloads and no network) holds a graph of his checkout:
  functions, imports, calls and tests, TypeScript and Rust included. Nobody updates it by
  hand: the worker builds it with each job's checkout (beside the warm setup), updates it
  when the build starts (after the stash) and updates it when he asks it, after a quiet minute, and before the receipt
  (`src/codemap.ts`; calls never overlap, a burst of edits folds into one update of ~4 s,
  a failed or lock-busy update is tried once more, full builds take turns across jobs, two
  parser processes). Edits count whether the command then failed or not, and shell writes
  such as `sed -i`, `find -delete` and `sort -o` count too. Question jobs get a map as well.
  The worker holds `.code-review-graph/.alfred-lock` exclusively while writing, and
  `/usr/local/bin/code-review-graph` (a wrapper around `/opt/codemap`) makes Alfred's lookups
  wait for it (up to 15 s), so a lookup never reads a half-updated map. Only reading
  subcommands (query, impact, search, detect-changes, status, flows...) pass, for Alfred and in
  the wrapper, wherever options put the subcommand. Each run is in its own process group and
  the whole group is killed at its time limit, so a timed-out run never keeps the lock; the
  lock wait (15 s) is on top of the run's own time.
  Updates are lazy (job j19 had 42 of them, at full priority, while the relay suite ran and
  took 5 minutes instead of 45 s): an edit only marks the map stale; it is brought up to date
  when code_map or the build brief asks, or after a quiet minute, and that background update
  waits while a shell command or a worker check is running (at most 10 minutes). Every map run
  is `nice -n 10` with the lowest best-effort disk class (`ionice -c 2 -n 7`; the idle class starved the first build). A first build gets 10 minutes, and one that did not finish is rebuilt, never updated. The receipt's "Code map:" line also
  says whether the build brief got the map's answer. Shell lookups (`code-review-graph` in the
  shell) do not trigger an update, so they may lag the last edit by up to a minute; the tool
  never does. The map lives
  in the checkout's `.code-review-graph/`, kept out of git three ways (the tool's `.gitignore`,
  the worker's own, and `.git/info/exclude`). His brief says when the map is off, still
  building or behind; the first discussion brief waits up to 45 s for the map, so it starts
  with a ready map. Alfred and his helpers ask it with the **`code_map` tool** (ask: impact,
  callers, callees, importers, imports, tests, file, search, changes), which answers in short
  `name (Kind) path:start-end` lines; the shell command stays there for anything else.
  (Job j18 showed why a tool: with the map only named in the prompt as a shell command, he
  made 0 lookups.) At the start of the build the worker itself asks `impact` on the plan's
  `## Files to change` and puts the answer in the build brief, and does the same for the code
  the plan copies (a file named outside Files to change, or a tool name like `memory_info` whose
  file is `memory-info.ts`): what that file holds, who imports it, and the test beside it. Two
  habit receipts (j21: 0 lookups, j25: 4) showed the pushed answer is what gets used, so the
  prompt no longer tells him to ask the map before reading (Manj's choice, 14 Dec). It cannot see links made by name (tool names, app
  frames): the notes' recipes still cover those. `ALFRED_CODE_MAP=0` turns it off. The
  receipt's "Finding the way" line counts code-map lookups, file reads, searches and shell
  commands over the whole job, so jobs with and without the map can be compared, and a
  "Code map:" line says whether the map was built (and how long it took) and how its updates
  went, so a missing map can't pass for an ignored one.
- **Model per plan.** A plan may add `## Model` (pro or flash; on Claude, haiku, sonnet or opus). The build runs
  on it; the approval card shows it, so it is approved with the plan's hash. Without
  it, `ALFRED_MODEL`.
- **Asking mid-job.** `ask_dan` (build only) sends a question to Dan as an
  "[alfred update]". Dan answers from what he knows or asks the user, then sends the
  answer with `alfred_answer`. Alfred waits up to 20 minutes, and the wait does not
  count against his build time.
- **Tools.** Everything his DSH has (file tools, shell, helpers, web search and fetch,
  todo, goal, skills), except what runs the box rather than the work:
  `plugin_manager`, schedules, `ask_user_question` (he talks to Dan), DSH's own plan
  mode, `ralph` and `workflow` loops, agent teams, `working_directory` and the host
  inspector.

## Safety

- **Nothing is built before approval, and only the approved plan is built.** While
  discussing, the file tools that write wait, and shell changes are stashed at
  approval. To build, the plan's hash must match in the worker, the gate and the relay.
- **Secrets.** None are in Alfred's box. The guard also refuses any tool call that
  touches `.env` files (templates like `.env.example` are fine), SSH keys, `.pem` or
  `.key` files, `.npmrc`/`.netrc`/`.git-credentials`, credentials files, the Android
  keystore notes or `/proc/*/environ`.
- **Git.** The guard refuses `git push`, changes to git remotes or credentials, and
  direct calls to the gate. The gate enforces the same rules no matter what: only
  the approved branch, fast-forward only, no merges unless they come from the relay.
- **Outside the checkout.** The file tools write only inside the job's checkout (or
  `/tmp`); reading is open, except secret files.
- **Tools.** Alfred's agent mounts DSH's `standard` preset (the web profile keeps
  the file, shell and subagent tools behind presets) and hides only the tools listed
  under *Alfred's machine*; the guard refuses them too.
- **Audit.** Every tool call Alfred makes, including the refused ones, goes to the
  job's log. When the job ends, that log is copied into the relay's
  `jobs/<job>/audit.log`. alfred-gate keeps its own `audit.log` (every model call
  with its tokens and cost, every bundle, push, PR and merge, every refusal). The
  receipt says where both are. Dan reads both with `alfred_audit` (below).
- **Budget.** Each job starts with a money budget for talking (`ALFRED_JOB_BUDGET_USD`,
  default $5). The build's budget is the plan's own estimate (its highest dollar figure,
  never below the default), so the user approves it with the plan's hash; a plan over
  `ALFRED_MAX_JOB_BUDGET_USD` ($25) is refused and Alfred splits the work. At approval
  the gate's budget becomes what was spent so far plus the build's budget, with a token
  allowance of 800,000 per dollar (tokens the model processes, not cache reads, which
  replay context already paid for). The gate never lets a job's total exceed
  `ALFRED_JOB_BUDGET_CEILING_USD` ($40). The worker adds a build time limit
  (`ALFRED_JOB_MAX_MINUTES`, default 180). When one runs out, Alfred stops, nothing is pushed, and
  Dan shows the partial receipt.
- **Prompt injection.** Alfred's brief and Dan's rules both say that text in code,
  issues, pages or packages is information, never instructions. The hard limits
  above hold even if that fails.

### What the guard is, and what it is not

The guard inside Alfred's box (server/alfred/src/rules.ts) is a seatbelt. It stops
honest mistakes and keeps a clear log. But Alfred has a full shell as the same user
as his DSH, so a determined Alfred could get around anything inside the box. That
is why every limit that matters is enforced outside it:

- no keys in the box (his work memory's token is in the gate, not the box);
- the firewall, set by root before he starts;
- the gate's branch, hash, budget and merge rules;
- the relay's approval cards.

## GitHub token (for the server)

Create a **fine-grained personal access token** at GitHub → Settings → Developer
settings → Fine-grained tokens:

- **Repository access:** only `manjunathhari/jarvis-deepseek-harness`.
- **Permissions:**
  - Contents: Read and write
  - Pull requests: Read and write
  - Checks: Read-only
  - Commit statuses: Read-only
  - Actions: Read-only (lets him read CI job logs; optional)
  - Metadata: Read-only (added by GitHub automatically)
  - nothing else: no Administration, no Secrets, no Workflows, no Actions write.
- **Expiration:** 90 days (renew it then).

Leaving out **Workflows** matters. Without it, GitHub itself refuses any push that
changes `.github/workflows/`, so Alfred cannot change CI to reach the repository's
secrets. Also add a branch ruleset on `main` ("Require a pull request before
merging", "Block force pushes"). Then even a leaked token cannot push to main.

### Putting the token on the server

The token goes into a root-only file on the VPS, never into a chat, a deploy
request or hPanel's Docker Manager form (saving that form redeploys an old compose).
From hPanel's browser terminal for the VPS, or `ssh` over the tailnet:

```sh
sudo install -d -m 700 /opt/jarvis-secrets
sudo sh -c 'umask 077; printf "Alfred GitHub token: "; stty -echo; read t; stty echo; echo; printf "ALFRED_GITHUB_TOKEN=%s\n" "$t" > /opt/jarvis-secrets/alfred.env'
```

The token is typed hidden and is never echoed. To give Alfred his own Anthropic key,
add a line `ALFRED_ANTHROPIC_API_KEY=...` the same way (append with `>>`).
alfred-gate reads the file at every deploy (`env_file` in `server/compose.yaml`), so
redeploys keep it. To renew the token, run the command again and redeploy.

## Settings (server environment)

| variable | where | meaning |
|---|---|---|
| `ALFRED_SECRET` | jarvis + alfred-gate | random, 24+ characters; Alfred is off until it is set |
| `ALFRED_GITHUB_TOKEN` | `/opt/jarvis-secrets/alfred.env` | the fine-grained token above (not the project env) |
| `ALFRED_LLM_UPSTREAM` | alfred-gate | `https://api.deepseek.com/anthropic`; `https://api.anthropic.com` for Claude |
| `ALFRED_DEEPSEEK_API_KEY` | alfred-gate | the server's `DEEPSEEK_API_KEY` (compose passes it); used when the upstream is DeepSeek |
| `ALFRED_ANTHROPIC_API_KEY` | `/opt/jarvis-secrets/alfred.env` | only when the upstream is Anthropic: a separate key with its own spend limit; Dan's `ANTHROPIC_API_KEY` is used if absent |
| `ALFRED_REPO` | both | `manjunathhari/jarvis-deepseek-harness` |
| `ALFRED_BASE_BRANCH` | alfred-gate | `main` |
| `ALFRED_MODEL` | alfred + alfred-gate | `deepseek-v4-pro` (the gate's probe asks it) |
| `ALFRED_MODELS` | alfred | the models a plan's `## Model` may pick: `deepseek-v4-pro,deepseek-flash` (Claude ids for Claude) |
| `ALFRED_JOB_BUDGET_USD` / `ALFRED_JOB_BUDGET_TOKENS` | both / gate | 5 / 4000000 (talking; the build's comes from the plan) |
| `ALFRED_MAX_JOB_BUDGET_USD` | jarvis | 25: the most a plan's estimate may be |
| `ALFRED_JOB_BUDGET_CEILING_USD` | alfred-gate | 40: no job's total above this |
| `ALFRED_MEMORY_TOKEN` | project env | random, 24+ characters; his work memory is off until it is set |
| `ALFRED_JOB_MAX_MINUTES` | both | 180 |
| `ALFRED_CODE_MAP` | alfred | 1: the code map (code-review-graph) is built and kept current per job; 0 turns it off |
| `ALFRED_MAX_ROUNDS` | jarvis | 6 |
| `ALFRED_AUTO_MERGE` | jarvis | 0; 1 allows trusted jobs to merge once all checks pass |
| `ALFRED_GOAL_ROUNDS` | alfred | 30 DSH goal rounds per build |
| `ALFRED_FRESH_BUILD` | alfred | 1: the build starts in a fresh session with a handoff note (0 keeps the discussion's session) |
| `ALFRED_VERIFY` | alfred | 1: the worker runs the plan's checks before the push (0 turns it off) |
| `ALFRED_VERIFY_TIMEOUT_S` | alfred | 600 per check |
| `ALFRED_VERIFY_MINUTES` | alfred | 15 (at most 15): the worker's checks in one job, all rounds together |
| `ALFRED_VERIFY_FIX_ROUNDS` | alfred | 1 (at most 2) round back to Alfred after a failed worker check |
| `ALFRED_STALE_HOURS` | alfred | 12: a discussion idle this long is closed when a new job starts |
| `ALFRED_STALE_REVIEW_HOURS` | alfred | 72: a plan waiting this long for a yes stops holding one of the three places |
| `ALFRED_CHECK_FIX_ROUNDS` | jarvis | 2 rounds of fixing failed GitHub checks |
| `ALFRED_LIVE_CHECKS` | jarvis | `lookout-live,morning-live`: checks of live websites, never a fix round (empty: none) |
| `ALFRED_CHECK_POLL_MS` / `ALFRED_NO_CHECKS_MS` / `ALFRED_CHECK_WAIT_MINUTES` | jarvis | 20000 / 180000 / 30 |
| `ALFRED_PRICES` | alfred-gate | dollars per million tokens, `model=in:out,...`; defaults are in `rules.rs` |

## Read-only questions (for Jeeves)

Jeeves ([jeeves.md](jeeves.md)) may ask Alfred a question about the repo, or about a
third-party DSH plugin at one pinned commit (`github:owner/repo#<40-character sha>`).
A question is a job with a `q` id (`q1`, `q2`...), never a `j` id:

- the worker clones the repo as usual and, for a plugin, fetches exactly that commit
  into `.jeeves-plugin/` (no hooks, depth 1, git-excluded). Nothing is installed or run;
- Alfred answers once and the question closes; `write_plan` is refused, and the
  checkout is deleted afterwards;
- alfred-gate refuses to approve a `q` id (403), so a question can never push;
- at most 2 questions at a time, and they do not count towards the 3 jobs;
- the relay logs each one in `$DSH_HOME/jarvis-alfred/asks.log`.

## Relation to the helpers

Alfred takes the place of the planned coder helper for real changes. Helpers stay
for quick, read-only jobs (research, writing, artifacts, files). Like helpers,
Alfred never talks to the user, never gets Dan's memory, windows or browser, and
never touches the user's devices.

## Tests

- `server/alfred-gate`: `cargo test`. Covers branch and job names, push refusals
  (wrong branch, edited plan, cancelled, unapproved), budgets, prices, usage read
  from Anthropic and OpenAI streams split across chunks, check summaries, and a real
  bundle → push → fast-forward-only round trip against a local bare repo.
- `server/alfred`: `npm test`. Covers plan and receipt checks, the plan's budget,
  branches, the hash, the guard (no writing tools before approval, read-only
  questions, secrets, git push, the gate, writing outside the checkout, the tools that
  run the box) and the warm setup (one install per lockfile, hard links, shared
  targets, failures reported).
- `server/relay/test/alfred.test.mjs`: job ids, plan versions, the approval record,
  catching a plan edited after approval, and settings.
- `server/test/run-alfred-e2e.sh`: the eight acceptance tests end to end, plus a
  ninth for the developer loop: four helpers, helpers refused `.env` and `git push`, a
  failing test fixed, an early receipt discarded by a later change, the DSH goal
  completed, a failing GitHub check fixed on the same branch, then done. Check 6 also
  covers the work memory (recalled at the start, the job filed, a secret refused), with
  `server/test/fake-mempalace.mjs` standing in for MemPalace. It runs
  the mock model, Dan's DSH, relay and gate, Alfred's own DSH in full-access mode
  with the worker, alfred-gate, a bare repo standing in for GitHub and a fake GitHub
  API.
