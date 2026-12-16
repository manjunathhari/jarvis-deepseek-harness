# Admin monitor

The admin monitor shows, on the PC and phone apps, what happened to the DSH admin's run after
an approved request in Admin Queue woke it ([admin-wake.md](admin-wake.md)). It only watches:
it never sends the admin session anything, never interrupts it and never reads a request.

## One job, four steps

| Step | When | Shield on the rail | Chip under the orb |
|---|---|---|---|
| Woken | The wake task's Run now was admitted for newly approved requests | blue, badge = requests in hand | `⛨ Admin woken · <title>` |
| Working | The admin worker session started a turn | amber, pulsing | `⛨ Admin working · m:ss · N steps` (live) |
| Answered | That turn ended and a new file is in Admin writes | green, ✓ until the card is opened | `✓ Admin answered · m:ss`, fades a minute after it ended |
| Failed | The turn ended in an error, ended with no answer file (30 s grace), or never started (3 min; 20 min if the admin was busy) | red, ! until the card is opened | `! Admin run failed`, until the card is opened |
| Settled | A finished job once its card was opened on this device, or 15 minutes after it ended | grey, with a small green or red dot for how it ended; no ✓ or ! | none |

With no job ever, the shield is grey. After a restart it shows the newest kept job (see Jobs). A second approval while the admin
works waits its turn (DSH holds the wake); the chip shows `+1 waiting` and the next job starts
when the run ends. DSH often starts the admin's run before its Run now call answers; a turn that
began at or after the moment the wake was asked for is the job's own run (it goes straight to
Working, with the tool calls it has made so far), while an older turn is a busy one to wait out.
The title comes from the request file names (date and extension dropped),
never from their contents.

Tapping the shield (or the chip) opens its sheet on the **Now** tab, the job card: Woken (time),
Working or Ran (time, tool calls, last tool), Answer (file name, or why it failed). **Open
answer** shows the answer file in the artefact panel (`rail.open` with panel `admin`); **Open
request** shows the request file from Admin Queue (`rail.open` with `job` and `open: "request"`);
**Open the admin chat** opens the admin screen. When a run ends, one quiet line goes into Dan's chat (`Admin answered: <file>` or
`Admin run failed: <reason>`) with no model turn, and a failure also buzzes the phone
(notification kind `admin`).

## Jobs

Every job that ends (answered or failed) is kept in `<DSH home>/jarvis-admin-jobs.json` on
/data (`admin-jobs.ts`), the newest 200, so a restart no longer forgets them. What is kept is
what the rail carries (title, times, tool calls, last tool, answer file name, reason) plus the
request files' names: never the words of a request or an answer.

The sheet's second tab, **Jobs · N**, lists them: a search box, filters (All, Answered, Failed,
This week), the 6 newest grouped by day, and **Show all N jobs**. A long press on the shield (the
phone) or a double click (the PC) opens this tab directly. Tapping a job opens it in place with
**Open answer** and **Request** (`rail.open` with `job` and `open`). The app asks with
`admin.jobs` (`query` up to 80 characters, `filter`, `limit` 1-200) and the server answers
`admin.jobs` with `total`, `matched` and the jobs. The search matches all its words in the title,
file names or failure reason, or inside the job's answer and request files (read on the server
only to match; their words never go to the app). The rail's `admin.kept` is the count on the tab.

Dan has the same facts through the `admin_status` tool, so "is the admin done?" gets a real
answer. It is read-only and never wakes or interrupts the admin. With `recent: true` (and an
optional `query`) it lists the kept jobs, newest first, one line each, so "what did the admin say
about the disk last week?" finds the job and its answer file. With no job since the restart, it
names the newest kept one.

## Where it comes from

- **Woken / waiting**: `AdminQueueWake`'s `onWake` hook (admitted or pending).
- **Working / steps / end**: `session/event` (global listener) for the admin worker session only:
  `turn/start`, `tool/call` (name only), `turn/end` (its reason).
- **Which session**: the wake task's target, read from DSH (`schedule.view`) at start, after
  30 s, and every 10 minutes, so retargeting the task in the admin needs no change here.
- **Answer**: file names and change times in Admin writes (`JARVIS_ADMIN_WRITES_DIR`, default
  `<library>/Admin writes`): a file new or changed since the wake. The file is read only when
  you tap Open answer.

The job now lives in memory; ended jobs are kept (see Jobs), so after a restart the shield shows
the newest kept job, settled.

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
- `server/relay/test/admin-jobs.test.mjs`: kept jobs (restart, 200 cap, junk dropped), list,
  filters, search in titles and inside answers, Dan's lines, the `admin.jobs` and `rail.open` frames.
- `server/relay/test/rail.test.mjs`: the rail frame's `admin` and `rail.open admin`.
- `server/gate/src/frames.rs`: the frame checks.
- `app/ui-check/rail.mjs`: shield states (settled after seen or 15 min), chip, Now and Jobs tabs,
  search, filters, Show all, open a kept job's answer or request, long press and double click,
  on the phone and the PC.
