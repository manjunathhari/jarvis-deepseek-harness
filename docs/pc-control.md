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
  `app/dan-desk/src/lib.rs`). Before every start the app opens the exe with
  share-read only (nothing can rewrite it while it is open), hashes it through that
  same handle, and starts it while the handle is still held; any other build is
  refused, and so is a process that reports another version.
- The exe is not code-signed by its makers. The pin is what makes it trusted; the
  first real-PC test should also check that Windows SmartScreen or the antivirus does
  not block it.
- The process runs in a Windows job object that kills it when the app goes away, even
  if the app crashes. One reader thread watches it; when it exits, PC control goes off.
  A start that finishes after the user turned the switch off stops again at once.
  At most 8 steps wait for an answer at a time, and one unanswered for 60 seconds is
  given up. Each start has a number: a reader thread left over from an earlier start
  never answers, teaches the guard about, or stops a newer process. The "on" frame is
  sent under the same lock "off" takes, so the last frame the server gets is true.
- **The wall** (`app/dan-desk` `Guard`, the same on every call whatever the server asks):
  - only 10 tools (`TOOLS`: list windows, snapshot, launch, click, expand, collapse,
    toggle, set value, type, scroll), each with only its listed arguments. So there is
    no `--headed` input, no `force`, no launch arguments, no closing apps, no clipboard
    tools, screenshots, key presses, notifications, sandboxes, sessions or traces;
  - **only the three apps the PC knows** (`APPS`: Notepad, Calculator, Paint, by
    process name). Every other window is dropped from the list (only counted), so no
    other app's window id or element ever reaches the server. The server's list can
    only narrow this one;
  - a window is kept only if its process runs directly from the Windows folder, directly
    from System32 or SysWOW64 (never a subfolder, since some such as Windows\Temp are
    writable by any user), or from the Store's `Program Files\WindowsApps`, checked by
    process id when listed and again at each snapshot, so a planted `notepad.exe` is
    not Notepad. WordPad lives outside these folders, so it is not on the list;
  - launch takes only a name from `APPS`, and the program that starts must be that
    app (by process name and folder), otherwise the answer is `NOT_THE_APP`;
  - never the processes in `HIDDEN_PROCESSES` either, even if one were added to `APPS`:
    Dan's own app (he must never click his own cards; a test reads the app's real exe
    name), shells and terminals, script hosts (mshta, wscript, rundll32...), File
    Explorer, Settings, Task Manager, Registry, UAC, browsers, password managers and
    Tailscale;
  - dialogs (Save As, Open, Print, the "save changes?" prompt) **are shown for now**
    (Manj, 14 Dec: "as it was before, we can change it later"). They are guarded by the
    relay's cards only (below), which is server policy: a compromised server could skip
    the card and use Notepad's Open or Save As to read or write the user's files. The
    PC-side block is built and tested but off: `BLOCK_DIALOGS` in the guard. On, it shows
    only each app's main window (the largest one not titled like a picker; when one of
    the app's windows is minimized, the largest minimized one, so a prompt is never
    promoted over a minimized main), counts the rest as `dialogs` per app (Dan only
    hears about the apps he is working in), and refuses a
    snapshot with a dialog near the top of its tree (`DIALOG`); Dan then asks the user
    to answer dialogs;
  - a window id must be in the **latest** window list, and an element ref must be one
    the guard actually sent (exact text, after any trimming). Both are good for 20 s
    (`FRESH_FOR`): a window id names a window only while it lives, so an old one is never
    sent on (the Windows smoke also checks that agent-desktop never gives a closed
    window's id to a new window). A new window list or any action uses all refs
    up, so after a click or a typed line Dan must look again. On a link drop the guard
    forgets everything;
  - a snapshot needs a window id (no whole-desktop snapshots); depth is 1 to 14, scroll
    1 to 20 steps, text at most 2,000 characters;
  - answers are trimmed: a window list keeps id, process, title (200 chars), focus and
    size; a snapshot becomes a flat list of role, name, value, ref, actions and states,
    cut so the frame, escaped as it travels, fits the 64 KB limit; an action answers
    only whether it worked; an error keeps only its code (never agent-desktop's advice,
    such as "use --headed"). Password fields never carry their value.
- The gate also checks `pc.call` (tool on the same list, args an object), `pc.result`
  (`ok:false` needs an error and no text; `ok:true` no error; text under 60 KB) and
  `pc.control` (version, or off with a reason), sends at most 120 `pc.call`s a minute to
  a PC, and never sends `pc.call` to a phone or takes `pc.control`/`pc.result` from one.
- The relay stops at 100 steps a minute and tells Dan the step was not sent. A stopped
  reply (Esc, force stop) sends nothing more, and just before every click, typed line or
  scroll the relay checks that the same session is still open and the PC still on.
- The relay takes `pc.result` only from the PC it asked, and only one PC has control
  at a time (a second PC turning it on is ignored and logged; only the PC that has it
  can turn it off). Switching off or a dropped link answers every waiting step with
  "may or may not have happened". A step with no answer in 30 seconds says the same,
  so Dan looks before trying again.

## Dan's tools

| Tool | Does | Card |
|---|---|---|
| `pc_look` | The allowed apps' windows and what is in them; other windows only counted. Without a session, names only (no text in fields) | none (audited) |
| `pc_start` | Ask for a session: named apps, purpose, 1 to 10 minutes | one card |
| `pc_open` | Start a session app (an open one is used as it is) | session |
| `pc_click` | Click, expand or toggle an element by name (its own headless action) | session, or a card (below) |
| `pc_type` | Insert (or replace with `replace`) up to 2,000 characters in a named field | session, or a card |
| `pc_scroll` | Scroll a named list or document | session |
| `pc_done` | Close the session | none |

Apps (phase 1): Notepad, Calculator, Paint, each by its process names (so a window
cannot claim to be Notepad by its title). `JARVIS_PC_APPS` (comma separated known
names: Notepad, Calculator, Paint) narrows the list; any other app needs a
change to the PC's table, a new app build and a review. `JARVIS_PC_CONTROL=off`
removes the tools.

Every action takes fresh snapshots of the session's windows first (dialogs first), and
returns a fresh view after, so Dan needs fewer rounds. After a card the element is found
again by its **exact** name and role in the same window; if that is not exactly one
element (the screen changed, "Save all" became "Save"), nothing is done.

**Open menus (Windows 11 Notepad):** an open File menu is its own small popup window, while
the main window still lists the same items. When a name matches in exactly one smaller
window of the app and nowhere else outside its largest window, Dan's click goes to the copy
in the popup, never a guess between two equal windows. A popup that holds only menu items
is not counted as a dialog. In such a popup, a menu item that only opens a dialog (Save as,
Open, Print, Page setup, Font, Find, Replace, in the same 13 languages) needs no card,
because the dialog it opens asks itself; "Save" in the same menu still asks.

**A fresh card every time, even inside a session:** a click on a name like Save,
Don't Save, Open, Delete, Send, OK, Yes, Close, Sign in, Install, Print, Replace,
Paste, Clear, and the same words in German, French, Spanish, Italian, Dutch,
Portuguese, Russian, Polish, Turkish, Chinese, Japanese and Korean (the lists are in
`pc-policy.ts`, matched as Unicode words); anything in a dialog (a Save As, Open, Print, Find or
Font title in those languages, the same `DIALOG_TITLES` list on the PC and the server,
checked by a test; a title like "Open.txt - Notepad" names a document, so it is not one; any window of the app that
is not its largest, such as Notepad's "save changes?" prompt, or a snapshot whose top
element is a dialog); typing into a password field. Paste asks because the clipboard
can hold anything the user copied; Dan has no clipboard tools. A typing card says how
many characters go into which field, never the text itself. Save As and Open are the
side door to the rest of the disk, which is why they always ask. Files stay with the
Dan folder tools.

**Saves and opens go to the Dan folder (a PC wall, Manj 15 Dec):** in a Save As or Open box, the
"File name" box (an edit or combo box with that label, in the same 13 languages,
`FILE_NAME_LABELS` in app/dan-desk and `pc-policy.ts`, checked by a test) takes only a bare
file name: no folder, drive, `..`, wildcard or reserved name. It is set whole, never typed
into, and the PC puts the Dan folder in front of it (`C:\Users\<you>\Dan\notes.txt`),
whatever folder the box is showing. With the Dan folder paused or unavailable, nothing is set.
The card says "set the file name ... it goes in the Dan folder", never the name. Clicking
Save or Open in the box still asks.

**Typing picks the field (Jeeves J-37):** a Save As box can show four controls called
"File name:" (a label, a combo box, the edit inside it, a column header). For `pc_type` only
fields that take text count. When the same name is in one dialog and in a window behind it,
the dialog's wins. When the fields sit one inside the other, the innermost one is used. Two
fields side by side with one name are still refused, with the choices listed.

**Cards go to the PC orb only** (like file cards): never mirrored to the phone, and a
spoken yes counts only when said at the PC. With no PC connected the card is cancelled.

**A session ends** on `pc_done`, its clock, a stopped reply (Esc / force stop), the
switch going off, or the PC's link dropping.

## Audit and errors

- `jarvis-pc/audit.jsonl` under the DSH home (`JARVIS_PC_AUDIT` moves it): one line per
  action with time, tool, app, window, element, approval (session or card), the
  agent-desktop action used, outcome and ms; every `pc_look` too. Typed text is never
  written, not even a hash of it: only its length.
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
- `app/dan-desk` `cargo test`: tools, arguments and clamps, the app table and trusted
  folders, `NOT_THE_APP`, the app's own exe hidden, window ids from the latest list
  only, refs exactly as sent and used up by an action, errors reduced to a code,
  a big snapshot still fitting the frame once escaped.
- Windows CI fetches the pinned binary and runs `cargo run --example smoke`: the real
  agent-desktop behind the real guard. Refusals (clipboard, keys, screenshots, close,
  cmd, mshta, launch arguments, made-up refs), only allowed apps in the window list,
  Notepad opened in the background (never focused), text typed by ref and read back,
  an old ref refused after an action, and set value replacing the text.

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
