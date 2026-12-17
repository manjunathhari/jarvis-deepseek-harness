# Reminders and a clock for Dan

Dan reminds the user instead of asking them to remember: "remind me at 7 to take the tablets", "remind me to call Amma tomorrow at 10", "every weekday at 7:30 start the morning review", "in an hour check the pull request". Built in the relay (`server/relay/src/reminders.ts`), Dan only, no approval card, nothing in long-term memory: the file is the record.

## The tool: `reminder`

| action | what it does |
|---|---|
| `add` | `text` (required, at most 200 characters), `when` (required), `repeat` (`none` default, `daily`, `weekdays`, `weekly`, `days`), `days` (for `days`, or `weekly`: `["mon","thu"]`), `tag` (`home`/`work`), `task` (optional short instruction from the user, at most 200 characters, carried out when it fires), `wake` (fires in quiet hours too). Answers with the next fire time, which Dan says back in one line. |
| `list` | Upcoming reminders with the next fire time and how often, plus fired one-offs not yet marked done (for a day), and the quiet hours. `tag` filters. |
| `edit` | `id` plus any of `text`, `when`, `repeat`, `days`, `tag`, `task`, `wake`. A new time re-arms it (fired, done and waiting states are cleared). Empty `task`/`tag` clears them. |
| `cancel` | `id`; needs `confirmed: true`. Dan asks first unless the user asked. No card. |
| `done` | `id`: a one-off is handled (if it has not fired yet, it will not). A repeat is refused: cancel it instead. |
| `settings` | `quiet_start`, `quiet_end`, `device` (`auto`/`pc`/`phone`), `mode` (`speak`/`show`); with none, it says the current ones. |

`when` is one of: a local time `2026-12-09T10:00` (or with a space) in the user's zone; `19:00` (the next 19:00, today or tomorrow); `+60m`, `+2h`, `+1h30m`, `+1d`, `in 2 hours` (from now, to the whole minute); or an ISO time with `Z` or an offset. For a repeat, `when` gives the time of day (and the day, for `weekly` without `days`). A one-off in the past is refused with today's date and time so Dan can work out the right date.

The time zone is the same as the to-do list and the morning review: Jeeves's zone setting (from the device line), or `JARVIS_TIMEZONE`, default Asia/Kolkata. Times are stored as absolute instants plus the repeat rule as a local `HH:MM`, so a repeat follows the wall clock across DST.

## Firing

The relay's reminder clock checks every 5 s (`JARVIS_REMINDER_TICK_MS`), at once when a device connects, and after every change. It uses the harness scheduler's time-zone helpers and catch-up rules (`scheduler.ts`); that scheduler runs fixed daily or weekly jobs (Jeeves, the morning review, the nightly map check), and reminders are a queue of their own items beside it.

1. **Claimed first.** A reminder whose time has come is marked `pending` in the file before anything is said, so a restart part-way never fires it twice or loses it. A repeat moves on to its next time after now: missed days catch up **once**, never as a burst.
2. **Where it goes.** Settings `device`: `auto` is the device the user last talked to Dan on, else the PC, else the phone; `pc`/`phone` prefer that one and fall back to the other. With **no device connected** it stays pending and goes out at the next connection, marked `(late, 1 h 20 min)`.
3. **What happens**, all from the relay's code, not the model: a note window (`w-rem-...`, "Reminder" or "2 reminders") opens on that device; on a phone, a `reminder` frame makes the app raise an **Android notification** on its own "Reminders" channel (sound, shows with the screen off). Then Dan is told one line per reminder, `[reminder] 19:00 take the tablets` (with `(late, ...)` and `| task: ...` when they apply), or `[to-do due] 18:30 3: buy milk`, in a short turn of his own (the same way a helper's news arrives), or at the start of the user's next request if one is running. He says it in one short sentence and, if there is a task, does it and reports in one line. It counts as delivered only once the device has shown the note (its window ack); if it has not, the reminder stays waiting, Dan is not told, no notification is sent, and the clock tries again after 30 s (or at once when a device connects).
4. **Quiet hours** (default 23:00 to 07:00): a reminder that comes due then waits until they end, unless it was set with `wake`. Equal start and end turns them off. Waiting for quiet hours does not count as late.
5. **Same minute**: everything due goes out together, in time order then by number, in one note and one turn.
6. **Speak or show** (Settings): `show` skips Dan's turn (only the note and the notification), except for a reminder with a task, which needs Dan.

A one-off stays in the list as "fired, not marked done" for a day; handled one-offs are dropped from the file after 30 days.

## To-do items with a time

The same clock reads the to-do list ([todo.md](todo.md)) on each check. An open item with a `due` date and `time` that has come due is told once (a new date or time is told again). Items that were already past when this started (the first check) are not told. What was told is kept in the reminders file (only for items still open with that date and time, so the list cannot grow); the to-do file is only read.

## Where it lives

`<DSH_HOME>/jarvis-reminders/` (`JARVIS_REMINDERS_DIR` changes it):

- `reminders.json`: `{ version: 1, nextId, items: [{ id, text, repeat, days?, time?, zone, next, tag?, task?, wake?, created, pending?, fired?, done? }], todo?: { since, told, pending } }`. Same handling as the to-do file: every call reads it (no network, well under 50 ms), every change goes through one queue (temp file, fsync, rename), and a file that cannot be read is set aside as `reminders.json.corrupt-<time>` and reported, never wiped. Numbers start again at 1 when the list empties.
- `settings.json`: `{ quietStart, quietEnd, device, mode }`, changed from Settings (`reminders.set`) or by Dan (`settings` action). Harness settings, not memory.

A turn in which Dan used `reminder` is not filed in MemPalace.

## Apps

- **Settings** on the orb and the phone: a Reminders section (quiet from/until, device, speak or show).
- **Phone**: needs the app build with `DanReminders.kt` (`app/android/kotlin/`) for the notification. An older APK still gets the note window and Dan's voice; it just shows no notification. The notification uses the existing notification permission (asked when "keep Dan running" is on).
- **PC**: reminders work on the current app (note window and voice); the Settings section needs the new build.

## Tests

- Unit: `server/relay/test/reminders.test.mjs` (time zones and DST, repeat rules, catch-up, quiet hours, bad input, the file, firing order, to-do alerts, the clock).
- Gate: `frames::tests::reminder_frames`.
- End to end (`server/test/fake-pc.mjs`, mock model): two reminders for the same minute (one with a task) and one for tomorrow; list; cancel by number; at the minute the phone gets the note and the notification frame and Dan runs the health check.

## Text over the limit (Jeeves J-45, 17 Dec 2026)

A reminder text (or task) over 200 characters is still refused, never cut silently, but the
refusal now says how long it is, the limit, how much to cut, and gives a suggested cut that fits
(ending on a whole word, `suggestCut`), so Dan can send it again at once. Measure: `reminder`
failures in Dan's activity log, before and after.
