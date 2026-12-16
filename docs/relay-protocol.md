# Jarvis relay protocol (v1)

The Jarvis app on the PC talks to the brain on the server over **one WebSocket**.
The PC connects to **jarvis-gate** (Rust), the only thing on the server that
listens on the tailnet. The gate checks who is calling, validates every frame
in both directions, rate-limits requests and enforces single-use approvals,
then passes frames unchanged to the `jarvis-relay` plugin inside the DeepSeek
Harness (DSH) host process on localhost. The plugin can stream text, cancel a
turn and answer approvals directly (DSH's own `sdk` profile can do none of
these over stdio).

```
PC: Jarvis app ──WebSocket (Tailscale)──▶ jarvis-gate :8790 (Rust)
                                              │ localhost only
                                              ▼
                                         DSH host process
                                           ├─ jarvis-relay plugin :8791 (this protocol)
                                           ├─ window tools
                                           └─ DSH web UI :3080 (admin screen, via tailscale serve)
```

## Connection

- URL: `ws://<server tailscale name>:8790/v1` (Tailscale encrypts the link).
- Header: `Authorization: Bearer <device token>`. The gate's
  `JARVIS_DEVICE_TOKENS` lists them (`name:token,name2:token2`, 24+ characters
  each). A wrong token is refused with HTTP 401 before the socket opens.
- Second check: when `JARVIS_TAILSCALE_SOCKET` is set, the gate asks the local
  Tailscale daemon who owns the calling address (`whois`) and refuses anyone
  not in `JARVIS_ALLOWED_LOGINS`.
- The gate reaches the relay with its own secret (`JARVIS_UPSTREAM_TOKEN` on
  the gate, listed as `gate:<secret>` in the relay's `JARVIS_DEVICE_TOKENS`).
- Several devices at once (the PC and a phone), all in the one Dan conversation.
  A new connection from the same device replaces that device's old one. The gate
  tells the relay which device is behind each link (`x-jarvis-device` header).
  Device names starting with `phone` (relay `JARVIS_PHONE_DEVICES`, comma list of
  prefixes) are phones. Device names are 1 to 64 letters, digits, `.`, `-`, `_`.
- A request's `turn.start`, `text`, `turn.end`, approval cards and the windows it
  opens go only to the device that sent the `say`. `settings` goes to every device.
  Desk commands (move, arrange, screens) never go to a phone: the tool answers with a
  calm "nothing to do" (not an error), so Dan does not retry.
- Each request reaches Dan with a device line in front, such as
  `[device: phone, portrait 412x915]` or `[device: pc]`. The phone adds an optional
  `screen: { width, height, orientation }` (CSS px, 1 to 20000; orientation `portrait` or
  `landscape`) to its `say` frames; the gate checks it and the relay drops odd values. With no request running, window tools use the PC.
- Both apps add `clock: { local: "2026-12-06 07:30", tz: "Asia/Kolkata" }` (local time to the
  minute, IANA zone) and `where` to each `say`. `where` is `{ mode: "off" }`,
  `{ mode: "set", city }` (a town typed in Settings, 1 to 80 characters), or
  `{ mode: "city" | "precise", lat, lon }` (rounded on the device to 0.1° or 0.001°). The relay
  names the town from its own offline list (`server/relay/data/places.tsv.gz`, GeoNames CC BY 4.0)
  and puts only that in the device line, e.g.
  `[device: phone, portrait 412x915, local: 2026-12-06 07:30, tz: Asia/Kolkata, loc: Bengaluru, IN (approx)]`.
  Coordinates are never logged, stored or shown to Dan: "precise" only names the nearest place
  ("near Indiranagar, IN") instead of the nearest big town. No `where` or `off` gives `loc: unknown`.
- Both sides send `ping` every 15 s; the server drops a socket silent for 45 s.

Every frame is one JSON object with `"v": 1` and a `"type"`.

## PC → server

| type | fields | meaning |
|---|---|---|
| `say` | `requestId`, `text`, `sentAt`, `via?` (`voice` \| `text`), `screen?`, `clock?`, `where?`, `files?` | A typed or spoken request. Starts a turn. `via` picks the brain model (see Brain settings); missing means `text`. `screen` is the phone's screen (see above). `files` names 1 to 10 files already sent with `upload.*` ([uploads.md](uploads.md)); with files, `text` may be empty. |
| `upload.start`, `upload.chunk`, `upload.cancel` | `uploadId`, ... | A file from the message box, sent before the `say` that names it ([uploads.md](uploads.md)). |
| `settings.set` | `voiceModel?`, `textModel?`, `persona?` | Change the brain settings. An empty `persona` means back to the default. Answered with `settings` (and `error` code `BAD_SETTINGS` if refused). |
| `cancel` | `requestId` | Stop the turn now (talk-over, Esc, "stop"). |
| `approval.answer` | `approvalId`, `outcome` (`allowed-once` \| `rejected`) | The user's answer on the orb's approval card. |
| `window.ack` | `windowId`, `ok`, `error?` | The PC opened, updated or closed the window. |
| `notify.ack` | `id` | The phone app showed this `notify` (or its card is on screen); the relay stops holding it for a resend ([notifications.md](notifications.md)). Accepted only from a phone. |
| `phone.control` | `on`, `apps` (on: 1 to 40 names, ≤ 60 chars) or `reason` (off, ≤ 200) | Dan's hands on the phone ([phone-hands.md](phone-hands.md)): the accessibility helper is on with these apps in "Dan's apps", or off (switched off in Android, stopped from the bar, folder empty). Sent again on every change and every new link. Accepted only from a phone. |
| `phone.result` | `requestId`, `ok`, `text?` (ok) or `error` (not ok, a short code such as `LOCKED`, `NOT_IN_FOLDER`) | Answer to a `phone.call`. Accepted only from a phone. |
| `client.hello` | `platform`, `build`, `commit`, `windowKinds` (≤ 16), `notifyKinds` (optional, ≤ 16) | Sent by the app once per link, after `ready`: which build it is (CI's run number and commit; `local` and `unknown` for a hand build) and which window kinds it shows (phone: as cards) and notification kinds it handles. Short names only (letters, digits, `._-`). Read by Sightglass's `ui` question ([sightglass.md](sightglass.md)). |
| `window.closed` | `windowId` | The user closed a window by hand. |
| `desk.result` | `requestId`, `ok`, `error?`, `data?` | Answer to a `desk.command`. `data` is an object (see below). |
| `fs.result` | `requestId`, `ok`, `error?`, `data?` | Answer to an `fs.command` (Dan's folder). Only accepted from the device the command went to. |
| `ping` | `at` | Keep-alive. |
| `history.get` | `afterSeq?`, `limit?` (1–300, default 200), `conversationId?` | The chat lines (all devices') after `afterSeq` (the last line it has), or its newest `limit` lines. Answered with `history`. The apps send it after every `ready` (see [Chat history](#chat-history)). With `conversationId` (the conversation the device shows) unlike the current one, the answer is the current conversation whole, with `reset`. |
| `tray.do` | `action` (`get`, `new`, `open`, `rename`, `delete`, `restore`, `show`, `search`, `month`, `gap`, `pin`, `unpin`, `archive`, `unarchive`, `archived`, `topic`, `topics`, `star`, `unstar`), `conversationId?` (open, rename, pin, unpin, archive, unarchive, topic), `artifactId?` (delete, restore, show, star, unstar), `topic?` (topic: one of the list, `''` clears), `topics?` (topics: 1 to 12 names of up to 24 characters), `title?` (rename, at most 40 kept), `query?` (search, up to 200 characters; empty = newest), `kind?` (search: document, diagram, picture, app, code, note), `month?` (`YYYY-MM`), `hours?` (gap: 0, 1, 3, 6, 12) | The artefact tray ([conversations.md](conversations.md)): only a user's tap sends it. Answered with `tray` (to every device when something changed); `show` opens the artefact on this device at its latest version; `search` is answered with `tray.found`, `month` with `tray.month`, `archived` with `tray.archived`. |
| `rail.open` | `panel` (`morning` or `jeeves`) | The quick-access rail ([quick-rail.md](quick-rail.md)): the user tapped Morning Room or Jeeves. The relay opens the room or the latest brief on this device and answers `rail.opened`. There is no `board` or `errors`: the server never opens those. |
| `voice.state` | `asleep`, `voice` (`on`/`off`), `since?`, `until?` (ms), `by?` (`phrase`, `wake-phrase`, `button`, `dan`, `timer`, `start`, `voice-off`), `requestId?` | Sleep and wake ([voice-sleep.md](voice-sleep.md)): the device's listening changed, or it answers a `voice.listen` (same `requestId`). The relay keeps the last one per device for health; nothing else. |
| `errors.report` | `entries` (1–20 of `{ id, at, severity, kind, message, detail?, version? }`) | Errors the device kept (a panic, a page error, a refused link, a long outage), sent after `ready` and in quiet moments. `severity` is debug, info, warn, error or fatal; `kind` a short dotted name; `message` up to 400 characters, `detail` up to 1,000. The relay keeps them and answers `errors.ack`; see [errors.md](errors.md). |
| `helper.cancel` | `helperId` (`h1`, `h2`... or `all`) | Stop one of Dan's helpers from its badge ([helpers.md](helpers.md)). |
| `jeeves.set` | `meetingTime?` (`HH:MM`), `budgetMinutes?` (2–60), `budgetUsd?` (0.05–20), `topics?` (`{models, harness, voice, memory, safety}` booleans), `scorecardDay?` (0 Sunday – 6), `paused?`, `timeZone?` (`auto` or an IANA name) | Change Jeeves's settings from the orb ([jeeves.md](jeeves.md)). Answered with `jeeves`; refused with `error` code `BAD_SETTINGS`. The gate checks every field. |
| `reminders.set` | `quietStart?`, `quietEnd?` (`HH:MM`), `device?` (`auto` \| `pc` \| `phone`), `mode?` (`speak` \| `show`) | Change the reminder settings ([reminders.md](reminders.md)). Answered with `reminders`; refused with `error` code `BAD_SETTINGS`. The gate checks every field. |
| `morning.set` | `time?` (`HH:MM`), `days?` (0 Sunday – 6), `length?` (3, 5, 10), `mode?` (`speak` \| `quiet` \| `off`), `device?` (`auto` \| `pc` \| `phone`), `removeChannel?` (a channel key) | Change when the morning review runs on its own ([morning-room.md](morning-room.md)). `removeChannel` takes a saved channel off (or hides a built-in). Answered with `morning`; refused with `error` code `BAD_SETTINGS`. The gate checks every field. |
| `spoken` | `requestId` | The device's voice finished reading a line of the morning review (a turn of origin `room`): every piece made and played. The relay then reads the next line. Only `room-...` requests are sent. |
| `room.event` | `windowId`, `event` (`ready` \| `player` \| `layout` \| `review` \| `play` \| `tiles`), `player?` (`t-player`, `t-player-2` or `t-player-3`; none means the first), `action?`, `state?`, `videoId?`, `title?`, `channel?`, `volume?`, `muted?`, `live?`, `error?`, `layout?`, `out?`, `band?` | From a Morning Room window ([morning-room.md](morning-room.md)): it is drawn, what its player is doing (`state` one of `idle`, `unstarted`, `playing`, `paused`, `buffering`, `cued`, `ended`, `error`; `error` a YouTube player code), or the tiles the user arranged by hand (`layout` = `{ tiles: [{ id, type, title?, scope?, x, y, w, h, state? }] }`, at most 24, types `weather`, `top-story`, `headlines`, `ticker`, `player`, `search`). `play` is a tap on a search result (`videoId`) or a channel chip (`channel`, a key); it needs one of them. `review` is a button on the morning review's bar: `action` one of `next`, `back`, `stop`, `more`, `play`, `start`, `pause`, `resume` (only a review event carries an action). `tiles` (PC app, after every change): `out` = the tile ids out in their own windows, `band` = every tile is out and the room is a small band (only a tiles event carries them). Accepted only from the device that has that room open. |

## Server → PC

| type | fields | meaning |
|---|---|---|
| `ready` | `relayVersion`, `dshVersion`, `sessionId`, `model` | Sent once after connect. |
| `upload.done` | `uploadId`, `ok`, `error?`, `kind?`, `docId?` | The server kept (or refused) a file ([uploads.md](uploads.md)). |
| `turn.start` | `requestId`, `origin?` | The brain accepted the request. `origin: "helper"` marks a turn the device did not ask for: Dan speaking up because a helper finished ([helpers.md](helpers.md)); show and speak it like a reply. A `say` during such a turn stops it and is answered next. `origin: "room"` is a line of the morning review: speak it, but do not show it in the chat (the room's review bar shows it); when its sound has played, answer with `spoken`. |
| `text` | `requestId`, `delta` | Streamed words of the reply, in order. |
| `turn.end` | `requestId`, `status` (`completed` \| `cancelled` \| `failed`), `error?`, `timings` | The turn is over. |
| `approval.request` | `approvalId`, `toolName`, `reason`, `expiresAt`, `action?`, `helperId?` | Show the approval card. One card waits on the running reply at a time (a helper's card waits for the one before it); cards kept for later, when the user talked about something else, stay up beside it and stay answerable ([approval-cards.md](approval-cards.md)). The apps list them oldest first, numbered as the relay numbers them. `helperId` marks a card a helper raised; its `reason` starts "Helper h1 (files) wants to...". `action` (`{ op, path, dst?, content? }`, op one of `write`, `append`, `move`, `copy`, `delete`, `mkdir`) marks a change in Dan's folder: it always goes to the device that holds the folder (the PC, or the phone for its own folder), which keeps its own copy and shows its own summary on the card. A card that is not a file change is also mirrored to a connected phone, so a card waiting on the PC reaches a user who walked away; either device may answer it, and `approval.closed` goes to both. |
| `approval.closed` | `approvalId`, `outcome` | The question was answered, expired or withdrawn. |
| `window.open` | `windowId`, `kind`, `title`, `content`, `style?`, `url?`, `image?`, `artifact?` | Open a task window. `kind` is `note` (plain text), `morning` (the Morning Room: `room` carries its data, see [morning-room.md](morning-room.md); its fields are `layout`, `view`, `weather`, `top`, `feeds`, `ticker`, `channels`, `youtube`, `search` (the device's last YouTube search, or null), `quota` (`{ units, cap, searches, searchCap }`, today's YouTube use, or null) and `asOf`. The gate allows exactly these; the app keeps them, refuses a known one of the wrong type, and ignores (and logs once) one it doesn't know yet. If an older app still refuses a room, the relay resends only the fields every app knows), `artifact` (the artifact panel: `artifact` = `{ artifactId, type, version, language?, older? }`, see [artifacts.md](artifacts.md)) or `web` (a page from Dan's browser: `url` is an http(s) address shown as text, `image` a `data:image/jpeg` or `data:image/png` base64 screenshot of at most 1.5 MB). `style` = `{ fontSize?, monospace?, wrap? }`. The gate refuses other kinds, other image types and non-http addresses; frames from the brain may be up to 2 MB. |
| `window.update` | `windowId`, `title?`, `content?`, `style?`, `artifact?`, `room?` | Change an open window. For an artifact, `content` is a new version and `artifact` = `{ version }`. For a Morning Room, `room` holds the parts of its data that changed (often just `layout`). |
| `room.cmd` | `windowId`, `action`, `player?`, `videoId?`, `title?`, `channel?`, `live?`, `volume?`, `muted?`, `tile?`, `item?`, `label?`, `step?`, `total?` | A command for a Morning Room window. `player` names one of its players (`t-player`, `t-player-2`, `t-player-3`); none means the first. Player: `play` (needs `videoId`; `muted` defaults to true), `cue` (needs `videoId`: show it ready, start on a tap), `pause`, `resume`, `stop`, `mute`, `unmute`, `volume` (0 to 100), or `offer` (a video its owner allows only on YouTube: show an "Open on YouTube" button). Morning review: `focus` (light up tile `tile`, and its headline number `item`), `review` (show the review bar: `label`, `step` of `total`, and the line being read in `title`, as text), `review_end` (hide the bar and the light). Windows (PC): `popout` (tile `tile` into its own window), `popout_all` (every tile out; the room becomes a band), `gather` (tile `tile` back, or every tile); the app answers with a `tiles` room.event. The gate checks the action, the 11-character video id, the tile id and the ranges. |
| `desk.command` | `requestId`, `op`, `args` | Window manager: act on Jarvis's own windows (see below). |
| `fs.command` | `requestId`, `op`, `args`, `approvalId?`, `actor?` | Dan's folder on the PC ([pc-folder.md](pc-folder.md)). `op`: `list`, `read`, `search`, `info` (no approval), or a change, which must carry the `approvalId` of the card the user approved on the PC for exactly that action. The gate drops other ops; the PC checks every path, approval and limit itself. Goes to the PC, or to the phone when the tool's `target` is `phone` (the phone app's private Dan folder). `actor` ("Helper h1 (files)") is set when a helper sent it; the device writes it as `by` in `.dan-audit.log`. The `sync_*` ops (`sync_manifest`, `sync_get`, `sync_put`, `sync_mkdir`, `sync_delete`, `sync_rename`, `sync_base`) are the relay's own sync between the two folders ([pc-folder.md](pc-folder.md#sync-between-the-pc-and-the-phone)); they never carry `approvalId` or `actor`, and a device runs them only with its own sync switch on. |
| `window.close` | `windowId` | Close a window. |
| `busy` | `requestId` | A turn is already running and the request was refused: only when steering is off (`JARVIS_STEER=0`), the running reply is a helper's announcement, or it has been silent for `JARVIS_STEER_QUIET_MS` (45 s). Otherwise the message joins the running reply and takes it over: the old request ends (`turn.end` completed) and the reply carries on under the new one (docs/steering.md). Exceptions (`server/relay/src/turn-guard.ts`): a `say` of just "stop" / "cancel" (from any device) ends the running turn and gets a short `Stopped.` reply; a request that comes after the running turn has been silent for `JARVIS_TURN_STALE_MS` (default 5 min) replaces it. A turn silent for `JARVIS_TURN_LIMIT_MS` (default 15 min, not counting an open approval card) is stopped by a watchdog; if it will not stop within `JARVIS_TURN_GRACE_MS` (15 s) it is dropped with a failed `turn.end`. |
| `error` | `code`, `message`, `requestId?` | Protocol or server problem. |
| `pong` | `at` | Reply to `ping`. |
| `settings` | `voiceModel`, `textModel`, `persona`, `personaIsDefault`, `models` (`[{ id, label }]`) | The brain settings. Sent after `ready` and after every change (from Settings or by voice). |
| `jeeves` | `meetingTime`, `budgetMinutes`, `budgetUsd`, `topics`, `scorecardDay`, `paused`, `timeZone`, `zone` (the zone in use), `next?`, `last?` | Jeeves's settings and schedule for the orb's Settings panel. Sent after `ready` and on every change. |
| `morning` | `time`, `days`, `length`, `mode`, `device`, `zone`, `next?`, `active`, `channels?` | The morning review's schedule for the Settings panel, whether a review is running, and the channel list (`[{key, name, mine}]`) for removing channels. Sent after `ready` and on every change. |
| `reminders` | `quietStart`, `quietEnd`, `device`, `mode`, `zone` | The reminder settings for the Settings panel. Sent after `ready` and on every change. |
| `reminder` | `items` (`[{ id, kind: "reminder" \| "todo", time, text, late? }]`, 1 to 10) | Reminders (or to-do items) that just came due, sent only to a phone, which raises an Android notification on its Reminders channel. The note window comes as a `window.open` (id `w-rem-...`) to the same device. The gate allows only these fields: plain text up to 300 characters, `HH:MM` times. |
| `notify` | `id`, `tag`, `kind` (`approval` \| `alfred` \| `jeeves` \| `helper` \| `error`), `title`, `lines` (1 to 10), `at`, `urgent` | One notification to a phone ([notifications.md](notifications.md)): an approval card waiting, Alfred needing the user, Jeeves's brief, a helper with a result, a new fatal error class. The phone raises a real Android notification on the "Dan needs you" channel (`approval`, `alfred`: sound) or the "Dan" channel (the rest). Sent only to phones, oldest first, and again until the phone answers `notify.ack`, when the relay's notification clock finds one that may go (quiet hours over, a phone connected). The gate allows only these fields: a title of at most 60 characters and 1 to 10 lines of plain text up to 300 characters each, with no newlines. |
| `phone.call` | `requestId`, `tool` (`apps` \| `look` \| `open` \| `tap` \| `type` \| `scroll` \| `back` \| `press`), `args` (`app` for look/open; `ref` 1-300 for tap/type/scroll/press; `text`, one line of 200, for type; `dir` up/down for scroll; `note`, one line of 160, for press) | One step of Dan's hands on the phone: list Dan's apps, read the screen of the app in front, bring a folder app to the front, (phase 2) tap, type, scroll or go back in it, never a final button, or (phase 3) press a book/order/pay/cancel button only on the user's yes in the phone's own box ([phone-hands.md](phone-hands.md)). Sent only to the phone that sent `phone.control` on; the gate allows 60 a minute per phone and no other tools or arguments. |
| `history` | `lines` (`[{ seq, id, who, text, at, device, status?, origin? }]`), `latestSeq`, `reset`, `pending` (`[{ kind: "reply", requestId, text }`, or `{ kind: "alfred", id, text }]`) | Answer to `history.get`, or pushed when another device adds lines: the chat lines in order, the newest number on the server, `reset` when the device's `afterSeq` was beyond it, and what is still waiting (Dan's reply still being written for this device; Alfred questions and plans waiting for the user). An approval card still open is not listed here: the card itself is sent again. `conversationId`: the current conversation, so a device showing another one starts over. |
| `tray` | `conversation` (`{ id, title, created }`), `artifacts` (`[{ artifactId, title, type, kind, version, versions, created, updated, parentId?, deletedAt?, requestId?, request?, updatedBy?, starred? }]`), `conversations` (`[{ id, title, created, updated, count, source?, topic? }]`, the newest 300, not pinned or archived), `older` (`[{ month, count }]`, months only counted), `gapHours`, `topic?` (the current conversation's), `topics` (the user's list), `pinned` (conversations, `pinned: true`), `archivedCount` | The current conversation's tray and the earlier conversations, newest first. Titles, kinds, versions and times only, never content; `requestId` / `updatedBy` name the chat turns that made / changed an artefact, `request` is that turn's words shortened to 80 characters. Sent on connect and whenever the tray changes. |
| `tray.found` | `query`, `kind?`, `artifacts` (`[{ artifactId, title, type, kind, version, updated, conversationId?, conversationTitle?, snippet?, deletedAt? }]`, up to 120), `conversations` (`[{ id, title, updated, count, source?, current? }]`, up to 25), `lines` (`[{ conversationId, conversationTitle, lineId, who, at, snippet }]`, up to 25), `counts` (live artefacts per kind) | The answer to a tray search, to the device that asked. Snippets are plain one-line text of up to 300 characters. |
| `tray.month` | `month` (`YYYY-MM`), `conversations` (as in `tray`, up to 500) | One month of earlier conversations that `tray` only counted. |
| `tray.archived` | `conversations` (as in `tray`, each `archived: true`, up to 500) | The Archive: conversations untouched for 90 days or archived by hand, asked for when the user opens the fold. |
| `rail` | `board?` (Sightglass's address), `errors?` (the Errors panel's address), `errorClasses` (up to 99 class keys first seen in the last 14 days, newest first), `jeeves?` (`{ undecided, brief }`) | The quick-access rail's addresses and badges ([quick-rail.md](quick-rail.md)). Addresses are http(s) with URL-safe characters only. Sent on connect, after an error report, and every 20 s when it changed. The app keeps `errors` and gives the page only `true`. |
| `rail.opened` | `panel`, `ok`, `windowId?`, `message?` | The answer to `rail.open`: the window it opened (already sent as `window.open` / `window.update`), or a short reason. |
| `voice.listen` | `requestId`, `action` (`sleep`/`wake`), `minutes?` (1-720, sleep only) | Dan's `voice_listen` tool asks the device to sleep or wake its listening; the device answers `voice.state`. |
| `hold` | `requestId`, `n` (1-10) | A holding line is due ([hold-line.md](hold-line.md)): a spoken request has run a chain of tools in silence. No words: the device picks one of its fixed lines and plays it only if the user still waits in silence. |
| `errors.ack` | `ids` | The error book kept these entries of an `errors.report` (new or already kept): the device may forget them. |
| `helpers` | `helpers` (`[{ id, role, task, state, note, elapsedS }]`) | Dan's helpers for the orb's badges: those queued or running, and those that ended in the last minute. Sent after `ready`, on every change (at most 4 a second) and every 5 s while one runs. |

### Chat history

The apps keep the chat between runs, so closing the app (or Android killing it, a reboot,
an update) does not empty it ([app/ui/chat-store.js](../app/ui/chat-store.js)):

- The relay writes each exchange it shows to `$DSH_HOME/jarvis-chat/chat.jsonl`
  (`JARVIS_CHAT_LOG`): the user's words when the turn starts, Dan's reply after `turn.end`,
  each with a rising `seq`, the device, the time, and `status` when the reply did not complete.
  Text is redacted with the activity log's patterns. The last 500 lines are kept. This is a
  display log only; Dan's memory is MemPalace and the DSH session.
- One chat for every device: `history.get` returns all lines, each with its `device`. Once a
  device has sent `history.get`, a line added on another device is pushed to it as a `history`
  frame (lines after the last one it got). `JARVIS_SHARED_CHAT=0` on the relay goes back to each
  device seeing only its own lines (PR 54) with no push.
- Line ids are `<requestId>:me` and `<requestId>:dan`, the ids the apps give the messages
  they show live, so merging never shows anything twice.
- After every `ready` the app sends `history.get` with the `seq` of the last line it has, so the
  phone's frequent reconnects cost one small frame. A `history` frame stays under 1.2 MB.
- The device keeps its last 200 messages in the webview's own storage (app-private on Android),
  redacted, no tokens or settings, and shows them before the server answers. Settings has
  "Clear chat on this phone" / "on this PC": it clears only that copy.
- A device that comes back on a new link takes over what was open for it: Dan's reply still
  being written (the rest streams to the new link, and `pending` carries the text so far),
  and an open approval card, which is sent again. A dropped link no longer withdraws the
  card; it stays until answered or until it expires (`JARVIS_APPROVAL_TIMEOUT_MS`).

### Brain settings

The orb's Settings panel shows a **Brain** section (one model for spoken
requests, one for typed) and **Dan's prompt** (the persona). They live on the
server, in `$DSH_HOME/jarvis-brain.json`, and apply from the next request
with no restart or redeploy:

- The model is chosen per turn with DSH's session model selection
  (`agent.model.select`), so a spoken request can go to Haiku while typed ones
  go to Sonnet. DSH tells the model in the history when the brain changed.
- The prompt replaces the persona for the Jarvis session only (the admin
  screen's own chats keep the profile's). Fixed house rules (windows, short
  spoken replies, `switch_brain`) are always added after it, so editing the
  prompt cannot break the windows.
- Models on offer: `JARVIS_MODEL_CHOICES` (comma-separated ids; empty means
  `DEFAULT_CHOICES` in `relay/src/brain.ts`), the Ollama models in
  `JARVIS_OLLAMA_MODELS`, and the default model (`JARVIS_MODEL`). An id may name
  its route, `provider/model` (for example `deepseek-official/deepseek-flash`);
  a choice whose key is not set is hidden. See [brain-models.md](brain-models.md). The relay refuses any other id; the gate only lets
  model-id characters through.
- By voice: "switch to Haiku", "use Opus for typing" make Dan call the
  `switch_brain` tool, which changes the same settings and sends `settings`
  to the PC.

### Window manager (`desk.command`)

`op` is one of `move`, `resize`, `snap`, `state`, `focus`, `arrange`, `list`,
`screens`; the gate drops any other. `args` mirror the brain's tools
(`move_window`, `resize_window`, `snap_window`, `set_window_state`,
`focus_window`, `arrange_windows`, `list_windows`, `get_screens`). A missing
`windowId`, or `"focused"`, means the Jarvis window in front.

- Coordinates are **logical pixels relative to the top-left of the monitor's
  work area** (the screen minus the taskbar), so 100%, 125% and 150% scaling
  give the same numbers. The app converts with each monitor's own scale.
- Rectangles are what you see: on Windows the app removes the invisible resize
  borders, so `top-right` is flush with the corner.
- The app never touches a window it did not create, and clamps every result
  into a monitor's work area (minimum 240x160).
- `data` carries `window` (one window), `windows` (list, arrange), or
  `screens`, plus `screenCount`. A window is `{ windowId, title, x, y, width,
  height, state, monitor, focused, alwaysOnTop }`; a screen is `{ index, name,
  primary, width, height, scalePercent, workArea }`.
- Unknown id: `ok: false`, `error: "no Jarvis window w-…"`. No PC: the relay
  answers "the PC is offline" itself.
- Quiet PC (J-14): if nothing (any frame, including the 15 s `ping`) has come
  from the PC for 30 s, the relay first sends a `list` and waits up to 3 s for
  any frame or its answer. If none comes it refuses at once with "the PC is
  connected but not answering: nothing heard from it for N s, and no answer to a
  quick check in 3 s ... The command was not sent". The command's own timeout
  starts only after that check, and a timeout names the device and its real
  wait ("the PC did not answer in time (X s; last heard from N s ago and its
  link is still open)"). `list` itself is never pre-checked. Every `window.open`
  the relay sends uses the same check and timeout wording: window commands through
  the bridge, the reminder note (a quiet device keeps the note waiting for the next
  try) and an artefact opened from the tray. The check is a `list` because the apps
  do not answer the server's pings (only the gate does).
- Old app (J-15): an app that sent `client.hello` reports its build; one that
  was sent `ready` over 10 s ago without a hello is reported as "does not report its
  build: it is older than 10 Dec (or its hello was not accepted)". A window kind
  missing from its hello is refused before sending. `health_check` shows this as
  `pc.app` / `phone.app`.

### Timings

`turn.end.timings` carries server-side milliseconds so the speed budget can be
checked from the first spike on:

- `received`: server clock when `say` arrived
- `firstText`: ms from `received` to the first `text` frame
- `total`: ms from `received` to `turn.end`

The app adds its own `sentAt` → first word on screen and writes both to its log.

## Rules the code enforces (not the model)

- **Every frame** is checked by the gate: known types only, no extra fields,
  size limits (64 KB frame, 8,000-character request), at most
  `JARVIS_SAYS_PER_MINUTE` requests a minute (default 30). Frames from the brain
  are checked against the list of server types too.
- **Approvals** are answered only from the orb, and only for an exact pending
  `approvalId` (up to 8 per link: the running reply's card and cards kept for later);
  the gate refuses any other answer before it reaches the brain. An answer is single-use; an unanswered question expires after
  `JARVIS_APPROVAL_TIMEOUT_MS` (default 60 s) and counts as `cancelled`.
  No PC connected means the relay passes the question on to the DSH web UI. A card whose
  device drops stays open until it expires and is shown again when that device reconnects.
  A card mirrored to a phone ([notifications.md](notifications.md)) may be answered there;
  a file change is never mirrored, since only the device holding the folder can carry it out.
- **Windows**: a window tool fails with "the PC is offline" when no PC is
  connected, so the brain can say so instead of pretending.
- **Window content** is plain data. The app renders it in a sandboxed window
  with no Node access and no network.
