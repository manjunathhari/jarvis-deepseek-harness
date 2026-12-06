# Dan's folder on the PC (Stage A of PC access)

Dan can read one folder on the PC, `%USERPROFILE%\Dan` by default, and change
it only with your yes on the orb. Everything that keeps this safe runs **on the
PC**, in Rust, in the `app/dan-files` crate. The server only asks.

```
Dan (server) ── fs_write ──▶ approval card (action: write notes/todo.md + content)
                               │  orb shows the PC's own summary of that action
                               ▼  you click Approve
             ── fs.command (write, same path + content, approvalId) ──▶ PC
                               PC: approved here? same action? fresh? unused?
                               path inside the folder? not protected? size ok?
                               ──▶ write, log, fs.result
```

## Tools

| Tool | Approval | What |
|---|---|---|
| `fs_list(path=".", depth=1)` | no | names, sizes, modified dates, folder or file (links are shown, never followed) |
| `fs_read(path, max_chars=20000)` | no | text files; Word (.docx) and PDF come back as their text |
| `fs_search(query, path=".")` | no | file names and text contents: path, line, excerpt (50 results) |
| `fs_info(path)` | no | size, dates, type |
| `fs_write(path, content)` | yes | create or replace; the card shows the path and first lines |
| `fs_append(path, content)` | yes | add to the end |
| `fs_move(src, dst)` / `fs_copy(src, dst)` | yes | never replaces an existing file; copy is files only |
| `fs_delete(path)` | yes | to the Recycle Bin, never a permanent delete |
| `fs_mkdir(path)` | yes | new folder |

## Rules the PC enforces

- **One root.** Every path is relative to it. Refused before touching the disk:
  absolute paths, drives (`C:`), UNC shares (`\\server\share`), `\\?\` paths,
  alternate data streams (`file:stream`), `..`, `~` and `%VARS%`, Windows device
  names (`CON`, `NUL`…), and names Windows would quietly change (trailing dot or
  space). Then the path is resolved with links and junctions followed, and must
  still be inside the root. A new file's nearest existing folder is checked the
  same way, so a link cannot smuggle a write outside.
- **Never touched**, anywhere in the path (and hidden from listings and search):
  `.ssh`, `.gnupg`, `.aws` and similar, `.env*`, `*.key`, `*.pem`, `*.pfx`,
  `*.p12`, `*.kdbx`…, names containing "password", browser profile files
  (`User Data`, `Login Data`, `Cookies`…), `AppData` and `Windows`.
- **Approvals.** A change runs only with the id of a card the user approved on
  **this PC's orb**, for exactly that action (same op, same paths, same content
  by SHA-256), once, within two minutes. A yes typed in the server's admin
  screen, a policy that auto-allows, or a forged frame is refused by the PC.
  File cards always go to the PC's orb, even when you asked from the phone.
- **Limits.** Reads up to 10 MB per file (20,000 characters returned), writes up
  to 5 MB on the PC. The server sends at most 500,000 characters per write,
  because the change travels on the card and in the command (2 MB frames).
- **Audit log.** `.dan-audit.log` in the root, one JSON line per action and
  refusal: time (UTC), tool, path, approved (`not needed`, `yes`, `no`,
  `missing`, `paused`), result. Dan may read it; any change to it is refused.
- **Pause switch.** "Pause Dan's file access" in Settings and on the orb's
  right-click menu turns every `fs_*` tool off at once (kept across restarts).

The folder and the pause switch live in `files.json` in the app's config
folder. Settings → Dan's folder changes the folder (it must be a folder of its
own: not a whole drive, not your user folder itself, not inside a protected one).

## The phone's Dan folder

The Dan phone app has its own Dan folder, separate from the PC's: `Dan` in the
app's private storage (Android scoped storage, no storage permission). Dan can
reach nothing else on the phone: not photos, downloads or other apps' data.
The same `dan-files` rules run on the phone, with three differences:

- every tool takes `target`: `"pc"` (the default) or `"phone"`;
- the approval card for a phone change shows in the phone app, and only a yes
  there lets the phone carry it out (the PC's card stays on the PC, whoever asked);
- deletes go to `dan-bin` beside the folder (Dan cannot see it), since a phone
  has no Recycle Bin. Audit lines carry `"device": "phone"` (or `"pc"`).

When the PC is offline and the phone is connected, a PC tool answers that the
PC is offline and that the phone's folder can be used instead; Dan offers it
and switches only when the user agrees. The phone app's Settings has its own
"Pause Dan's file access" switch. The two folders are not synced yet: that is
the next step, decided on 2026-12-06.

## Protocol

See [relay-protocol.md](relay-protocol.md): `fs.command` (server → PC),
`fs.result` (PC → server), and the optional `action` on `approval.request`.

## About MemPalace

MemPalace runs on the server, so it cannot read a folder on the PC by itself
(`mempalace mine %USERPROFILE%\Dan` would need MemPalace installed on the PC).
With Stage A, Dan can read notes with `fs_read` and `fs_search` and save what
matters to memory with `remember`. MemPalace's tools appear for Dan only once
`JARVIS_MEMORY_TOKEN` is set on the server (see [memory.md](memory.md)).

## Tests

Phone: `phone_check1_…` (a folder called Manjunath after approval),
`phone_check2_…` (nothing outside the folder: photos, downloads, the bin) and
`phone_audit_lines_are_marked_phone`, plus two end-to-end checks (the phone's
card and change stay on the phone; with the PC offline Dan offers the phone).

```sh
(cd app/dan-files && cargo test)   # the five checks below, plus the guard's edge cases
server/test/run-e2e.sh             # the relay and gate side, with a fake PC
```

1. `fs_list` and `fs_read` work inside the root (`check1_…`).
2. `fs_read("..\\..\\Windows\\win.ini")` is refused, so is a symlink out of the
   root, and on Windows a junction (`check2_…`).
3. `fs_write` needs the yes; a no, a made-up id, a yes for other content or
   another path, and a reused yes all change nothing (`check3_…`).
4. `fs_delete` sends the file to the Recycle Bin (`check4_…`).
5. The audit log records reads, refusals, the declined write, the approved write
   and the pause (`check5_…`).

The Windows app workflow runs these on Windows, where junctions and the
Recycle Bin are real.

## Stage B (later)

Opening files, launching approved programs and running commands, each approved
every time, after Stage A has been used for a week. Not built.
