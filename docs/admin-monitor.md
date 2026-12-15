# Admin monitor

The admin monitor shows, on the PC and phone apps, what happened to the DSH admin's run after
an approved request in Admin Queue woke it ([admin-wake.md](admin-wake.md)). It only watches:
it never sends the admin session anything, never interrupts it and never reads a request.

## One job, four steps

| Step | When | Shield on the rail | Chip under the orb |
|---|---|---|---|
| Woken | The wake task's Run now was admitted for newly approved requests | blue, badge = requests in hand | `⛨ Admin woken · <title>` |
| Working | The admin worker session started a turn | amber, pulsing | `⛨ Admin working · m:ss · N steps` (live) |
| Answered | That turn ended and a new file is in Admin writes | green, ✓ until the card is opened | `✓ Admin answered · m:ss`, fades after a minute |
| Failed | The turn ended in an error, ended with no answer file (30 s grace), or never started (3 min; 20 min if the admin was busy) | red, ! until the card is opened | `! Admin run failed`, until the card is opened |

With no job since the server started, the shield is grey. A second approval while the admin
works waits its turn (DSH holds the wake); the chip shows `+1 waiting` and the next job starts
when the run ends. DSH often starts the admin's run before its Run now call answers; a turn that
began at or after the moment the wake was asked for is the job's own run (it goes straight to
Working, with the tool calls it has made so far), while an older turn is a busy one to wait out.
The title comes from the request file names (date and extension dropped),
never from their contents.

Tapping the shield (or the chip) opens the job card: Woken (time), Working or Ran (time, tool
calls, last tool), Answer (file name, or why it failed). **Open answer** shows the answer file in
the artefact panel (`rail.open` with panel `admin`); **Open the admin chat** opens the admin
screen. When a run ends, one quiet line goes into Dan's chat (`Admin answered: <file>` or
`Admin run failed: <reason>`) with no model turn, and a failure also buzzes the phone
(notification kind `admin`).

Dan has the same facts through the `admin_status` tool, so "is the admin done?" gets a real
answer. It is read-only and never wakes or interrupts the admin.

## Where it comes from

- **Woken / waiting**: `AdminQueueWake`'s `onWake` hook (admitted or pending).
- **Working / steps / end**: `session/event` (global listener) for the admin worker session only:
  `turn/start`, `tool/call` (name only), `turn/end` (its reason).
- **Which session**: the wake task's target, read from DSH (`schedule.view`) at start, after
  30 s, and every 10 minutes, so retargeting the task in the admin needs no change here.
- **Answer**: file names and change times in Admin writes (`JARVIS_ADMIN_WRITES_DIR`, default
  `<library>/Admin writes`): a file new or changed since the wake. The file is read only when
  you tap Open answer.

The job lives in memory only: a server restart starts with a grey shield.

## Switches

On whenever the Admin Queue wake is on (`JARVIS_ADMIN_WAKE_SCHEDULE` set). Off with
`JARVIS_ADMIN_MONITOR=0` (the wake keeps working).

## Frames

The job rides on the existing `rail` frame as `admin` (id, state, title, times, steps, last tool,
answer file name, reason, waiting): names, times and counts only. The gate checks every field
(`check_rail_admin` in `server/gate/src/frames.rs`).

## Tests

- `server/relay/test/admin-monitor.test.mjs`: the job's steps, busy admin, queued wakes, grace,
  start window, other sessions ignored, `admin_status` text.
- `server/relay/test/rail.test.mjs`: the rail frame's `admin` and `rail.open admin`.
- `server/gate/src/frames.rs`: the frame checks.
- `app/ui-check/rail.mjs`: shield states, chip, card and buttons on the phone and the PC.
