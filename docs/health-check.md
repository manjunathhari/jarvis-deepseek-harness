# health_check

One read-only tool for Dan. It checks the whole setup in parallel and answers with one checklist, so he does not make separate diagnostic calls. Dan only.

```
health_check(scope?, timeout_s?)
```

- `scope`: `all` (default), `pc`, `phone`, `room`, `alfred`, `jeeves`, `memory`, `helpers`, `web`, `video`, `voice` or `relay`.
- `timeout_s`: 1 to 10 seconds per check (default 5). A check that does not answer is a `fail`; the others are not held up.

The reply starts with a summary (`Health: 1 fail, 2 warn, 14 ok, 3 skipped.`), then what is not ok (worst first), then what is ok, one line each: `[status] id: detail (ms)`. The tool itself always succeeds; problems are in the list. Details are one line, at most 160 characters, and anything that looks like a secret is shown as `(detail withheld)`. No headline text is printed. A device's own refusal text is passed on (cleaned).

## What is checked

| id | what |
|---|---|
| `pc.link`, `phone.link` | device connected (PC missing = fail, phone missing = warn), with the round-trip time of the folder listing below |
| `pc.app`, `phone.app` | the app's own build from its `client.hello`: warn when it sends none (older than 10 Dec) or cannot show a window kind the server sends, naming the update; skipped when not connected or just connected |
| `pc.folder`, `phone.folder` | a read-only listing of the Dan folder, with the entry count; the device's own refusal is passed on. Waits at most `timeout_s` (a little less, so the folder check reports the slow device); the listing is given the check's abort signal and stops at once on a timeout. Each device writes one "Health check" line per run in its `.dan-audit.log` (the only trace the tool leaves, besides flushing the activity log's buffer when reading reply speeds) |
| `room.service` | the service's `/health`: feeds ok of total, weather present, YouTube key present (presence only, never the key), YouTube quota used of cap. Warn when no feed is ok or the quota is used up |
| `voice.turns` | the voice service (GET /turns): up with the live detector, threshold, min pause, hold below and turns heard since it started; down = fail |
| `room.headlines` | per scope (world, india, local): item count and age. An empty feed = fail; over 30 min or stale = warn |
| `room.top` | by the top story's `method`: `gdelt` or `gdelt+gnews` = ok (wider index reachable; warn if the cached story is stale); `feeds` = warn (worked out from the room's own feeds). `gdeltOnly` is not used: it is also true when GDELT is up and Google News disagrees |
| `room.channels` | channels from the service's cache (no quota): how many, which are live; warn if YouTube is off in the service |
| `room.open`, `room.player` | is the room open; the player's last state with muted, volume and live (the relay sets muted and volume itself when it plays or controls), *reported by the device, unverified* (warn if buffering or unstarted for over 15 s) |
| `alfred.worker`, `alfred.gate`, `alfred.jobs` | Alfred's `/health` endpoints and job counts; skipped when Alfred is off |
| `alfred.model` | one tiny model call through alfred-gate (`POST /model/probe`): ok names provider, model and time; a failure gives the provider's status and reason, e.g. `DeepSeek 401 invalid API key (gate settings): ...` |
| `jeeves.state`, `jeeves.next` | paused = warn; a failed last run = warn; skipped when Jeeves is off or his schedule is off |
| `memory.recall` | one read-only memory search; skipped when memory is off |
| `helpers.pool` | running and queued against the limits (warn only when both are full) |
| `web.search`, `web.weather` | one search result (may be answered from Lookout's cache, so it proves the tool, not always the network); weather for the default place (skipped without one, warn if only a stale cache) |
| `video.tools` | which of `video_probe`, `video_storyboard`, `video_subtitles`, `video_zoom` are registered, with the plugin version; fail names the missing tools and whether the plugin is not installed or installed but not loaded |
| `video.ytdlp`, `video.ffmpeg` | the programs Dan's video tools run ([video-tools.md](video-tools.md)): runs `yt-dlp --version` (at `DSH_YTDLP_PATH`, else PATH) and `ffmpeg -version` (at `FFMPEG_PATH`, else PATH) and shows the version and path. Missing while the video tools are loaded = fail; tools not loaded = warn. 8 s limit (yt-dlp is Python) |
| `video.cookies` | the YouTube `cookies.txt` (`JARVIS_YT_COOKIES` → `DSH_VIDEO_COOKIES`, [video-tools.md](video-tools.md#youtube-cookies)): counts youtube.com cookies and reads the sign-in cookies' expiry, never a value. None = warn; no sign-in cookie = warn; missing file, no youtube.com cookies or expired = fail |
| `relay.todo` | the to-do file is readable (fail if not), with open (overdue) and done counts; warn when an unreadable copy was set aside (`todo.json.corrupt-*`). Local file only |
| `relay.errors` | errors kept in the last 24 h (docs/errors.md): count, classes, the busiest one; warn when a class is new or anything was fatal, skipped when the error book is off |
| `relay.devices`, `relay.replies` | connected device names; first-word p50/p95 and failed turns over 24 h (warn when p95 is over 2 s) |

## Dropped on purpose

Plan v1 had a deep mode (a real YouTube lookup, a real web fetch) and a `helpers.roundtrip` check (start and stop a real helper). Both were cut at the user's request: the tool stays read-only, cheap and free of side effects.

## Not done yet

- **Live YouTube proof**: `room.channels` reads the service's cache, so it cannot tell that a live lookup would work right now. That needs a Morning endpoint that makes one (cheap, quota-counted) call; there is none.
- **Player state, verified**: `room.player` is what the device last reported. Asking the device to report now needs a new relay-to-room frame and a room-side answer.
- **Per-feed names**: `room.service` gives feeds ok of total only; the service's `/health` does not say which feeds failed.
- **Link latency of an idle link**: the round trip shown is the folder listing's, not a ping; there is no ping frame to the devices.

## Adding a check

Checks are `{id, scope, title, timeoutMs?, run(ctx) -> {status, detail}}` (`server/relay/src/health.ts`). `ctx` has `signal` (aborted on timeout), `timeoutMs` (this check's limit), `now()` and `memo(key, fn)` for a round trip several checks share. Add standard ones in `buildChecks`, or pass `extra: () => HealthCheck[]` to `registerHealthTool` from `index.ts`. The id's first part (`room.` in `room.top`) is its scope; a new scope must also be added to `SCOPES` (the tool's `scope` list).

Tests: `server/relay/test/health.test.mjs`.
