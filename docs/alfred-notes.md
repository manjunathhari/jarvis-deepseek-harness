# Alfred's project notes

Short notes Alfred keeps for his later jobs on this repository. He reads them at the start of
every job and updates them in his own pull requests. Keep each line short and true; nothing secret.

## Codebase map (open these first; don't explore)
For what calls what, what a change touches and which tests reach it, ask the `code_map` tool (the code-map skill); this list is the quick layout.
Each feature has its own `docs/<feature>.md` that says how it works: read that one before the code.
- Dan's brain plugin, `server/relay/src/` (TypeScript, runs inside DSH): `index.ts` wires everything
  (tool registration, house-rule sections, frames to the apps; large, so grep it and don't read it whole).
  One file per feature: `morning.ts` (Morning Room tools), `todo.ts`, `reminders.ts`, `notifications.ts`,
  `artifacts.ts`, `work.ts` + `work-map.ts` (Work window), `alfred.ts` + `alfred-link.ts` + `alfred-board.ts`
  (Dan's side of Alfred), `jeeves*.ts`, `dream*.ts`, `memory*.ts`, `sightglass*.ts`, `health.ts`,
  `errors*.ts`, `brain.ts` (models, `HOUSE_RULES`), `protocol.ts` (frames to/from the apps).
  Unit tests: `server/relay/test/<same name>.test.mjs`.
- Rust services, each its own crate: `server/gate` (the apps' gateway), `server/morning` (`core` = types,
  layout and cleaning, shared with the app as WASM; `service` = the HTTP service and fetchers;
  `config/sources.json` = feeds), `server/workmap`, `server/alfred-gate`.
- Alfred himself: `server/alfred/src/` (`index.ts` worker, `rules.ts` prompt and rules, `board.ts`,
  `verify.ts`, `warm.ts`). Compose and images: `server/compose.yaml`, `server/*/Dockerfile`.
- Apps: `app/src-tauri/src/` (Rust shell: `orb.rs`, `room.rs`, `artifact.rs`...), `app/ui/` (plain JS/CSS:
  `orb.js`, `phone.js`, `voice.js`, `morning/room.js`, `work/`, `artifact/`), `app/morning-wasm` and
  `app/work-wasm` (the Rust cores built for the UI), `app/dan-files` (PC folder access), `app/android`.
- End-to-end: `server/test/run-e2e.sh` drives `server/test/fake-pc.mjs` (a pretend PC; each row is an
  `await check(...)`) against the mock model `server/test/mock-llm.mjs`. Alfred's own: `run-alfred-e2e.sh`.
- CI: `.github/workflows/server.yml` (crates, relay, e2e), `artifact-panel.yml` (WASM + artifact-lib),
  `app-windows.yml`, plus the live-site checks (`lookout-live`, `morning-live`).

## Recipes (the files a kind of change touches)
- **A new Morning Room tile kind**: `server/morning/core/src/types.rs` (`TileKind`, `name`, `default_size`),
  `layout.rs` (default layout, if it starts on the board), the data in `server/morning/service/src/`
  (a fetcher + `app.rs` snapshot, feeds in `config/sources.json`), `server/relay/src/morning.ts`
  (`TILE_TYPES`, what `room_tile` accepts, `MORNING_RULES` if Dan should know), `app/ui/morning/room.js`
  (`KIND_NAMES`, `ADD_CHOICES`, a `draw...` method in the tile switch), `app/ui/morning/morning.css`.
  Tests: `cargo test --locked` in `server/morning` and `app/morning-wasm`,
  `cd server/relay && node --test test/morning.test.mjs`, `cd app/artifact-lib && npm test`. Docs: `docs/morning-room.md`.
- **A new Morning Room news scope** (e.g. sport): feeds in `server/morning/config/sources.json`,
  `config.rs`/`news.rs` in the service, the scope list in `morning.ts` (`scopeOf`, `news_digest`), and
  `ADD_CHOICES` in `room.js`.
- **A new tool for Dan**: a `register<Name>Tool(ctx, ...)` in its own `server/relay/src/<name>.ts` (pure
  logic kept free of DSH imports so the tests import it), called from `index.ts`; its rules as a system
  prompt section in `index.ts` (see `TODO_RULES`); unit test `server/relay/test/<name>.test.mjs`; an e2e
  row in `fake-pc.mjs` if the apps see it. Docs: a `docs/<name>.md`.
- **Something the apps show** (a window or card): the frame in `server/relay/src/protocol.ts` and
  `index.ts`, the window in `app/src-tauri/src/` (PC) and the page in `app/ui/`; the phone uses
  `app/ui/phone.js`. The Tauri app does not build here; check the JS with the e2e and the Rust with
  `cargo check` where it builds.
- **A change to Alfred's worker**: `server/alfred/src/`, unit tests `cd server/alfred && npm test`, then the
  Alfred e2e (slow: in the plan's ## Tests so the worker runs it once).

## Running tests
- Quick checks while you work: the unit tests and typecheck of the package you changed, `cargo test --locked`
  in the crate you changed. The end-to-end suites below take minutes: put the ones your change needs in the
  plan's ## Tests and the worker runs each once after your receipt; don't run them yourself while building.
  The worker has 15 minutes for all of a job's checks: name only the suites the change needs.
- Node 24 is required (the relay uses newer node:test features). Rust crates: `cargo test --locked` in each crate.
- Relay unit tests: `cd server/relay && npm test` (also `npm run typecheck`).
- Worker unit tests: `cd server/alfred && npm test`.
- Dan end to end: `bash server/test/run-e2e.sh`. In Alfred's box the browser and memory rows are off
  (BROWSER_E2E=0, MEMORY_E2E=0); GitHub's checks run them.
- Alfred and Jeeves end to end: `bash server/test/run-alfred-e2e.sh` (`JEEVES_ONLY=1` for Jeeves only).
  Only one end-to-end suite runs at a time in Alfred's box (E2E_LOCK); the first run builds the gates
  in release mode and takes several minutes.
- The tauri app does not build in Alfred's box (no webkit libraries); `cargo check` in `app/dan-files` does.
- `rules.ts` `ALFRED_PROMPT` has a `<9400`-char guard test (rules.test.mjs); it sits at ~9250 chars, so wording
  changes have only ~150 chars of headroom — measure with a node script importing `ALFRED_PROMPT` before finalizing.
- Adding a tool to the Sightglass `system` group (`sightglass-capabilities.ts`) also needs the `registered` fixture set and the `N of N` expectations in `sightglass.test.mjs` updated, or the `tools` question test fails.

## Gotchas
- A stray service on a test port makes an end-to-end run talk to the wrong process: check `ss -ltnp` first.
- Relay `npm test`: `test/errors-panel.test.mjs` fails when `DSH_WEB_URL` is set (Alfred's box sets it to `http://127.0.0.1:3081`; the test hardcodes a `:3080` mock origin). Run `env -u DSH_WEB_URL npm test` for a clean run.
- clippy is not installed in Alfred's box by default: `rustup component add clippy` first, then `cargo clippy --locked --all-targets`.
- The mock model (`server/test/mock-llm.mjs`) streams text word by word: match accumulated text.
- `lookout-live` and `morning-live` on GitHub read live websites and may fail for reasons outside the code.
- health_check (server/relay/src/health.ts): the folder listing is shared by the link and folder checks through ctx.memo; the e2e row filters fs commands by actor 'Health check' because the relay's sync also lists folders. `BROWSER_E2E=0 MEMORY_E2E=0 bash server/test/run-e2e.sh` gives 92 checks and takes about 5 min.
- todo (server/relay/src/todo.ts): the data file is `<DSH_HOME>/jarvis-todo/todo.json` (`JARVIS_TODO_FILE`); relay files use `.ts` imports and node's strip-only mode, so no TS parameter properties or enums in files the tests import. A turn that used `todo` is not filed in MemPalace (`usedTodo` in index.ts). The e2e row reads the file from `DSH_HOME`.
- Morning Room tiles (server/morning/core/src/layout.rs): world/india/local/sport are all `TileKind::Headlines` with a scope; sport is NOT a separate kind, so it reuses snapshot feeds (app.rs ALWAYS puts the sport feed in the snapshot, tile or no tile, so a tile added to an open room fills at once), the review (review.rs only reads world/india/local, so sport stays out) and every tile action. `room_tile add type sport` is mapped by `addTileOp` in server/relay/src/morning.ts to headlines+scope sport. Only the sport tile shows the item category (room.js drawHeadlines gates on scope, because the Hindu/Guardian feeds carry categories too). Default PC board is 9 tiles ending `t-sport`; phone order ends `t-sport` too. The wasm must be rebuilt (`sh app/morning-wasm/build.sh`) before `app/artifact-lib` UI tests see a new default layout.
