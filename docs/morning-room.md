# Morning Room

Dan's news dashboard: a room of tiles that shows the weather, the story most outlets are
covering, headlines for the world, India, Bengaluru & Karnataka and sport, a ticker, and a
YouTube player for live news channels. It opens as a big window on the PC and as a card on the phone.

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
| `news_digest` | Headlines for `world`, `india`, `local` or `sport`, with how many outlets carry each story. |
| `top_story` | The story most outlets are covering, and which outlets. |
| `yt_live` | Lists the channels, or finds one channel's live stream. |
| `yt_play` | Plays a live stream (or a video id, or result N of the last search) in one of the room's players, muted unless asked. `player` 1 to 3; without it, the player last talked about, else the first idle one, else player 1. |
| `yt_search` | Searches YouTube (`query`, `liveOnly?`) and shows up to 8 results in the room's Search tile. Same search within 6 h comes from the cache. Capped at 50 searches a day. |
| `yt_channel` | `add`, `remove` or `list` the user's own channels (up to 20). A plain name returns candidates and saves nothing; a handle, link or channel id saves it. `default` with `slot` international or indian sets the channel player 1 or player 2 starts with. |
| `yt_control` | `pause`, `resume`, `stop`, `mute`, `unmute`, `volume`, `swap`. `player`: 1, 2, 3, `all`, or what a player shows ("DW"); default the player last used. Unmuting one mutes the others; "unmute both" unmutes only the first named and says why. |
| `yt_status` | Every player: what it shows, live or not, state, sound, as the device last reported it (marked unverified). |
| `morning_review` | `start` (begins once Dan's reply ends), `next`, `back`, `stop`, `pause`, `resume`, `more`, `play`, `status`. See Phase 2 below. |
| `morning_schedule` | Shows or changes when the review runs on its own (time, days, length, mode, device). |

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
| Sport | The Hindu Sport RSS | 10 min |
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
- Phase 2: `cargo test -p morning-core review` (segments, lengths, thin data, hostile text),
  `server/relay/test/review.test.mjs` (the runner with fake timers, short commands, the
  schedule's rules), the gate's `morning_review_frames`, `app/artifact-lib/test/morning-room.test.mjs`
  (review bar, tile light, buttons) and `voice-review.test.mjs` (voice.js reports a line only
  after its sound played; "stop" reaches the server during a review), and `run-e2e.sh`
  (start, spoken, skip in under 300 ms, back, more on that, stop, Settings).

## Phase 2: the spoken morning review

"Morning review" (or the schedule) and Dan reads the room out, a line at a time, lighting up
each tile as he goes: weather, the most-covered story, world, India, Bengaluru, then an offer
of a live channel ("Shall I put on NDTV 24x7 live?"; "yes" plays it).

- **The script is built by code**, not by a model: `morning_core::review::build_review` turns
  the device's snapshot into segments of short lines, each tied to a tile (and a headline in
  it). `GET /v1/review?device=pc&length=10` answers from the cache in microseconds and costs
  nothing. It only says what the feeds say; the most-covered story is not read twice.
  Lengths: 3 (short), 5 (standard), 10 (full: 8 world, 8 India, 5 Bengaluru headlines,
  tomorrow's weather, the top story's first sentence). Read in full on today's feeds the full
  review takes about 2 to 4 minutes; "more on that" adds about 30 s per story.
- **The relay reads it** (`server/relay/src/review.ts`): each line goes to the device as a
  small turn of origin `room` (spoken, shown on the review bar, not in the chat), with
  `room.cmd focus` and `review`. The device answers `spoken` when the sound has played
  (`ui/voice.js`), and the next line follows half a second later. If the voice is off, a timer
  worked out from the words moves on.
- **Steering**: short spoken commands are matched in the relay and handled at once, with no
  model turn (`matchCommand`): skip / next, back / again, stop / enough, pause / wait,
  carry on, more on that, play that, and yes / not now at the questions. The review bar has
  the same buttons (`room.event review`). Anything longer goes to Dan as usual, and the
  review pauses until "carry on". "Stop" and "wait" are also sent to the server while a
  review is running (the voice layer used to keep them on the device).
- **More on that**: a turn of Dan's (origin helper) with the headline marked as outside
  information; he reads the article and gives three or four sentences; the review carries on.
- **Schedule** (`server/relay/src/morning-schedule.ts`, the harness scheduler): default 07:30
  Asia/Kolkata (or the zone Jeeves uses), Monday to Friday, 10 minutes. At that time the room
  opens on the PC (or the phone when the PC is off) and Dan asks "Shall I begin?", starting
  after 10 s unless told "not now". If the user spoke to Dan in the last 5 minutes, or Dan is
  busy, the room opens quietly with a Start button instead. A morning missed by more than
  150 minutes (server down) is skipped. Settings > Morning review (orb and phone) and the
  `morning_schedule` tool change it; `JARVIS_MORNING_SCHEDULE=off` stops the timer.
- Files: settings and schedule state in `$DSH_HOME/jarvis-morning/` (`JARVIS_MORNING_DIR`).

## Phase 2B: YouTube search and your own channels

- **Search** (`yt_search`, "find the Lok Sabha debate on YouTube"): the service calls
  `search.list` (type video, 8 results, safeSearch moderate, `eventType=live` when asked for
  live only), then `videos.list` for length, live and embeddable. One search costs about 101
  units. The same query (case and spaces ignored) within 6 hours is answered from the cache
  with no quota. Each device keeps its last search; the first one adds a Search tile at the
  top of that device's room. Tapping a result plays it (or offers "Open on YouTube" when its
  owner does not allow embedding); "play the second one" is `yt_play result=2`.
- **Daily caps**: the existing 9000-unit budget (resets at midnight Pacific, which Dan says in
  the user's time) plus a hard 50 searches a day (`budgets.searches_per_day`), covering video
  searches and channel look-ups by name. At the cap the tool says so and when it resets. The
  player tile's footer shows "YouTube today: X of Y units, S of C searches".
- **Your channels** (`yt_channel`, "add WION to my channels"): a handle (`@wionews`), a
  YouTube channel link or a `UC...` id is looked up with `channels.list` (1 unit) and saved;
  a plain name runs a channel search and returns up to 3 candidates (name, handle,
  subscribers) for Dan to confirm, then he adds the chosen one by id. Up to 20, stored in
  `$MORNING_DATA/channels.json`. Removing a built-in hides it (adding it again brings it back).
  Saved channels are checked every other 5-minute round, looking at their 4 newest uploads.
  The idle player lists "My channels" (live first; tap to play), and Settings > Morning review
  lists them with a remove button (`morning.set removeChannel`).
- **API**: `GET /v1/yt/search?q=&live=&device=` (`{results, quota}`, 429 at the cap),
  `GET /v1/yt/result?device=&n=`, `POST /v1/channels {action: add|remove, query}`,
  `GET /v1/channels` (now with `quota`). The key stays in the service; titles reach the model
  as information only.
- Tests: core (`search_tile_can_be_added_on_both_boards`, `search_results_drop_bad_items_and_cap`),
  service (durations, channel refs, search parsing, the search cap), relay (`yt_search`,
  `yt_channel`, the reset time), gate (`play` event, `removeChannel`), browser (Search tile,
  My channels row), e2e (search, cached repeat, play result 2, tap a result, add by name and
  by handle, list, tap a channel, remove in Settings), and `morning-live` with a key (one real
  search, the cache, adding @BBCNews).

## Two or three players

The room has up to three YouTube players, each its own tile and its own youtube-nocookie
frame: `t-player`, `t-player-2` and `t-player-3` (shown as YouTube 1, 2 and 3).

- **Default:** two players. On the PC they sit side by side at the bottom (half the width
  each); on the phone they stack. A new room starts the default channels muted: player 1
  the international one (DW News), player 2 the Indian one (Republic World). On the phone
  player 2 is only *cued* (`room.cmd cue`): a tap starts it, to save mobile data. The
  defaults change by voice (`yt_channel default`) and live in the relay's
  `$DSH_HOME/jarvis-morning/players.json`, the same for both devices.
- **Older saved layouts** get the second player once, at the bottom (the Morning service
  marks the layout file `secondPlayer`, so removing it afterwards sticks).
- **One sound at a time:** unmuting a player mutes the others. The page enforces it (even
  a tap on YouTube's own controls), and the relay keeps its state in step.
- **Out of sight, paused:** a folded player, one behind an expanded tile, and on the phone
  a slim strip are paused, never the one with sound. On the phone the player with sound
  (else the last tapped) is large and the others are slim strips: a tap gives that one
  the sound and the big place. With the screen off the one with sound keeps playing.
- **Adding** a player tile makes a new, empty player and never touches the others; a fourth
  is refused ("The room holds three players; remove one first"). **Removing** one stops it.
- **Wire:** `room.cmd` and the `player` room event carry `player` (a tile id; the gate and
  the app accept only the three ids). Player 1's commands carry no `player`, so an app
  from before this change still plays player 1. `play` events from an idle player's
  channel chips carry the player they were tapped in.
- **Quota:** the default channels are looked up like any live channel (the uploads feed
  plus a 1-unit video lookup, cached), so no new searches. The review's "play that" uses
  player 1.

## Tiles out in their own windows (PC)

Double-click the room's header: the tiles frost over, crack free, and each goes out into
its own frameless glass window at the same spot and size (`room_burst`, `whole: true`),
and the room shrinks to a small dark band at its top ("7 tiles out" and a "⤺ Bring back"
button; the room's minimum size is lifted while it is a band). Every tile window can be
moved (by its bar), resized and put on another screen; it draws only its tile from the
room's own data, so headlines stay live and a player keeps taking commands.

Double-click one tile's bar (or press its ↗): only that tile goes out (`whole: false`); the
room stays as it is, with a dashed empty spot ("↗ Weather is in its own window", "⤺ Bring
back"). The room keeps the list of tiles that are out (`out`).

Coming back (`room_gather`): "Bring back" on the band (or a double-click on it) brings
every tile home and the room returns to its old place and size. "⤺ Back" on a tile window,
a double-click on its bar, "Bring back" on its empty spot, or closing the tile window
brings only that tile home. When the last tile of a band comes home, the room is whole again.

Dan does the same with `room_tile` (PC only): `pop_out` (a tile), `pop_out_all`,
`bring_back` (a tile, or all). The relay sends `room.cmd` `popout` / `popout_all` /
`gather`, the room page does it, and the app reports `room.event` `tiles` (`out`, `band`)
after every change, whoever made it, so `room_tile list` says which tiles are out. Dan waits
at most 4 s for that report; an app that does not answer gets "unverified", never a hang.

- A tile window's label is `<room id>--<tile id>`. It reads its room's content, its events
  count as the room's (`room_of`), it sends no layout, and it gets the room's `room-cmd`
  and `content-updated` too. Closing the room (or its band) closes them.
- A player reloads when it moves window (a second or two of black; live streams rejoin
  live). While the tiles are out the room's own players are silent; on gathering they
  replay what each player was last told.
- The double click replaces "maximise" on the room's header. The phone has no separate
  windows, so it keeps its stack.


### Dan places the tile windows

A tile out in its own window joins Dan's windows: `list_windows` shows it as kind
`room tile`, id `<room window>--<tile id>` (e.g. `w-1--t-player`), title
`Morning Room · <tile>`. `move_window`, `resize_window`, `snap_window`, `focus_window`
(`alwaysOnTop` pins or unpins) and `set_window_state` work on it like on any window, inside
the monitor's work area. Its spot, size and pin are remembered by title on the PC
(`places.json`) and restored the next time it pops out, also after a restart; a spot on a
monitor that is gone comes back on the primary one. `close_window` on it brings the tile
home. The room window and its band are placed the same way (they were always in the list).
A tile inside the room cannot be placed alone: only the whole room window moves.

## The sport tile

The sport headlines (the sport scope in `sources.json`, The Hindu Sport) get a tile of their
own: a **headlines** tile with `scope: "sport"`, exactly like world, India and Bengaluru, so it
inherits every tile action, a tap opens the article, and a feed that fails keeps its last items
and shows the note ("The Hindu feed is down"). Only this tile shows the feed's own category
(Cricket, Football, Tennis, Badminton, Sport) between the source and the age; the world, India
and Bengaluru rows keep exactly the source-and-age line they had, though their feeds carry
categories too.

- **Default:** added at the end of both the PC board (`t-sport`, 4×4) and the phone's one-column
  stack, below everything that was already there, so nothing existing moves.
- **Saved layouts are not migrated.** A room that already has a saved layout keeps exactly what
  the user arranged; the tile is added with `room_tile add type sport`, or `reset` brings the
  default back. `type sport` is a shorthand the relay turns into `{type: "headlines", scope: "sport"}`.
  The sport feed is always in the room's snapshot, even with no sport tile, so a tile added to a
  room that is already open fills at once (a tile change sends only the new layout). A room left
  open across the update that added this picks the feed up the next time it is opened.
- **Not in the review.** The spoken review still reads weather, most covered, world, India,
  Bengaluru and the live-channel offer; sport is not mentioned unless the user asks for it later.

## Local LLM help (the morning brief, written ahead by a small model)

Settings > Morning review > **Local LLM help** (on by default). Code: `server/relay/src/local-help.ts`; the stories come from the morning service's `GET /v1/brief-source` (`server/morning/service/src/news.rs`, `brief_source`). Rules from Manj's spec of 11 Dec 2026, second version ("about 150 words a story", for Qwen).

- **What it does.** With the switch on, the morning review becomes the day's written brief: "Good morning. This is the seven o'clock brief." (named after the review time), the weather (code-built, as before), the most-covered story, then World, India, Bengaluru and Karnataka, and Sport, up to three stories each, then any "Since six forty —" and "Correction —" lines, then the usual close. Off, or before the day's brief is written, the review is exactly the plain one built by code.
- **Which stories (rules 1, 5, 6, 7).** Per tile, the top three by coverage and then freshness, at most 36 hours old. Tile membership is checked, not trusted: the folders of a story's own address name its section (`/news/international/` is world, `/news/national/karnataka/` is Bengaluru and Karnataka, `/sport/` is sport; the slug is ignored), and a story filed under another tile's section moves there. Left out: lifestyle, travel, food and fashion sections, "best places" and listicles ("10 things to do ..."), horoscopes, photo galleries, live blogs, and headlines ending in a question mark. The most-covered story first; a story is never used twice. Fewer than three is fine: nothing is padded.
- **Gathering.** When the brief starts, the relay reads each chosen article once (robots.txt honoured, public addresses only, 25 s each) and keeps its opening paragraphs, up to `ARTICLE_WORDS` (400) words, guarded against text that tries to instruct an AI. Google News links (redirect pages) are not read. A page that cannot be read (blocked by robots.txt, refused, or under 60 words) is replaced by the same story from another outlet: the morning service sends up to two other outlets' copies (`also`, same story by headline, from our own feeds or the most-covered story's outlets), and the first that reads is used, with that outlet's headline and name, so the passage credits whose words it is. If none reads, the fullest feed summary among them is used. Each one not read is listed with why and what was used instead. Writing and reading never fetch anything. `JARVIS_LOCAL_HELP_READ=off` keeps to feed summaries.
- **When (rule 8).** The brief starts `LEAD_MINUTES` (20) before the review time, so 06:40 for a 07:00 review. It is stamped with when it started and was written, when each tile's stories were gathered, and how many articles were read. After it, every 30 minutes until 22:00, and once more when a reading starts, new stories are written up as one line each from their feed summaries (at most 6 a day), checked the same way, and offered at the end of the reading. The brief never runs while Dan is replying, asking for approval or reading; the additions may run while he reads (rule 13). A brief that gives way to Dan keeps the pages it read and the drafts it wrote, and the next try (a minute later) carries on from there; before 17 Dec it started again from nothing, which is why the 17 Dec brief took 06:40 to 07:11 (three tries, about 23 minutes thrown away).
- **Who writes (rules 2 to 4).** The VPS's own Ollama (`ollama-s9os`): `JARVIS_LOCAL_HELP_MODEL`, default `qwen3.5:4b`, one call per story, thinking off, `num_thread` = `JARVIS_LOCAL_HELP_THREADS` (default 2). With 150 or more words of source: 130 to 170 words in four to six spoken sentences. With less (a feed summary of a sentence or two), a shorter range the source can fill honestly; with no summary, one to three short sentences from the headline. The outlet is named once, early, in a short tag ("The Hindu's report from Chennai says ..."), never as a trailing "reports The Hindu".
- **Two checks (rules 9, 10).** Code: length and sentence count, no links or markup, no "according to" / "the report says" or shrugs ("has been described as", "are recommended", "reportedly", "is said to"), no sentence that repeats another, outlet once and within the first eight words without trailing, and no figure, number word, date or day word, or capitalised name that the headline and gathered text do not have. Dan's brain (DeepSeek, `JARVIS_LOCAL_HELP_CHECK_MODEL`, default `deepseek-v4-flash`) reads every passage against what it was written from, with the tile and the outlet's own section, and passes, rewrites or drops it (a story in the wrong tile is dropped; so is padding). A rewrite must pass the code check too; when it does not, Dan is asked once more, told the reason. A small number in figures or in words counts as the same number ("4" read as "four"). Counts kept: written, corrected, dropped. Dan's verdict carries a fixed reason label (motive, number, date, name, figure, conclusion, padding, shrug, wrong tile, outlet tag, too long, too short, other).
- **Scoreboard and checklist (17 Dec 2026).** Each brief writes `briefs/YYYY-MM-DD.score.json`: when the work began and when it was written, seconds and tries, where the time went (articles, model load, model reading its prompts, model writing, from Ollama's own timings; Dan's checks), written / corrected / dropped / kept for the brief and the additions apart, articles not read and what was used instead, and the reason labels for the writer's drafts and for Dan's own rewrites. The reasons of the last 7 days that came up at least twice become a short do/don't list (fixed lines in `TIP_LINES`, never the models' own words) added to the writer's prompt the next morning; the reasons Dan's rewrites were refused go into his check's prompt the same way. The row records how many lines each got, so their effect can be measured.
- **Reading (rules 11 to 15).** Twelve stories at this length run to about thirteen minutes, so the brief pauses after the most covered story and after each tile ("Next is India. Say carry on when you are ready."); "carry on" or "skip" reads the part ahead. Additions and corrections are asked for when the reading reaches the end, so anything written meanwhile is offered. Passages are frozen once written; a correction is said once. "More on that" is answered from the passage and the gathered text, without opening the page; if they lack the exact thing asked, Dan says so and offers one fresh look.
- **Kept where.** `$DSH_HOME/jarvis-morning/local-help.json` (today's brief and the last attempt), `$DSH_HOME/jarvis-morning/briefs/YYYY-MM-DD.jsonl` (every kept passage, since line and correction, 90 days) and `YYYY-MM-DD.brief.json` (the whole brief with stamps, counts and gathered text). On the `jarvis-data` volume; no database.
- **Dan's tool `local_llm_help`.** `status` (stamps, gather times, articles read, counts), `run` (today's brief now if not written, else a look for new stories), `check` (live test: Ollama up, model loaded, one timed test passage, Dan's check of it; nothing kept), `search` (old briefs by words, up to 90 days back), `scoreboard` (each day's row for the last N days, default 7, and the checklist the next brief gets).
- **Logs.** Each brief writes `jarvis-relay: local help:` lines to the container log: articles read, each page not read and what was used instead, each dropped passage with its reason, a brief giving way to Dan, the counts, and a `time:` line with where the seconds went.
- **Off for good.** `JARVIS_LOCAL_HELP=off` in the server env removes it entirely (no timer, no tool).

## Not yet

More regions and topics (G7, continents), a queue and history for the player, transcripts, Dan remembering news preferences,
saved views, and dashboard presets from the wish list. Tiles already use the wish list's block shape (`id`, `type`, `title`, size, payload),
so they can join those dashboards later.

## Gotcha: a new room field must not block older apps

Phase 2B added the `search` and `quota` fields to the room. The gate and the relay knew them,
but the apps' own check (`app/src-tauri/src/room.rs`) refused any field it didn't know, so after
the server update the room wouldn't open ("unknown room field quota") until a new app was
installed. Now:

- The apps ignore a field they don't know (it's logged once) and still refuse a known field of
  the wrong type.
- The relay resends a refused room with only the fields every app knows (`BASE_ROOM_FIELDS` in
  `server/relay/src/morning.ts`), without a Search tile.
- `server/relay/test/morning.test.mjs` checks that the core's `Snapshot`, the gate's
  `check_room` and the app's `ROOM_KEYS` list the same fields, so they can't drift apart again.
- The gate stays strict (exact list): it ships with the server, so it can't fall behind it.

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
