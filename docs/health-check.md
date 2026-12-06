# health_check

One read-only tool for Dan. It checks the whole setup in parallel and answers with one checklist, so he does not make separate diagnostic calls. Dan only.

```
health_check(scope?, timeout_s?)
```

- `scope`: `all` (default), `pc`, `phone`, `room`, `alfred`, `jeeves`, `memory`, `helpers`, `web` or `relay`.
- `timeout_s`: 1 to 10 seconds per check (default 5). A check that does not answer is a `fail`; the others are not held up.

The reply starts with a summary (`Health: 1 fail, 2 warn, 14 ok, 3 skipped.`), then what is not ok (worst first), then what is ok, one line each: `[status] id: detail (ms)`. The tool itself always succeeds; problems are in the list. Details are one line, at most 160 characters, and anything that looks like a secret is shown as `(detail withheld)`. No headline text is printed. A device's own refusal text is passed on (cleaned).

## What is checked

| id | what |
|---|---|
| `pc.link`, `phone.link` | device connected (PC missing = fail, phone missing = warn) |
| `pc.folder`, `phone.folder` | a read-only listing of the Dan folder; the device's own refusal is passed on. Waits at most 5 s; each device writes one "Health check" line per run in its `.dan-audit.log` (the only trace the tool leaves, besides flushing the activity log's buffer when reading reply speeds) |
| `room.service`, `room.headlines`, `room.top`, `room.channels` | Morning Room service, headline age (warn over 30 min or stale), top story (feeds only = warn), channels from the cache (no quota) |
| `room.open`, `room.player` | is the room open; the player's last state, *reported by the device, unverified* (warn if buffering or unstarted for over 15 s) |
| `alfred.worker`, `alfred.gate`, `alfred.jobs` | Alfred's `/health` endpoints and job counts; skipped when Alfred is off |
| `jeeves.state`, `jeeves.next` | paused = warn; a failed last run = warn; skipped when Jeeves is off or his schedule is off |
| `memory.recall` | one read-only memory search; skipped when memory is off |
| `helpers.pool` | running and queued against the limits (warn only when both are full) |
| `web.search`, `web.weather` | one search result (may be answered from Lookout's cache, so it proves the tool, not always the network); weather for the default place (skipped without one, warn if only a stale cache) |
| `relay.devices`, `relay.replies` | connected device names; first-word p50/p95 and failed turns over 24 h (warn when p95 is over 2 s) |

## Adding a check

Checks are `{id, scope, title, timeoutMs?, run(ctx) -> {status, detail}}` (`server/relay/src/health.ts`). `ctx` has `signal` (aborted on timeout), `now()` and `memo(key, fn)` for a round trip several checks share. Add standard ones in `buildChecks`, or pass `extra: () => HealthCheck[]` to `registerHealthTool` from `index.ts`. The id's first part (`room.` in `room.top`) is its scope; a new scope must also be added to `SCOPES` (the tool's `scope` list).

Tests: `server/relay/test/health.test.mjs`.
