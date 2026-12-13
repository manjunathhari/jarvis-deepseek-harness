# Server board

One board that puts the four read-only server tools side by side, under one line Dan says.
Mock agreed with Manj on 13 December 2026 ("Dan's server board"); Manj: "keep this a server
side unified board for dan".

| Block | From | Shows |
|---|---|---|
| Uptime and load | `device_info` readers | uptime, load 1/5/15 min as a share of the cores |
| Memory | `memory_info` readers | RAM used, swap used, free of total |
| Disk | `disk_info` readers | free space on `/data` (else `/`), up to four mounts, the five biggest folders under `/data` with sizes |
| Network | `network_info` readers | online or not (one DNS lookup), hostname, up to three addresses |

## How it works

- `server/relay/src/server-board.ts`. One `html` artifact titled "Server", kept in
  `$DSH_HOME/jarvis-server-board/board.json` with the chosen blocks. Like Alfred's Jobs
  dashboard it is refreshed **in place** (no version per refresh) every 15 s, and only while
  its window is open on a device; nothing is read or sent while it is closed.
- Dan's `server_board` tool opens it (artifact panel on the PC, full-screen card on the phone)
  and returns the line to say, e.g. "All well, sir. Up 3 days, load is light, 60% of memory in
  use, 41 GB of disk free. Online." Worries come first: load above 1.0 per core, memory at 90%
  or more, the main disk at 90% or more, the internet not reachable. A reading that is missing
  is left out, never guessed. The line is built from the numbers, with no model call.
- `server_board {hide: [...], show: [...]}` drops or brings back blocks (health, memory, disk,
  network; "uptime", "ram", "internet" and the like are understood). The choice is kept across
  restarts. Only the shown blocks are spoken of.
- Uptime, load and memory are a few `/proc` reads each refresh. The folder walk (up to 20,000
  entries, 1.5 s) is cached for 5 minutes and the DNS check for 60 s; both refresh in the
  background, so a refresh never waits on them. The first open waits at most 2.5 s for them.
- The page has no scripts and loads nothing from outside.
- Off with `JARVIS_SERVER_BOARD=0`.

The readings are the relay container's view: load, uptime and memory are the host's (they are
not namespaced); the disk mounts are what the container has mounted.

## Tests

`server/relay/test/server-board.test.mjs`: the spoken line (all well, worries first, hidden
blocks not spoken of, missing readings), the page (blocks, folder sizes, escaping, no scripts
or outside links), hide/show, the cached readers, and the tool (only Dan, one artifact
refreshed in place, nothing sent while closed, the choice surviving a restart).
