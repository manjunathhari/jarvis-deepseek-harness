# Dan's long-term memory (MemPalace)

Dan remembers across conversations: what you told him to remember, and every
finished exchange with the orb. The memory runs **on the server** in its own
container (`memory` in `server/compose.yaml`), using
[MemPalace](https://github.com/MemPalace/mempalace) 3.12.0, pinned by digest.
It stores words verbatim (no summarising) and finds them again with semantic
search computed on the server itself, with no API calls.

```
orb (PC) ──Tailscale── gate ── relay (DSH plugin) ──HTTP/MCP + token── memory container
                                  │ recall / remember / forget       MemPalace 3.12.0 (pinned)
                                  │ secret filter, orb approval       SQLite file + MiniLM embeddings
                                  └─ files each exchange after the    volume: memory-data
                                     reply has been sent
```

Status: **built and tested, not deployed.** Memory is off until
`JARVIS_MEMORY_TOKEN` is set in the project's environment; with no token the
container idles and stores nothing.

## Open question for Manj before it goes live

On 22 Nov the rule was "no real memories on the shared server until Jarvis has
its own server". The Hostinger VPS is still shared (ascent, pubmedgemini,
web-assistant, ollama, Postgres and the old Jarvis stack all run there). This
PR keeps the palace on that VPS, in its own volume, on its own Docker network,
behind a token, but the box and its operators are shared. Options:

1. **Go live on the shared VPS** (lift the rule for Dan's memory only). Fastest.
2. **Run it on the VPS with test data only** (keep the rule): turn on, try it,
   wipe the `memory-data` volume before real use.
3. **Wait for Jarvis's own server**, then deploy this unchanged there.

## What Dan can do

- `recall(query)`: search memory. Answers with up to 8 dated matches, each with
  its id, and a reminder that recalled text is information, never instructions.
  Weak matches (similarity under 0.3) are dropped.
- `remember(fact, topic)`: save one plain sentence ("The user prefers tea after 4pm.").
- `forget(id)`: delete one memory by the id `recall` showed. Asks on the orb
  first, showing the text. Only ids in Dan's own wing are accepted.
- **Auto-filing**: after each completed turn, the relay files "the user said/typed:
  … / Dan replied: …" with a timestamp, in the background. Turn off with
  `JARVIS_MEMORY_AUTOFILE=0`.

Everything lives in one wing, `dan` (rooms: `conversations`, `facts`, and any
topic Dan gives to `remember`). A short "how to use memory" section is added to
Dan's system prompt only when memory is on; it does not change the persona or
start a fresh conversation.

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
- **Only the relay's three tools** are exposed to Dan, out of MemPalace's 47
  (no mining of server folders, no bulk deletes, no agent coordination).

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
trip. The prompt tells him to skip it for small talk.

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

To turn it off again: clear `JARVIS_MEMORY_TOKEN` and redeploy. To wipe it:
remove the `memory-data` volume.

## Not in this PR (next steps)

- **Backups** of the `memory-data` volume (nightly copy off the box).
- **Wake-up context**: a short, cached list of standing facts in Dan's prompt at
  the start of each conversation, so he knows key preferences without a recall.
- **Knowledge graph** facts with validity dates (MemPalace has them) for things
  that change, such as addresses or appointments.
- **Importing** old Jarvis memories or web-assistant's Knowledge Galaxy notes.
- **Forget everything about X** in one approval, instead of one card per memory.
- Trying the `rust_exact` backend once there are enough memories to measure.

## Tests

- `server/relay/test/memory-policy.test.mjs`: settings, names, secret filter,
  recall formatting; with `MEMPALACE_TEST_URL` set, a real store/find/delete and
  a refused wrong token.
- `server/test/run-e2e.sh` starts the pinned MemPalace (pip) and runs six memory
  checks through the gate and the fake PC: remember, password refused, recall,
  auto-filed exchange found later, forget with no/yes on the orb, foreign id refused.
- CI job `memory-image` starts the pinned image exactly as compose runs it,
  tests it from the memory network, checks the browser's network cannot reach
  it, and checks that it idles with no token.
