# Dan's long-term memory (MemPalace)

Dan remembers across conversations: what you told him to remember, and every
finished exchange with the orb. The memory runs **on the server** in its own
container (`memory` in `server/compose.yaml`), using
[MemPalace](https://github.com/MemPalace/mempalace) 3.12.0, pinned by digest.
It stores words verbatim (no summarising) and finds them again with semantic
search computed on the server itself, with no API calls.

```
orb (PC) ──Tailscale── gate ── relay (DSH plugin) ──HTTP/MCP + token── memory container
                                  │ recall / remember / forget         MemPalace 3.12.0 (pinned)
                                  │ forget_folder / dream_status       SQLite file + MiniLM embeddings
                                  │ secret filter, orb approval        volume: memory-data
                                  │ dream state: $DSH_HOME/dream       rooms = folders
                                  └─ files each exchange after the
                                     reply has been sent
```

Status: **live**. `JARVIS_MEMORY_TOKEN` is set on the server; a recall during the
Phase 1 review returned drawers filed that same day. Memory is off only when the
token is empty: the container then idles and stores nothing.

## Where the memories live (decided)

On 22 Nov the rule was "no real memories on the shared server until Jarvis has
its own server". On 5 Dec 2026 Manj chose to **go live on the shared Hostinger
VPS**: the rule is lifted for Dan's memory only. The palace stays in its own
volume, on its own Docker network, behind a token. When Jarvis gets its own
server, this moves there unchanged (copy the `memory-data` volume).

## What Dan can do

- `recall(query, limit?, scope?)`: search memory. Answers with up to 8 dated
  matches, each with its id, its folder, and **how much authority it carries**
  (see Dream below). Weak matches (similarity under 0.3) are dropped. `scope` is
  `visible` (default), `hidden` (quarantined or superseded only) or `all`.
- `remember(fact, topic)`: save one plain sentence ("The user prefers tea after 4pm.")
  into one of the agreed folders: `people`, `work`, `projects`, `decisions`,
  `preferences`, `health`, `home`, `facts`. Any other topic goes to `facts`.
- `forget(id)`: delete one memory by the id `recall` showed. Asks on the orb
  first, showing the text. Only ids in Dan's own wing are accepted.
- `forget_folder(room)`: empty a whole folder. It counts first, shows the count
  on the orb, and the user confirms once. Only Dan's wing; the `dream_log` room
  is protected. Up to 5,000 memories per call, in batches of 500, then it says
  how many remain. Before each batch is deleted, its full text is copied to
  `$DSH_HOME/dream/emptied/<room>-<time>-<tag>.jsonl` (owner-only, flushed to
  disk); if the copy fails, or a batch deletes nothing, it stops. Copies are
  removed after 30 days (checked daily). This is an operator's recovery, not an
  undo Dan can do: re-file lines with `mempalace_add_drawer`. A folder over 5,000
  memories needs one approval per 5,000; each card shows the count left.
- `dream_status()`: the folders and their counts, plus how many memories are
  quarantined, conflicted, superseded, derived or due for a re-check, and the last
  dream report.
- `dream_report()`: the latest nightly report — what the 03:00 pass would do,
  with no change to memory.
- `dream_now()`: run that report immediately. It is still report-only.
- **Auto-filing**: after each completed turn, the relay files "the user said/typed:
  … / Dan replied: …" with a timestamp, in the background. Turn off with
  `JARVIS_MEMORY_AUTOFILE=0`.

Everything lives in one wing, `dan`. Rooms are the folders: `conversations`
(auto-filed exchanges) and the eight agreed folders above. Older free-form rooms
from before Phase 1 stay readable and can be emptied. A short "how to use memory"
section is added to Dan's system prompt only when memory is on; it does not
change the persona or start a fresh conversation.

## Dream, Phase 1: retention is not influence

The rule borrowed from [DREAM v3](https://github.com/MatheusPereiraSilva/dream-architecture):
**a memory that is retained is not automatically allowed to influence an answer.**
Retrieval produces a candidate, and the relay decides how much weight it may carry.

Every recall hit is labelled:

| Label | Meaning | What Dan is told |
|---|---|---|
| `allowed` | current and uncontested | may be used |
| `transcript` | a past conversation (Dan's own replies included) | use when it answers; say when it was said; not confirmed |
| `uncertain` | a fact over a year old and never confirmed, or a review came due | use as a candidate and say why |
| `conflicted` | two versions exist | show both and ask which is current |
| `derived` | a summary the dream wrote, not the user | never a user statement |
| `quarantined` | set aside until confirmed | hidden by default |
| `superseded` | replaced by a newer copy | hidden by default |

The labels come from MemPalace's room and date plus a small state file the relay
keeps at `$DSH_HOME/dream/state.json` (in the container: `/data/dsh/dream/`),
with an append-only `audit.jsonl` beside it. The state file holds only
relationships and dates — which copy stands for which, what is derived, when
something was last confirmed — so losing it costs labels, never memories. It is
written atomically, and an unreadable file is moved aside rather than allowed to
fail a turn.

Transcripts (`conversations`) are always labelled `transcript`: they record what was said,
and Dan's own earlier replies (guesses included) are in them, so they are never
asserted as confirmed facts. A saved fact, which quietly ages, is demoted after a
year with no confirmation.

Emptying a folder is the one destructive action, and it is the user's: one orb
card with the exact count, then `delete_drawers` in batches. A line is left in
the `dream_log` room, so "emptied" is not the same as "never knew". Nothing else
in Phase 1 deletes.

**Dream Stage 1 (report only):** the relay now writes a nightly report at 03:00
Asia/Kolkata — suggested refiles with their score and evidence, exact duplicates,
verbatim promotions, folder digests and 90-day archive moves — without changing
memory. A refile is a suggestion, never an action. See [dream.md](dream.md).
Applying a suggestion, contradiction reconciliation through the knowledge graph,
and a review surface for confirm / reject are still to come.

## Safety

- **Secrets are never stored**, whatever the model or the user says: anything
  that looks like a password, PIN, one-time code, card number, API key, token,
  JWT or private key is refused by `remember` and skipped by auto-filing
  (`memory-policy.ts`, unit tested).
- **Reach**: the container is not on the tailnet and publishes no port. It sits
  on its own `memory` network, which only the relay joins. The browser container
  (which reads untrusted web pages) is not on that network and cannot resolve or
  reach it. MemPalace also requires the bearer token for its network bind.
- **Least privilege**: all Linux capabilities dropped, no-new-privileges, 1 CPU
  at lower priority than voice, 768 MB, 256 processes.
- **No phoning home**: ChromaDB telemetry is off (MemPalace sets it, and compose
  sets it again), update checks are off by default, and peer sync only talks to
  peers listed in a `peers.json`, which we do not create. The only outbound call
  is a one-off download of the ~80 MB MiniLM model on first use.
- **Only the relay's tools** are exposed to Dan, out of MemPalace's 47 (no mining
  of server folders, no bulk deletes except the approved `forget_folder`, no
  agent coordination).

## Latency

Measured in a cloud session with MemPalace 3.12.0, `sqlite_exact` backend, MiniLM:

| Step | Time |
|---|---|
| search (`recall`), server side | 40 to 50 ms |
| store (`remember`, auto-file), server side | 40 to 60 ms |
| first call after start (loads the model) | about 3 s, once |
| memory used by the container | about 250 MB |

Nothing touches memory before Dan's first word: auto-filing runs after
`turn.end`, one item at a time, and gives up quietly (8 s timeout, keeps the
newest 50 if the server is down). The only cost in a live turn is when Dan
decides to call `recall`, which is about 50 ms plus the model's extra tool round
trip, plus a synchronous read of the small state file. The prompt tells him to
skip it for small talk.

## About MemPalace

- **Licence**: MIT. **Started**: April 2026. **Releases**: 21 tags, roughly
  monthly (3.10 on 15 Sep, 3.11 on 13 Oct, 3.12 on 12 Nov 2026).
- **Activity**: 163 commits in the last month and 76 contributors since
  September. Fast-moving, so we pin and upgrade on purpose.
- **Language**: Python, with an optional Rust vector engine (`rust_exact`) that
  reads the same SQLite file as `sqlite_exact`, so it can be switched on later
  with no migration.
- **Watch-outs**: impostor sites exist; only use `github.com/MemPalace`,
  `pypi.org/project/mempalace` and `ghcr.io/mempalace/mempalace`. Early benchmark
  claims were corrected publicly in April 2026 (their `docs/HISTORY.md`); the
  numbers we rely on are our own timings above.

## Turning it on (needs Manj's OK)

1. Merge; CI builds `jarvis-brain:main` with the new relay.
2. In Hostinger's Docker Manager, add `JARVIS_MEMORY_TOKEN` (a long random
   string) to the jarvis-brain project's environment.
3. Redeploy with the full compose file (`vps_docker_create`, keeping the
   existing environment), since the compose file changed.
4. Check the logs: `memory` shows "MemPalace MCP HTTP server listening", and the
   relay shows "long-term memory on".
5. Say "remember that …" to Dan, then ask about it in a new conversation.

The dream state needs no new environment variable: it follows `DSH_HOME`
(`/data/dsh`, on the `jarvis-data` volume). `JARVIS_DREAM_DIR` overrides it.

To turn it off again: clear `JARVIS_MEMORY_TOKEN` and redeploy. To wipe it:
remove the `memory-data` volume.

## Not in this PR (next steps)

- **Dream Stage 2**: apply a report — refile, exact-duplicate merge, verbatim
  promotion and per-folder digests — behind a dry-run-first switch. The 90-day
  conversation move to `archive` is reported now, applied later.
- **Dream Stage 3**: the one-line morning note in the morning review.
- **Dream Phase 3**: the review surface (confirm / reject), contradiction
  reconciliation through MemPalace's knowledge graph, and a review-after date
  for facts.
- **Backups** of the whole `memory-data` volume and the dream directory (nightly
  copy off the box). Until then, the per-folder copy above covers `forget_folder`;
  a single `forget` keeps no copy.
- **Importing** old Jarvis memories or web-assistant's Knowledge Galaxy notes.
- **Forget everything about X** in one approval, instead of one card per memory.
- Trying the `rust_exact` backend once there are enough memories to measure.

## Tests

- `server/relay/test/memory-policy.test.mjs`: settings, names, secret filter,
  recall formatting, the authority truth table (quarantine beats freshness, age
  and review dates, transcripts), scope filtering, and the folder-empty guard.
- `server/relay/test/memory-state.test.mjs`: atomic round-trip, corrupt-file
  recovery, record/forget, stats, pruning, audit lines, and the state location.
- With `MEMPALACE_TEST_URL` set, a real store/find/delete and a refused wrong token.
- `server/test/run-e2e.sh` starts the pinned MemPalace (pip) and runs the memory
  checks through the gate and the fake PC: remember, password refused, labelled
  recall, auto-filed exchange found later, forget with no/yes on the orb, foreign
  id refused.
- CI job `memory-image` starts the pinned image exactly as compose runs it,
  tests it from the memory network, checks the browser's network cannot reach
  it, and checks that it idles with no token.
