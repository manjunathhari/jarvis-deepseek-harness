# Dan's hands on the PC (agent-desktop)

Dan can use a few apps on the user's Windows PC: read what is in their windows,
click buttons and menus, and type into fields. The tool doing it is
[agent-desktop](https://www.npmjs.com/package/agent-desktop) (vercel-labs, Apache-2.0),
pinned to **1.4.1** by SHA-256. It reads the Windows accessibility tree (UI Automation)
and acts through it **headless**: it never moves the mouse or takes focus, so the user
keeps working while Dan does.

## Shape

```
Dan (relay, pc-control.ts)  --pc.call-->  gate  --link-->  PC app (pc_control.rs)
        policy: apps, cards,                checks the       dan-desk Guard: the wall
        session clock, audit                frame shape      -> agent-desktop mcp (stdio)
                            <--pc.result--  (64 KB max)  <--  trimmed answer
```

- Nothing on the PC listens on the network. agent-desktop is a child process of the
  app, spoken to over stdin/stdout (`agent-desktop mcp`). Dan's steps travel over the
  link the app already has with the server (Tailscale), so there is no port, key or
  firewall rule.
- Off by default at every start. The user turns it on with **"Let Dan use this PC"**
  in the orb's right-click menu, and off the same way. Off kills the process.
- Asking works from the PC or the phone, but **cards show on the PC orb only**.

## What runs on the PC

- `agent-desktop.exe` ships inside the installer (a Tauri resource,
  `tauri.windows.conf.json`). CI fetches it from the npm tarball, checks the tarball's
  SHA-512 and the exe's SHA-256 (`app/dan-desk/fetch_agent_desktop.py`, pins in
  `app/dan-desk/src/lib.rs`). The app checks the SHA-256 again before every start and
  refuses any other build, and refuses a process that reports another version.
- **The wall** (`app/dan-desk` `Guard`, the same on every call whatever the server asks):
  - only 16 tools (`TOOLS`), each with only its listed arguments. So there is no
    `--headed` input, no `force`, no launch arguments, no clipboard, screenshots,
    key presses, notifications, sandboxes, sessions or traces;
  - never the processes in `HIDDEN_PROCESSES`: Dan's own app (he must never click his
    own cards), shells and terminals, File Explorer, Settings, Task Manager, Registry,
    UAC, browsers, password managers and Tailscale. Their windows are dropped from
    every list (only counted), and launching, snapshotting or closing them is refused;
  - a window id must come from a window list the guard returned, and an element ref
    from a snapshot the guard returned, so nothing can reach an element it was not shown;
  - a snapshot needs a window id (no whole-desktop snapshots), and text is at most
    2,000 characters;
  - answers are trimmed: a snapshot becomes a flat list of role, name, value, ref,
    actions and states, cut to fit the 64 KB frame.
- The gate also checks `pc.call` (tool on the same list, args an object), `pc.result`
  (short error or text under 60 KB) and `pc.control` (version, or off with a reason),
  and never sends `pc.call` to a phone or takes `pc.control`/`pc.result` from one.

## Dan's tools

| Tool | Does | Card |
|---|---|---|
| `pc_look` | The allowed apps' windows and what is in them; other windows only counted | none |
| `pc_start` | Ask for a session: named apps, purpose, 1 to 10 minutes | one card |
| `pc_open` | Start a session app (an open one is used as it is) | session |
| `pc_click` | Click, expand or toggle an element by name (its own headless action) | session, or a card (below) |
| `pc_type` | Insert (or replace with `replace`) up to 2,000 characters in a named field | session, or a card |
| `pc_scroll` | Scroll a named list or document | session |
| `pc_done` | Close the session | none |

Apps (phase 1): Notepad, Calculator, Paint, each by its process names (so a window
cannot claim to be Notepad by its title). `JARVIS_PC_APPS` (comma separated) replaces
the list: a known name, or `Name=launch:process.exe|other.exe`. Hidden processes can
never be added. `JARVIS_PC_CONTROL=off` removes the tools.

Every action takes fresh snapshots of the session's windows first (dialogs first), and
returns a fresh view after, so Dan needs fewer rounds. Refs belong to one snapshot, so
after a card the element is found again, in the same window, before acting.

**A fresh card every time, even inside a session:** a click on a name like Save,
Don't Save, Open, Delete, Send, OK, Yes, Close, Sign in, Install, Print, Replace (the
list is in `pc-policy.ts`); anything in a dialog (a Save As, Open or Print title, or
any window of the app that is not its largest, such as Notepad's "save changes?"
prompt); typing into a password field. Save As and Open are the side door to the rest
of the disk, which is why they always ask. Files stay with the Dan folder tools.

**Cards go to the PC orb only** (like file cards): never mirrored to the phone, and a
spoken yes counts only when said at the PC. With no PC connected the card is cancelled.

**A session ends** on `pc_done`, its clock, a stopped reply (Esc / force stop), the
switch going off, or the PC's link dropping.

## Audit and errors

- `jarvis-pc/audit.jsonl` under the DSH home (`JARVIS_PC_AUDIT` moves it): one line per
  action with time, tool, app, window, element, approval (session or card), the
  agent-desktop action used, outcome and ms. Typed text is never written: only its
  length and a short hash.
- Error book: `pc-version` (not 1.4.1) and `pc-unreachable` from the relay;
  `pc-control-start` and `pc-control-exit` from the PC app.
- Sightglass lists the `pc` tool group and the `pc.desktop` capability.
- agent-desktop keeps its own state in `%USERPROFILE%\.agent-desktop` (snapshot ids;
  tracing is off).

## Tests

- `server/relay/test/pc-policy.test.mjs`, `pc-control.test.mjs` (a fake PC that answers
  like the guard), including a check that the relay's hidden list matches the PC's and
  that the gate and the PC allow the same tools.
- `server/gate` `pc_control_frames_are_checked`.
- `app/dan-desk` `cargo test`: tools, arguments, hidden apps, window ids and refs only
  from its own answers, trimming.
- Windows CI fetches the pinned binary and runs `cargo run --example smoke`: the real
  agent-desktop behind the real guard. Refusals, hidden apps dropped from the window
  list, Notepad opened, text typed by ref and read back, and the save prompt seen as a
  second window.

## The first live test (on the PC)

1. Install the new Windows app, right-click the orb, tick "Let Dan use this PC".
2. "Dan, open Notepad and write: Hello from Dan." Say yes to the session card.
3. Dan opens Notepad and types the line while you keep using the mouse elsewhere.
4. "Dan, close Notepad." He asks first (Close), then Notepad asks about saving and
   Dan asks again before answering it.
5. Ask him to type into Windows Terminal: refused (he cannot see it).
6. Untick "Let Dan use this PC": `agent-desktop.exe` is gone from Task Manager.

## Limits worth knowing

- Headless means some actions cannot be done: keys go only to the app in front, and
  an element with no accessibility action (some custom-drawn apps) refuses. Dan says
  so instead of switching to physical input; that is not allowed at all.
- Settings pages (for example the sound output) are not reachable yet:
  `SystemSettings.exe` is hidden, and agent-desktop cannot open `ms-settings:` links
  by name. That is a phase-2 change with its own review.
- Calculator's process name differs between Windows builds (`CalculatorApp.exe`,
  `calc.exe`, `win32calc.exe`); all three are listed.
