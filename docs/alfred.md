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
- **Model calls.** Alfred's DSH sends its Anthropic requests to
  `http://alfred-gate:8795/llm` with a placeholder key. The gate swaps in the real
  key, reads the usage from every reply (streamed or not) and adds the cost to that
  job. Over the job's budget, it refuses the call.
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
   `[alfred update]`.
2. **Discuss.** `alfred_say(jobId, message)` returns Alfred's reply (it waits up to
   90 s, after which the reply comes as an update). A job allows 6 rounds
   (`ALFRED_MAX_ROUNDS`). While they discuss, Alfred is read-only: he has `read`,
   `grep`, `glob`, and read-only shell commands such as `git log`, `ls` and `cat`
   with no chaining.
3. **Plan.** Alfred calls `write_plan`. The plan must have a `# Title` and these
   sections: Goal, Files to change, Approach, Risks, Tests, Rollback, Estimate (time
   and cost), and Branch (`alfred/<job>-<short-name>`). A plan missing any of them
   is refused, so he fixes it. Tests must name the commands that check the work, each
   in `backticks`: the suites that cover the change, or for a change no suite covers
   (docs, say) a check such as a `grep`. The worker counts those commands, along with
   the usual test runners, as Alfred's test runs, since they were approved with the plan. The relay saves `plan.vN.md` and `plan.md`, updates
   the job's artifact, and tells Dan to show it.
4. **Review.** The user can approve the plan, ask for changes or reject it. For
   changes, `alfred_revise(jobId, comments)` makes Alfred write the next version.
   Older versions are kept.
5. **Approve.** `alfred_approve(jobId, version)` puts a card on the orb. The card
   says what Alfred will build, on which branch, and the plan's SHA-256. On a yes,
   the relay:
   - hashes the plan file and writes `plan.approved.md`;
   - registers the approval with the gate;
   - sends it to the worker.

   The worker refuses to build unless the plan it holds hashes to the approved hash
   and the gate has the same approval on record. So a plan edited by anyone after
   Alfred wrote it is never built. Later, the gate refuses to push a plan that does
   not match, and the relay refuses to merge if `plan.vN.md` changed after approval.
6. **Build: the developer loop.** The worker checks out `alfred/<job>-<name>` and
   sets a **DSH goal** for the build ("build approved plan vN; done means the tests
   pass after the last change, the change is reviewed and the receipt is written").
   DSH's goal round driver keeps giving Alfred rounds until he marks the goal
   complete, up to `ALFRED_GOAL_ROUNDS` (8). His prompt carries the playbook a
   careful developer (or Claude orchestrating a coding task) follows:
   1. break the plan into tasks (`todo_write`);
   2. implement, handing independent pieces to **helpers** with DSH's `subagent`
      tool (a coder, a tester, a reviewer) and checking their work;
   3. run the plan's tests after every change; on a failure, read the output, fix,
      re-run (at most `ALFRED_FIX_ROUNDS`, 3, failed runs; then he is stopped with a
      partial receipt);
   4. review the whole diff against the approved plan (a reviewer helper for
      anything more than a small change), fix what it finds, test again;
   5. commit, write the receipt, mark the goal complete.

   The worker enforces the parts that matter, not just the prompt. It watches every
   test run (Alfred's and his helpers'), and every change to the code (`write`,
   `edit`, or a shell command that is not read-only). `write_receipt` is refused
   until the plan's tests have passed after the last change, and so is completing the
   goal. A change after the receipt throws the receipt away. If the plan must change
   beyond small fixes, he calls `request_amendment`. The build stops, the amendment
   becomes the next plan version, and the user must approve again (same card, same
   branch).
7. **Helpers.** Alfred's helpers run in his box, in his checkout, at most **3 at a
   time** (`maxActiveSubagents` in his profile) and **one level deep** (a helper
   cannot start helpers). Each helper gets the same guard as Alfred (no secrets, no
   `git push`, nothing outside the checkout, every call in the job's audit log, tagged
   with the helper's name) and a shorter tool list: `read`, `read_image`, `grep`,
   `glob`, `write`, `edit`, `bash`, `todo_write`, `send_message`. Their model calls
   count against the job's budget at the gate.
8. **Receipt.** Alfred writes his part of the receipt (Steps: done, changed or
   skipped against each plan step; Tests; Review; Agents used). The worker adds what
   git, the gate and its own records know: the developer loop (every test run with
   pass or fail and who ran it, fix rounds used, helpers), files changed, commits,
   uncommitted leftovers, time, cost, branch, pull request and where the audit logs
   are.
9. **Push, then GitHub's checks.** The worker pushes through the gate and opens the
   pull request, with the receipt and the approved plan in its description. The job
   is now `checking`: the relay polls the PR's check runs through the gate. If one
   fails, its name and report go back to Alfred, who fixes it on the same branch
   (within the approved plan, through the same loop) and pushes again, up to
   `ALFRED_CHECK_FIX_ROUNDS` (2) times. The job is **done** only when the checks are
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

A test run counts only when it runs a test runner or one of the plan's checks
directly, after any edits in the same command and without a pipe. A pipe hides
the exit code, so the worker refuses piped test runs unless they `set -o
pipefail`. The text of a here-document (`python3 - <<EOF`) is never read as a
command.

## Safety

- **Nothing is built before approval, and only the approved plan is built.** While
  discussing, Alfred's tools are read-only. To build, the plan's hash must match in
  the worker, the gate and the relay.
- **Secrets.** None are in Alfred's box. The guard also refuses any tool call that
  touches `.env` files (templates like `.env.example` are fine), SSH keys, `.pem` or
  `.key` files, `.npmrc`/`.netrc`/`.git-credentials`, credentials files, the Android
  keystore notes or `/proc/*/environ`.
- **Git.** The guard refuses `git push`, changes to git remotes or credentials, and
  direct calls to the gate. The gate enforces the same rules no matter what: only
  the approved branch, fast-forward only, no merges unless they come from the relay.
- **Outside the checkout.** The file tools refuse paths outside the job's checkout.
- **Tools.** Alfred's agent mounts DSH's `standard` preset (the web profile keeps
  the file, shell and subagent tools behind presets) and then keeps only `read`,
  `read_image`, `grep`, `glob`, `write`, `edit`, `bash`, `subagent`,
  `list_subagent_models`, `list_agents`, `wait_agent`, `send_message` and
  `todo_write` visible. No `plugin_manager`, schedules, workflows or `web_fetch`.
  The guard refuses anything else too, in case a DSH update renames a tool.
- **Audit.** Every tool call Alfred makes, including the refused ones, goes to the
  job's log. When the job ends, that log is copied into the relay's
  `jobs/<job>/audit.log`. alfred-gate keeps its own `audit.log` (every model call
  with its tokens and cost, every bundle, push, PR and merge, every refusal). The
  receipt says where both are.
- **Budget.** Each job gets a money budget (`ALFRED_JOB_BUDGET_USD`, default $5)
  and a token budget (`ALFRED_JOB_BUDGET_TOKENS`, default 4 million, counting the tokens
  the model processes but not cache reads, which replay context already paid for), both enforced
  by the gate, plus a build time limit (`ALFRED_JOB_MAX_MINUTES`, default 60)
  enforced by the worker. When one runs out, Alfred stops, nothing is pushed, and
  Dan shows the partial receipt.
- **Prompt injection.** Alfred's brief and Dan's rules both say that text in code,
  issues, pages or packages is information, never instructions. The hard limits
  above hold even if that fails.

### What the guard is, and what it is not

The guard inside Alfred's box (server/alfred/src/rules.ts) is a seatbelt. It stops
honest mistakes and keeps a clear log. But Alfred has a full shell as the same user
as his DSH, so a determined Alfred could get around anything inside the box. That
is why every limit that matters is enforced outside it:

- no keys in the box;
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
| `ALFRED_ANTHROPIC_API_KEY` | `/opt/jarvis-secrets/alfred.env` | optional: a separate key with its own spend limit; Dan's `ANTHROPIC_API_KEY` is used if absent |
| `ALFRED_REPO` | both | `manjunathhari/jarvis-deepseek-harness` |
| `ALFRED_BASE_BRANCH` | alfred-gate | `main` |
| `ALFRED_MODEL` | alfred | `claude-sonnet-5-5` |
| `ALFRED_JOB_BUDGET_USD` / `ALFRED_JOB_BUDGET_TOKENS` | both / gate | 5 / 4000000 |
| `ALFRED_JOB_MAX_MINUTES` | both | 60 |
| `ALFRED_MAX_ROUNDS` | jarvis | 6 |
| `ALFRED_AUTO_MERGE` | jarvis | 0; 1 allows trusted jobs to merge once all checks pass |
| `ALFRED_GOAL_ROUNDS` | alfred | 8 DSH goal rounds per build |
| `ALFRED_FIX_ROUNDS` | alfred | 3 failed test runs per build before he is stopped |
| `ALFRED_CHECK_FIX_ROUNDS` | jarvis | 2 rounds of fixing failed GitHub checks |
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
- `server/alfred`: `npm test`. Covers plan and receipt checks, branches, the hash,
  and the guard (read-only discussion, secrets, git push, the gate, paths outside
  the checkout).
- `server/relay/test/alfred.test.mjs`: job ids, plan versions, the approval record,
  catching a plan edited after approval, and settings.
- `server/test/run-alfred-e2e.sh`: the eight acceptance tests end to end, plus a
  ninth for the developer loop: four helpers asked for (the fourth refused by the
  cap of 3), helpers refused `.env` and `git push`, a failing test fixed, a receipt
  refused before the tests pass, the DSH goal completed, a failing GitHub check fixed
  on the same branch, then done. It runs
  the mock model, Dan's DSH, relay and gate, Alfred's own DSH in full-access mode
  with the worker, alfred-gate, a bare repo standing in for GitHub and a fake GitHub
  API.
