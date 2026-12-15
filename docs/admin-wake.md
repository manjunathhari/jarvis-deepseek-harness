# Admin Queue wake

Dan hands requests to the DSH admin session as files in the document library's `Admin Queue`
folder (`/data/dsh/jarvis-documents/library/Admin Queue/`). The admin is a DSH session and only
runs when something delivers it a message, so on its own it saw a new request only on its
30-minute schedule ("Admin Queue watch — approved requests"). The relay now wakes it within a few
seconds of a request becoming approved (`server/relay/src/admin-wake.ts`).

## What triggers a wake

- The relay watches **only** `Admin Queue`, by file event (`fs.watch`), never by a polling loop.
  `Admin writes` and `Admin Replies` are never watched, so the admin's own answers cannot wake it.
- After a burst of changes is quiet for 2 s (or 10 s at most), it reads the `State:` line of each
  `.md` request. Nothing past that line is read, and nothing is ever written in the library.
- It wakes the admin when some file **is approved now and was not before**. That covers a new
  approved file and an existing request whose State changed to approved. It does not wake for:
  - a request still "awaiting your word";
  - edits to an already-approved file;
  - the `admin-queue-answered-requests-*` index;
  - rules or instruction files;
  - dotfiles and temp files.
- **Messages from Dan.** There is no separate Dan-to-admin message path. The relay's inbound
  path (`index.ts`) carries messages from the user to Dan only. Dan's channel to the admin is the
  Admin Queue file itself (`documents_save` with folder "Admin Queue"), so the file event is also
  the message event.

## How the admin is woken

The relay calls DSH's schedule service, `schedule.run({ id })` (the Automation page's "Run now"),
on the task named by `JARVIS_ADMIN_WAKE_SCHEDULE`. The task's own target decides which session is
woken, and its prompt is the text the admin receives. DSH then does the following:

- queues the message after any running turn (it never interrupts);
- loads the admin session if it is not loaded, so it works when the session is not focused;
- records a receipt in the task's history.

Run now works on a **paused** task (checked on DSH 0.2.2-rc.5), so the wake task is kept paused
and never fires on a timer of its own.

Set it up on the admin side, in runtime state (not in the repo):

1. Create a paused task "Admin Queue wake — event". Its target is the admin worker session (verify
   the id in `/data/dsh/storages/schedule.json`). Its prompt is: "Admin Queue check triggered by
   an Admin Queue change. List Admin Queue, read the newest answered index, act on approved
   requests not answered, write any answers to Admin writes; do nothing if there is nothing new."
2. Put its id in `JARVIS_ADMIN_WAKE_SCHEDULE` and restart the brain. The start log says
   `admin wake on (<folder> -> schedule <id>)`.

## The admin worker's folder

The admin worker session's working directory must be on `/data` — today
`/data/dsh/jarvis-documents/library/Admin writes` — because `/home/jarvis` is wiped on every
restart. On 15 December the 10:20 wake's turn failed at once because its working directory
`/home/jarvis/Admin writes` had been removed by a restart.

## Bursts, busy admin, restarts

- One burst gives one wake. Only one wake is asked for at a time. An approval that arrives while
  a wake is being asked for gets one follow-up wake.
- While the last wake is still queued or running, or within 60 s of it, DSH answers
  `schedule_execution_pending`. The relay then retries every 30 s for up to 20 minutes, then
  leaves it to the timer fallback.
- The relay keeps what it has seen in `$DSH_HOME/jarvis-admin-wake.json`. At start, an approval
  made while it was down, or a wake that was never admitted, gives one wake. The very first start
  only records the folder.
- The log has one line per wake, with its source and the file names. Request text is never logged.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `JARVIS_ADMIN_WAKE_SCHEDULE` | empty (off) | Id of the DSH schedule task to run on a wake. |
| `JARVIS_ADMIN_WAKE` | on | `0` turns the wake off. |
| `JARVIS_ADMIN_QUEUE_DIR` | `<library>/Admin Queue` | The folder to watch. |

`health_check` reports the wake as an `admin.wake` line: `ok` when healthy, `warn` when the last
attempt gave up while busy, could not find the wake task, or failed, and `skipped` when the wake is off.

## The 30-minute fallback

Keep "Admin Queue watch — approved requests" running until the wake task's receipts show event
wakes arriving. Then pause it from the Automation tasks page (or with `schedule_edit` and
`active: false`), or delete it. Pausing it does not affect the event wake, which runs its own task.

## Tests

- `server/relay/test/admin-wake.test.mjs` covers:
  - the State line and file filter;
  - a new approved file, bursts, awaiting to approved;
  - the answered index, Admin writes and rules files;
  - pending retries and giving up;
  - a follow-up wake;
  - restarts (approval while down, unadmitted wake);
  - a folder created later.
- Checked once by hand against real DSH 0.2.2-rc.5 with the mock model:
  - a paused task was delivered and the session created;
  - a second approval within 60 s was retried and admitted;
  - the index and Admin writes were ignored;
  - an approval made while DSH was stopped woke the admin once at the next start.
