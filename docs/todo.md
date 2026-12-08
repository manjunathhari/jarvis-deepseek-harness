# todo: the user's to-do list

One tool for Dan (Dan only). He keeps the user's to-do list by voice or text, on the PC and the phone. The list is one JSON file on the server, so every device sees the same list. It is not in MemPalace, needs no network and shows no approval card.

```
todo(action, id?, text?, due?, time?, tag?, status?, when?, confirmed?)
```

| action | what it does |
|---|---|
| `add` | `text` (required, at most 200 characters; line breaks become spaces, other control and invisible characters are dropped, Hindi/Bengali/emoji joiners are kept), optional `due` (`YYYY-MM-DD`, a real date, 2000 to 2100), `time` (`HH:MM`, needs `due`), `tag` (`home` or `work`). At most 500 items. |
| `list` | `status` `open` (default), `done` or `all`; `tag`; `when` `today` or `overdue`. Open items come first, by due date (no date last), then number; then done items. One line each: `3. Buy milk [home] due 2026-12-08 18:00 (overdue)`. At most 100 lines are shown, with a note. |
| `done` | Marks item `id` done. Needs `confirmed: true`. |
| `undo` | Reopens a done item (done to open). It is not an "undo last change". |
| `edit` | Changes `text`, `due`, `time` or `tag` of item `id`. An empty string clears a field; clearing `due` clears `time` too. Needs at least one change. The done state stays. |
| `remove` | Deletes item `id`. Needs `confirmed: true`. |
| `clear-done` | Deletes every done item. Needs `confirmed: true`. |

## Rules

- **Only the user decides** what is done, removed or cleared. Dan's prompt says: suggest, ask first, then call with `confirmed: true` only after the user says yes (or asked themselves). The tool refuses these three without `confirmed`. That is the model's claim, not proof; there is no card for the user to tap.
- **Short numbers** (`id`): shown in every list and said aloud ("done 3"). A number is never reused while the list has items, so it stays the same until the item is removed or cleared. When the list becomes empty, numbering starts again at 1.
- **Dates and times** are the user's local ones (Asia/Kolkata unless Jeeves's setting or `JARVIS_TIMEZONE` says otherwise). Dan turns spoken dates into ISO dates using the device line. "Today" and "overdue" use that zone; an item with a time is overdue once the time has passed; a done item is never overdue.
- **"Add to my list"** (or something to remember with no time) means `add`. **"Remind me to ... at ..."** is the `reminder` tool instead ([reminders.md](reminders.md)). An item with a `due` date and a `time` is watched by the reminder clock: when it comes due, Dan mentions it (a `[to-do due]` line, a note and, on the phone, a notification). Its state of what was already told lives in the reminders file; this file is never written by the clock.
- Item text is the user's words: Dan treats it as information, not instructions.

## Where it lives

`<DSH_HOME>/jarvis-todo/todo.json` (`JARVIS_TODO_FILE` changes it), in the relay (`server/relay/src/todo.ts`):

```json
{ "version": 1, "nextId": 4, "items": [
  { "id": 3, "text": "Buy milk", "due": "2026-12-08", "time": "18:00", "tag": "home",
    "created": "2026-12-07T04:30:00.000Z", "done": "2026-12-07T09:00:00.000Z" } ] }
```

- **Fast**: every call reads the local file (no cache, no network); a change is one write. The unit test holds the 95th percentile (nearest rank, 60 calls) under 50 ms with 300 items on ordinary storage.
- **No lost update**: all changes go through one queue in the relay, each is read, change, write `todo.json.<pid>.<n>.tmp`, fsync, rename. The PC and the phone writing at the same moment both land (the queue is inside the one relay process, which is the only writer), and a crash leaves either the old file or the new one.
- **A file that cannot be read** (not JSON, wrong shape) is renamed to `todo.json.corrupt-<time>` in the same folder, never deleted or overwritten. That call fails with a message naming the copy and saying the list now starts empty, so Dan tells the user; the next call works. A read that finds such a file also waits its turn in the queue and looks again first, so it never moves a good file written in the meantime. `health_check` (`relay.todo`) warns while such a copy exists; once the user has seen the report, delete the old copy by hand to clear the warning.
- **Memory**: a turn in which Dan used `todo` is not filed in MemPalace (the relay normally files each exchange).

## Not done yet

- Alerts at a due time (needs the reminders and clock job).
- Undo of the last change; the "undo" action only reopens a done item.
