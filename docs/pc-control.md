# Dan's hands on the PC (Windows-MCP)

Dan can look at the user's Windows PC and click, type and press keys in a few
named apps, through [Windows-MCP](https://github.com/CursorTouch/Windows-MCP)
(CursorTouch, MIT), pinned to **0.9.1**. It reads the Windows UI Automation tree,
so Dan clicks buttons by name, at about 0.2 to 0.5 s per action, with no vision
model. Files stay with Dan's folder tools (`fs_*`, [pc-folder.md](pc-folder.md)).

## Shape

```
Dan (server)  --pc_* tools-->  relay pc-control.ts  --MCP over Tailscale-->  Windows-MCP on the PC
                                     ^                                            ^
                     pc.control frame (address + key) over the orb's link         | started / killed by
                                     '--------------- PC app (pc_control.rs) -----'
```

- **The server connects to the PC** (the user's choice, 13 Dec 2026). Windows-MCP
  listens with streamable HTTP on the PC's own Tailscale address only, port 47391,
  with a fresh 64-hex key per start and an IP allowlist holding only the server's
  tailnet address. Tailscale encrypts the traffic; there is no extra TLS.
- **The PC app holds the switch.** "Let Dan use this PC" in the orb's right-click
  menu is off at every start. On, the app installs (first time) and starts
  Windows-MCP, then sends `pc.control` with the address and key. Off, Stop, or
  quitting the app kills the process and sends `pc.control` off. A process that
  dies on its own is reported the same way. The relay drops the key when the PC's
  link goes away.
- **The relay holds the rules** (`pc-policy.ts`, `pc-control.ts`, `pc-tools.ts`).
- **The gate** accepts `pc.control` only from the PC (never a phone) and checks its
  address (`http://100.64-127.x.y:port/mcp`), key and version.

## What runs on the PC

`dan-desk` (a small crate, tested anywhere) decides how Windows-MCP starts:

- Tools: `Snapshot, Click, Type, Scroll, Shortcut, Wait, WaitFor, App, ControlStatus` only
  (`--tools`; an unknown name stops it). PowerShell, FileSystem, Registry, Process,
  Clipboard, Scrape, Notification, MultiSelect and MultiEdit never start.
- Hidden from its UI tree (`WINDOWS_MCP_EXCLUDE_PROCESSES`): Dan's own app and its
  WebView (he must never click his own cards), shells and terminals, Registry
  Editor, Task Manager, Windows Security, Settings, all web browsers, password
  managers and Tailscale. Their windows get no labels, so they cannot be clicked
  by name, and the relay refuses raw coordinates.
- Telemetry off (`ANONYMIZED_TELEMETRY=false`, empty `POSTHOG_API_KEY`), so the
  PostHog client is never created.
- Its own consent countdown is 0 s (the orb card is the consent). Its amber edge,
  "AI" cursor and takeover (move the mouse, or Ctrl+Alt+Shift+Backspace) stay on.
- Install: `uv venv --python 3.14` and `uv pip install --require-hashes --no-deps -r
  requirements.lock` into the app's local data folder (`windows-mcp\venv`). The lock
  pins all 83 packages by hash. The app refuses to start any other installed
  version. Needs `uv` once: `winget install astral-sh.uv`.

## Dan's tools

| Tool | Does | Card |
|---|---|---|
| `pc_look` | The window in front and its named elements; other windows only counted unless they are allowed apps | none |
| `pc_start` | Ask for a session: named apps, purpose, 1 to 10 minutes | one card |
| `pc_open` | Launch or switch to a session app | session |
| `pc_click` | Click an element by name in the window in front | session, or a card (below) |
| `pc_type` | Type up to 2,000 characters into a named field | session, or a card |
| `pc_keys` | Press a key or shortcut | session, a card, or never |
| `pc_scroll` | Scroll the window in front | session |
| `pc_done` | Close the session, hand the desktop back | none |

Apps (phase 1): Notepad, Calculator, Paint, Sticky Notes. `JARVIS_PC_APPS` (comma
separated) replaces the list. `JARVIS_PC_CONTROL=off` removes the tools.

Every action takes a fresh Snapshot first (names resolve against the screen as it
is now; the window in front must be a session app) and returns a fresh view after,
so Dan needs fewer rounds. After a card, the name is resolved again before the click.

**A fresh card every time, even inside a session:** a click on a name like Save,
Open, Delete, Send, OK, Yes, Close, Sign in, Install, Print, Replace (the list is in
`pc-policy.ts`); anything inside a dialog such as Save As, Open, Print, Confirm;
typing into a password field; Ctrl+S, Ctrl+Shift+S, Ctrl+O, Ctrl+P, Ctrl+W, Ctrl+H,
Alt+F4, F12. Save As and Open are the side door to the rest of the disk, which is
why they always ask.

**Never:** Windows-key shortcuts, Alt+Tab, Ctrl+Alt anything, Ctrl+Shift+Esc,
Ctrl+Esc, any key not on the list, any app not on the list.

**Cards go to the PC orb only** (like file cards): never mirrored to the phone, and
a spoken yes counts only when said at the PC. With no PC connected the card is
cancelled.

**A session ends** on `pc_done`, its clock, a stopped reply (Esc / force stop), the
user taking the desktop (Windows-MCP answers `USER_CONTROL`), the switch going off,
or the PC's link dropping.

## Audit and errors

- `jarvis-pc/audit.jsonl` under the DSH home (`JARVIS_PC_AUDIT` moves it): one line
  per action with time, tool, app, window, element, approval (session or card),
  outcome and ms. Typed text is never written: only its length and a short hash.
- Error book: `pc-version` (not 0.9.1), `pc-unreachable`, `pc-user-took-over` from
  the relay; `pc-control-start` and `pc-control-exit` from the PC app.
- Sightglass lists the `pc` tool group and the `pc.desktop` capability.

## Tests

- `server/relay/test/pc-policy.test.mjs`, `pc-control.test.mjs` (a fake Windows-MCP).
- `server/gate` `pc_control_frames_are_checked`.
- `app/dan-desk` `cargo test` (bind, key, tools, telemetry, lock hashes).
- Windows CI runs `app/dan-desk/smoke.py`: installs the lock with hashes, starts
  Windows-MCP on 127.0.0.1, checks that no key and a wrong key are refused, that
  only the nine tools exist, and prints a Snapshot.

## The first live test (on the PC)

1. Install uv once (`winget install astral-sh.uv`), then right-click the orb, "Let Dan use this PC".
2. "Dan, open Notepad and write: Hello from Dan." Say yes to the session card.
3. Dan opens Notepad, types the line, clicks Edit, then Time/Date, and reads it back.
4. Move the mouse while he types: he stops and says so; the error book shows the takeover.
5. Ask him to type into Windows Terminal: refused (he cannot see it).
6. Untick "Let Dan use this PC": `windows-mcp.exe` is gone from Task Manager.

## Limits worth knowing

- Window titles decide which app a window belongs to. Hidden processes are hidden
  by process name, so a title cannot smuggle them in, but among other apps a window
  could title itself "Notepad".
- Between the fresh Snapshot and the click (well under a second) a window can move.
- Windows-MCP's takeover is best-effort by its own account; the real stop is the
  switch, which kills the process.
- Windows Firewall may ask once whether `windows-mcp.exe` may listen; allow it on
  private networks.
