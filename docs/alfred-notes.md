# Alfred's project notes

Short notes Alfred keeps for his later jobs on this repository. He reads them at the start of
every job and updates them in his own pull requests. Keep each line short and true; nothing secret.

## Layout
- `server/relay` (TypeScript, Dan's DSH plugin), `server/alfred` (Alfred's worker plugin), `server/gate`,
  `server/alfred-gate`, `server/morning` (Rust services), `app/` (Tauri PC/phone app, `app/dan-files`,
  `app/morning-wasm`, `app/artifact-lib`), `docs/` (one file per feature).

## Running tests
- Node 24 is required (the relay uses newer node:test features). Rust crates: `cargo test --locked` in each crate.
- Relay unit tests: `cd server/relay && npm test` (also `npm run typecheck`).
- Worker unit tests: `cd server/alfred && npm test`.
- Dan end to end: `bash server/test/run-e2e.sh`. In Alfred's box the browser and memory rows are off
  (BROWSER_E2E=0, MEMORY_E2E=0); GitHub's checks run them.
- Alfred and Jeeves end to end: `bash server/test/run-alfred-e2e.sh` (`JEEVES_ONLY=1` for Jeeves only).
  Only one end-to-end suite runs at a time in Alfred's box (E2E_LOCK); the first run builds the gates
  in release mode and takes several minutes.
- The tauri app does not build in Alfred's box (no webkit libraries); `cargo check` in `app/dan-files` does.

## Gotchas
- A stray service on a test port makes an end-to-end run talk to the wrong process: check `ss -ltnp` first.
- clippy is not installed in Alfred's box by default: `rustup component add clippy` first, then `cargo clippy --locked --all-targets`.
- The mock model (`server/test/mock-llm.mjs`) streams text word by word: match accumulated text.
- `lookout-live` and `morning-live` on GitHub read live websites and may fail for reasons outside the code.
- health_check (server/relay/src/health.ts): the folder listing is shared by the link and folder checks through ctx.memo; the e2e row filters fs commands by actor 'Health check' because the relay's sync also lists folders. `BROWSER_E2E=0 MEMORY_E2E=0 bash server/test/run-e2e.sh` gives 92 checks and takes about 5 min.
- todo (server/relay/src/todo.ts): the data file is `<DSH_HOME>/jarvis-todo/todo.json` (`JARVIS_TODO_FILE`); relay files use `.ts` imports and node's strip-only mode, so no TS parameter properties or enums in files the tests import. A turn that used `todo` is not filed in MemPalace (`usedTodo` in index.ts). The e2e row reads the file from `DSH_HOME`.
- Morning Room tiles (server/morning/core/src/layout.rs): world/india/local/sport are all `TileKind::Headlines` with a scope; sport is NOT a separate kind, so it reuses snapshot feeds (app.rs ALWAYS puts the sport feed in the snapshot, tile or no tile, so a tile added to an open room fills at once), the review (review.rs only reads world/india/local, so sport stays out) and every tile action. `room_tile add type sport` is mapped by `addTileOp` in server/relay/src/morning.ts to headlines+scope sport. Only the sport tile shows the item category (room.js drawHeadlines gates on scope, because the Hindu/Guardian feeds carry categories too). Default PC board is 9 tiles ending `t-sport`; phone order ends `t-sport` too. The wasm must be rebuilt (`sh app/morning-wasm/build.sh`) before `app/artifact-lib` UI tests see a new default layout.
