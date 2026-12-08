# Work map

Dan's map of the user's work: where every part of it lives, so Dan can find any work file,
link or note in two hops (map, then area, then the thing) without searching everything.
It is the first part of the Work board; the Work window (tiles) comes next and will read it.

The map holds **no facts**, only where things are. Every thing has **one home**. **Nothing is
deleted**: a finished thing is retired to its area's "Not here". Dan keeps it up to date with
his tools, and a check runs **every night** so it cannot quietly go stale.

## The files

On the server, in `$DSH_HOME/jarvis-work/map/` (`JARVIS_WORK_DIR` changes `jarvis-work/`):

```
MAP.md                 one line per area
areas/clinic.md        one file per area
areas/writing.md
```

`MAP.md`:

```markdown
# Work map

- [Clinic](areas/clinic.md): surgical registry and clinic admin
- [Writing](areas/writing.md): posts and talks
```

An area file has six sections, in this order: **Projects, State, Skills, Memory, Routines,
Not here**. Each thing is one line, `- [name](target): note` (the note is optional, one line):

```markdown
# Writing

## Projects
- [LinkedIn rules](dan:writing/linkedin-banned-words.md): words I never use in posts

## State
## Skills
## Memory
- [Talk feedback](memory:feedback on the Bengaluru talk)

## Routines
## Not here
- [Old blog](https://old.example.org): retired 2026-12-08: moved to the new site
```

Targets:

| target | where it points | checked |
|---|---|---|
| `dan:<path>` | Dan's folder on the PC (relative, `/`), read with `fs_read` | the PC is asked whether it exists |
| `https://...` | a web address (repository, document, site) | form only (no network) |
| `area:<short name>` | another area | must exist |
| `memory:<words>` | words to recall from Dan's long-term memory | form only |
| `artifact:<id>` | one of Dan's artifacts | form only |

A target with spaces or brackets goes in angle brackets: `[Plan](<dan:My Notes/plan (v2).md>)`.
The user can edit the files by hand; Dan's changes touch only the lines they change.

Next to `map/`: `history/` (the previous text of a file each time it changes, last 300 kept),
`log.jsonl` (one line per change), `last-check.json` and `schedule.json`.

## Dan's tools

| tool | what it does |
|---|---|
| `map_find(query)` | The best matches for "where is X?": name, area, section, target. Plain word matching, no model; Dan calls it before searching files for work questions. |
| `map_show(area?)` | The areas and how many things each has; or one area, by section. |
| `map_edit(op, ...)` | `add_area`, `update_area`, `add`, `update`, `move`, `retire` (to Not here). Refuses a thing that already has a home elsewhere, a bad target, an unknown area or section, and an area past 80 lines (split it). No approval card: these are Dan's own notes about where things are. |
| `map_check(last?)` | Checks now (or reports the last result). |

When there is no map yet and the user talks about work, Dan offers a short interview, one
question at a time, and builds the map from the answers.

## The check

Every night at 02:30 in the user's time zone (the harness scheduler; `JARVIS_WORK_MAP_SCHEDULE=off`
stops it), and when Dan calls `map_check`:

- `MAP.md` exists, under 60 lines, at most 40 areas; every line points at an area file that
  exists, once; every area file is on the map.
- Every area has the six sections in order, under 80 lines; every list line is well formed
  with a known target.
- `dan:` paths still exist: the relay asks the PC (`fs_info`, read-only, at most 200 paths,
  6 at a time). Only "does not exist" counts as broken; with the PC offline they are counted
  as unchecked, not broken.
- `area:` targets exist.
- Nothing has two homes (the same target twice outside "Not here").
- Every top folder of Dan's folder on the PC is named somewhere on the map (or under Not here).

Problems are errors, the rest warnings. The result is saved; Dan reports it when asked.
`jarvis-workmap check <folder>` does the same from a shell (without the PC) and exits 1 on errors.

## How it is built

- **`server/workmap`** (Rust): all the rules. Reading the files, the check, find, the changes,
  and the graph (`brain.json` shape for the Work window's graph tile later). It is pure: it gets
  the files as text and answers with JSON, never touching the disk or the network, so it can
  also run as WebAssembly later. The `jarvis-workmap json` command reads one request on stdin
  and writes one answer (about a millisecond; starting the program costs a few more).
- **`server/relay/src/work-map.ts`**: input and output only. Reads and writes the files (one
  queue, temp file + fsync + rename, history, log), asks the PC about `dan:` paths, runs the
  nightly check and registers the tools. Only map files (`MAP.md`, `areas/<slug>.md`) can be written.
- The server image builds the program and puts it in `/usr/local/bin`.

## Tests

- `server/workmap`: `cargo test` (parsing, targets, the check, find, every change, limits) and clippy.
- `server/relay/test/work-map.test.mjs`: the store (history, log, queued changes), the program
  over stdin, the PC checks (offline, refusals, the cap), the four tools, find's speed on a full map.
- `server/test/run-e2e.sh`: Dan builds a map, finds a thing, shows an area and checks it
  against the fake PC through the real relay and gate; no approval card.

## Not done yet

- The Work window: phase 1 (the brain in rings, panels) is in [work-window.md](work-window.md); the other views and the skills deck come later.
- Alfred reading the map in his box.
- The routines registry and run log (Pulse).
