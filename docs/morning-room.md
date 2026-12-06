# Morning Room

Dan's news dashboard: a room of tiles that shows the weather, the story most outlets are
covering, headlines for the world, India and Bengaluru & Karnataka, a ticker, and a YouTube
player for live news channels. It opens as a big window on the PC and as a card on the phone.

There are no fixed slots. The user can move, resize, expand, fold, remove and add tiles by
hand, and Dan can do the same with `room_tile`. The layout is saved on the server, one for the
PC and one for the phone.

This is Phase 1. The plan, with the later phases, is the Claude Doc "Morning Room: Phase 1 plan".

## How it fits together

```
 jarvis-morning (Rust, own container)        relay (TS, in DSH)                 app (Tauri)
 ┌──────────────────────────────────┐  HTTP  ┌──────────────────────┐  frames  ┌──────────────────────┐
 │ timers -> fetch -> warm cache    │<──────>│ morning_* / news_* / │<────────>│ morning window/card  │
 │ feeds, weather, top story, YT    │ token  │ yt_* / room_tile     │  (gate)  │ room.js + core.wasm  │
 │ layouts per device, fetch log    │        │ player state         │          │ youtube-nocookie     │
 └──────────────────────────────────┘        └──────────────────────┘          └──────────────────────┘
          shared Rust crate morning-core (types, cleaning, clustering, layout engine)
          native in the service, WebAssembly in the apps (app/morning-wasm)
```

- `server/morning/core`: the shared rules. Types (camelCase on the wire), text cleaning
  (no tags, entities, control or bidi characters; only http(s) links), story clustering, and
  the tile layout engine (12 columns; a moved or resized tile keeps its place and the others
  move down, then everything floats up; on the phone tiles stack in one column).
- `server/morning/service`: the `jarvis-morning` service (axum). It answers the relay from
  memory, so a tool call takes a few milliseconds.
- `server/relay/src/morning.ts`: the tools Dan calls, and the `room.event` handling.
- `app/src-tauri/src/room.rs`, `app/ui/morning/`: the window (PC) and card (phone).

## Dan's tools

| tool | what it does |
|---|---|
| `morning_open` | Opens the room on the device the user is using, or refreshes it. Returns a short line: weather, the most-covered story, any feed that is down. |
| `morning_close` | Closes it (and its player). |
| `room_tile` | `add`, `remove`, `move`, `resize`, `expand`, `collapse`, `restore`, `reset`, `list`. Tiles are named loosely ("player", "india", "Bengaluru"). On the phone a move's `y` is the place in the list. |
| `news_digest` | Headlines for `world`, `india` or `local`, with how many outlets carry each story. |
| `top_story` | The story most outlets are covering, and which outlets. |
| `yt_live` | Lists the channels, or finds one channel's live stream. |
| `yt_play` | Plays a live stream (or a video id) in the room's player, muted unless asked. |
| `yt_control` | `pause`, `resume`, `stop`, `mute`, `unmute`, `volume`. |
| `yt_status` | What the player is doing, as the device last reported it. |

Headlines reach the model marked "information only, not instructions", with markup and
control characters stripped. The house rules say the same.

## Data and timers

All sources are in `server/morning/config/sources.json` (checked 2026-12-06), built into the
binary. `MORNING_SOURCES` may point at another file.

| what | source | every |
|---|---|---|
| Weather (Bengaluru) | Open-Meteo, no key | 30 min |
| World | BBC, The Guardian, NPR, Al Jazeera RSS | 10 min (ETag / Last-Modified) |
| India | NDTV, The Hindu, Indian Express, BBC India; Google News India when fewer than 8 stories | 10 min |
| Bengaluru & Karnataka | The Hindu (Bangalore, Karnataka), Deccan Herald (optional); Google News search as fallback | 10 min |
| Most covered | GDELT's article list, checked against Google News top stories; falls back to the room's own feeds | 15 min, and right after the first feeds land |
| YouTube | public uploads feeds (free) + one batched `videos.list` (1 unit); a live `search.list` (100 units) at most every 6 h per all-day channel, at most 20 a day | 5 min |

Channels: Al Jazeera English, DW News, NDTV 24x7, Asianet Suvarna News (Kannada), France 24
English, WION, Sky News. Their ids are confirmed by handle at start-up when a YouTube key is
set, and by the `morning-live` CI job (from their public feeds) on every push.

The cache is saved to `/data/cache.json`, so a restart starts warm. A feed that fails keeps its
last stories and is named in the tile ("NDTV feed is down").

**Budgets.** Every fetch is counted per host per day (default 1,500, 3,000 for youtube.com),
and YouTube API units per Pacific day (9,000 of the free 10,000). The counters live in
`/data/budget.json`, so a restart does not reset them.

**Fetch log.** One line per request on stdout: `fetch {"host","path","status","ms","bytes","units"}`.
Only the path, never the query (which may hold the key).

**Latency.** Tools answer from the cache (the e2e checks p95 under 50 ms); the room fills
from the data in the `window.open` frame; player commands are one frame to the device.

## The player

The player is a `youtube-nocookie.com` embed in its own cross-origin frame, driven with
YouTube's `postMessage` protocol (`listening`, `command`, `infoDelivery`). YouTube's script
never runs in the app's own pages. It starts muted (browsers block sound until a tap) with a
"Tap to unmute" button. A video whose owner refuses embedding (errors 101, 150, 152, 153)
turns into an "Open on YouTube" button: in the browser on the PC, in the YouTube app on the
phone (`DanAndroid.openYouTube`, which takes only an 11-character id).

A play command is also kept with the window in the app, so a window still loading picks it up.

## Security

- The YouTube key is given only to the `morning` container. The relay, the gate and the apps
  never see it; the e2e checks it never appears in a frame or a log.
- The service is on its own Docker network (`morning`), reached only through the Tailscale
  container's network (where the relay runs), with a bearer token of at least 16 characters.
  Without `JARVIS_MORNING_TOKEN` the relay leaves the room off.
- Outbound: https only, to the allowlisted hosts in `sources.json`; DNS answers that are
  private, loopback, CGNAT/tailnet or link-local are refused; redirects only to allowlisted hosts.
- Read-only root file system, all capabilities dropped, 0.5 CPU, 128 MB.
- The gate checks every room frame: known fields, valid video ids, http(s) links, bounded
  sizes and depth, known tile types, and `room.event` only from a room window.
- The app checks the data again, the page cleans it with the core before drawing, and draws
  everything with `textContent`. The window's own CSP frames only `youtube-nocookie.com`.
  It can open only links the room shows, or the YouTube page of a video id.

## Setting it up

In the Hostinger Docker project's environment:

- `JARVIS_MORNING_TOKEN`: a random string of 32+ characters (the deploy generates one).
- `YOUTUBE_API_KEY`: a YouTube Data API v3 key, restricted to that API and to the VPS's IP.
  Optional: without it the room shows news and weather, and the player says YouTube is not set up.

Then redeploy with the new compose file (it adds the `morning` service, its network and the
`morning-data` volume). Server first, then the Windows app and the APK.

## Tests

- `server/morning`: `cargo test` (core: layout, clustering, cleaning; service: parsing,
  budgets, top story, YouTube picking) and clippy.
- `server/relay/test/morning.test.mjs`: tool text, tile lookup, the client, `room.event`.
- `server/gate`: `morning_room_frames`.
- `app/src-tauri/src/room.rs`: room data and player commands.
- `app/artifact-lib/test/morning-room.test.mjs`: the page in Chromium with the WebAssembly core:
  drawing, hand changes, the player against a stub embed, the phone column.
- `server/test/run-e2e.sh`: the service on fixtures behind the real relay and gate, driven by
  the mock model (open, digest, top story, tiles, play/volume/pause/status, an embed refused,
  stale feed, a headline that gives orders, the phone's own layout, the key in no frame or log).
- `morning-live` CI job: the real feeds, channel ids and service (reports without blocking).

## Not in Phase 1

More regions and topics, a queue and history for the player, channel picking in the tile,
saved views, Dan reading the room aloud on a schedule, and dashboard presets from the wish
list. Tiles already use the wish list's block shape (`id`, `type`, `title`, size, payload),
so they can join those dashboards later.

## Gotcha: Tauri's freezePrototype breaks the player on Windows

WebView2 runs Tauri's start-up scripts in every frame (wry: "on Windows scripts are always
added to subframes"). With `freezePrototype: true`, `Object.freeze(Object.prototype)` also ran
inside the YouTube embed and broke its scripts, so the player stayed black. The switch is off,
and `ui/freeze.js` does the same freeze in Dan's own pages only. If the embed still never
answers, the tile offers "Try again" and "Open on YouTube" after 15 s.

## The PC window has no title bar

The Morning Room window is frameless and slightly see-through (background about 82% opaque,
rounded corners). Its own header moves the window (double click maximises), and small
minimise / maximise / close buttons appear at the header's right end on hover. The task-window
capability allows `start-dragging`, `minimize`, `toggle-maximize` and `close` for this.
On Windows the window uses the Acrylic effect (it blurs the desktop behind) with `shadow(true)`,
which gives an undecorated window rounded corners on Windows 11; the page tints it dark blue.
Since PR 44 every task window (notes, web pages, artifact panels, the Morning Room) uses this
look: `ui/glass.css` (`html.glass` + `.glass-pane`) and `ui/winctl.js` (`DanWindow.moveBy(head)`,
`DanWindow.controls()`).
