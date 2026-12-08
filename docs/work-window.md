# The Work window

The user's work as one brain, on the PC: every area, project, skill, routine and app on the
[work map](work-map.md) as a dot, and every file the PC holds under the map's `dan:` folders
too, laid out in rings around `MAP.md`. Side panels show what lives elsewhere (to-dos,
what is waiting, routines, the map's changes). Dan opens and steers it; the user can click
and zoom. It only shows: nothing in the window changes a file or a to-do.

Phase 1 (this document): the window, the Rings view, the panels below and Dan's tools.
Later: the other five views (circle, areas, links, timeline, 3D orbit), the skills deck,
quarter grid, week pulse and backlog, the phone, a light theme.

## Where the data comes from

| Part | Source | When |
|---|---|---|
| Brain (`brain.json`) | `jarvis-workmap brain` over the map + a read-only `fs list` (depth 3) of each `dan:` folder on the map (at most 40, 4 at a time) + the server's routines | every night at 02:40 local (after the map check at 02:30), on `work_refresh`, and on the first `work_open` if there is none |
| Next 14 days | the to-do list (`todo.ts`): open items due in 14 days, and overdue ones | read when the window opens or refreshes |
| Waiting | Alfred jobs (a question, a plan waiting for the orb yes, running jobs) and map check problems | same |
| Routines | the schedulers' own state: morning review, work map check, Jeeves | same |
| Map activity | `jarvis-work/log.jsonl`, the last 7 days | same |

Every panel carries the time it was read (`asOf`); the window shows its age and marks it
amber when it is old. The status bar says when the brain was built, whether the PC was
online for the walk, and the last map check.

Files: `$DSH_HOME/jarvis-work/brain.json` and `brain-schedule.json` next to the map.
`JARVIS_WORK_MAP_SCHEDULE=off` stops both nightly jobs.

## The brain

`server/workmap/src/brain.rs` builds nodes `{id, kind, label, area, layer, path, note,
changed, links}` and links `{s, t}` (by node index, to keep the frame small):

- `root` (`MAP.md`) and one `area` hub per area: layer `core`.
- Each map line (except Not here): Skills -> `skill`, Routines -> `routine`, a web address
  or artifact -> `app`, anything else -> `file` (layer `memory`).
- Each file the walk found under a `dan:` thing -> `file` with id `f:<path>`, linked to it.
  Folders and paths outside the folder asked about are ignored. Caps: 400 files per thing,
  2,500 files, 3,000 nodes; the rest are counted in `dropped`.
- `area:` targets link across to that area's hub; the server's routines hang off the root.

The relay trims file nodes (last first) if the frame would pass 1.6 MB (the gate allows 2 MB).

## The layout

`server/workmap/src/layout.rs`, compiled to WebAssembly by `app/work-wasm` (`build.sh`
puts `work.wasm` in `app/ui/work/`, gitignored; CI builds it). It runs in a Web Worker
(`layout-worker.js`), so the window's own thread only draws; if a worker cannot start the
page runs the same module itself. Rings: the hubs round `MAP.md`, skills on a thin band,
then one wedge per area (sized by its count) filled row by row with its things and files,
then the routines ring and the apps ring.

## Dan's tools (Dan only, no approval card)

- `work_open`: open the window on the PC, or bring it up to date. On the phone Dan says it
  is on the PC for now.
- `work_view`: `area` (name or short name, `all`), `kind` (file, skill, routine, app, area,
  `all`), `search`, `focus` (a thing's name: the window flies to it and shows its card),
  `names`, `motion`, `fit`. Sent as `work.cmd`; the view is kept for the next refresh.
- `work_refresh`: walk the PC again and redraw.
- `work_close`.

The user's own clicks change only what the window shows; Dan is not told (phase 1).

## Frames and checks

- `window.open` kind `work` carries `work: {view, zone, today, brain, status, next,
  waiting, routines, activity}`; `window.update` carries a fresh `work`.
- `work.cmd {windowId, action: "view", view, fit?}`.
- The gate (`frames.rs` `check_work`, `check_work_view`) allows only those sections and
  view fields, plain field names, short strings, lists up to 8,000 for nodes and links and
  100 otherwise, depth 5. The app (`src-tauri/src/work.rs`) checks size, sections, view and
  depth again. The page draws every string on the canvas or as `textContent`.
- The page (`ui/work/work.html`) has its own CSP: its own files only, `worker-src 'self'`,
  no frames. It calls only `window_content` and the window controls.

## Tests

- `server/workmap`: brain and layout (cargo test).
- `server/relay/test/work.test.mjs`: brain from map + walk, offline PC, panels, size cap,
  the four tools.
- `server/gate`: `work_window_frames`.
- `app/src-tauri/src/work.rs`: data and view checks.
- `app/artifact-lib/test/work-window.test.mjs`: the page in Chromium (worker layout, chips,
  Dan's view commands, card, mouse, empty map, a 3,000-dot brain). `WORK_SHOT=/tmp/x.png`
  takes a picture.
- e2e (`server/test/fake-pc.mjs`): "work window" row.
