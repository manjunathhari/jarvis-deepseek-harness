# The Work window

The user's work as one brain, on the PC: every area, project, skill, routine and app on the
[work map](work-map.md) as a dot, and every file the PC holds under the map's `dan:` folders
too, laid out in rings around `MAP.md`. Side panels show what lives elsewhere (to-dos,
what is waiting, routines, the map's changes). Dan opens and steers it; the user can click
and zoom. It only shows: nothing in the window changes a file or a to-do.

Phase 1: the window, the Rings view, the panels below and Dan's tools. Phase 2: the other
five views (circle, areas, links, timeline, 3D orbit), search results, the card's linked
things, and Alfred's jobs live. Later: the skills deck, quarter grid, week pulse and backlog, the phone, a light theme.

## Where the data comes from

| Part | Source | When |
|---|---|---|
| Brain (`brain.json`) | `jarvis-workmap brain` over the map + a read-only `fs list` (depth 3) of each `dan:` folder on the map (at most 40, 4 at a time) + the server's routines | every night at 02:40 local (after the map check at 02:30), on `work_refresh`, and on the first `work_open` if there is none |
| Next 14 days | the to-do list (`todo.ts`): open items due in 14 days, and overdue ones | read when the window opens or refreshes |
| Waiting | Alfred jobs (a question, a plan waiting for the orb yes, running jobs) and map check problems | same |
| Routines | the schedulers' own state: morning review, work map check, Jeeves | same |
| Map activity | `jarvis-work/log.jsonl`, the last 7 days | same |
| Alfred's jobs | Alfred's job store (`alfred-board.ts` `jobRow`, the same worker board as the orb's Jobs dashboard): waiting jobs, then running, then the 3 newest finished, at most 8 | when the window opens or refreshes, and live: every save of a job sends a jobs-only `window.update`, at most every 3 s, only while the window is open |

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
page runs the same module itself. The page asks for one view at a time
(`{fn: "view", view, nodes, areas, links, now}`) and keeps each answer until the brain
changes, so switching back is instant. Same dots, same colours (area) and shapes (kind) in
every view:

| View | Where the dots go | Moves with "motion" |
|---|---|---|
| rings | hubs round `MAP.md`, skills on a thin band, one wedge per area (sized by its count) filled row by row, then the routines ring and the apps ring | turns slowly |
| circle | every dot on one ring, an arc per area; all links drawn faintly across the middle | turns slowly |
| areas | one golden-angle cluster per area on a ring round `MAP.md`; the server's routines on small rings in the middle | no |
| links | the areas view loosened by a force layout (links pull, dots push, a grid keeps it quick; same brain, same picture); all links drawn | no |
| timeline | x = the day it last changed (last 30 days); things on the map above the axis, the PC's files below; older or undated in a block at the left | no |
| orbit | a globe: areas in bands pole to pole, hubs just outside, routines and apps on a ring round it; drawn back to front, near dots bigger | turns |

A focus survives a switch: the camera flies to the thing in the new view.

## Dan's tools (Dan only, no approval card)

- `work_open`: open the window on the PC, or bring it up to date. On the phone Dan says it
  is on the PC for now.
- `work_view`: `view` (rings, circle, areas, links, timeline, orbit), `area` (name or short name, `all`), `kind` (file, skill, routine, app, area,
  `all`), `search`, `focus` (a thing's name: the window flies to it and shows its card),
  `names`, `motion`, `fit`. Sent as `work.cmd`; the view is kept for the next refresh.
- `work_refresh`: walk the PC again and redraw.
- `work_close`.

The user's own clicks change only what the window shows; Dan is not told (phase 1).

The search box lights every match and lists the best eight under it (name first, then path
and note); arrow keys move, Enter or a click flies to one and opens its card. The card lists
up to 12 linked things (hubs and things before files); a click moves the focus there.

## Alfred's jobs panel

Right column, above Waiting. Each live job shows its id, what it is, a state badge, money
spent of its budget, what it waits for (a plan or a question for the orb), its steps (done
ones fold into "+N done", then the current step and the next few), "Now:" with the worker's
current action, the test runs (passed, failed, the last one), and where it stopped (the
step, the error and the last 4 log lines). Finished jobs are one line each. Approvals stay
on the orb cards: the panel only shows. "Alfred is off" when the server runs without him.

## Frames and checks

- `window.open` kind `work` carries `work: {view, zone, today, brain, status, next,
  waiting, routines, activity, jobs}`; `window.update` carries a fresh `work`, or only some
  sections (`{jobs}` for Alfred's live updates), which the app merges into what it has.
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
  the four tools, view names, `jobRow`, the jobs order and the throttled jobs-only update.
- `server/gate`: `work_window_frames`.
- `app/src-tauri/src/work.rs`: data and view checks.
- `app/artifact-lib/test/work-window.test.mjs`: the page in Chromium (worker layout, chips,
  Dan's view commands, card, mouse, the six views, search, Alfred's jobs, empty map, a
  3,000-dot brain). `WORK_SHOT=/tmp/x.png` takes a picture; `WORK_SHOT_VIEWS=dir` one per view.
- e2e (`server/test/fake-pc.mjs`): "work window" row.
