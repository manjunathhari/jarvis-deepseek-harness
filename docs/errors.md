# The error book

One place that keeps what goes wrong on the server, the PC and the phone, so Dan (and the user)
can ask "what went wrong in the last hour?" and get one answer.

It started as a plugin Dan built by hand on the server on 8 Dec (`jarvis-errors`). Plugins added
at runtime are dropped on the next start (see the entrypoint), so it now lives in the relay:
same store folder, same tools, plus the PC and phone halves.

## What goes in

| Source | How | Kinds |
|---|---|---|
| The relay's activity log | Read every minute with a byte cursor per day file (`$DSH_HOME/jarvis-activity/*.jsonl`): nothing read twice, a half-written last line read next time | `tool.<name>` (a failed tool call), `turn.failed` (a failed reply, with its device) |
| The PC and the phone | `errors.report` frames (relay-protocol.md) from a queue on disk (`errlog.rs`) | `panic` (fatal, from a Rust panic hook), `page.error` / `page.rejection` (the orb's or phone's page), `link.refused` (the token was refused, once per refusal), `link.offline` (info: the link was down 2 min or more), `errors.dropped` (the queue was full) |
| Alfred (relay, `alfred-model.ts`) | When alfred-gate's model probe fails before a job, or a job stops after a failed model call (the gate's `model_failure`) | `alfred.model.call.failed`, source `alfred`: message `<provider> <status> <code> (model <id>)`, detail where it happened, the provider's reason and request id; never the user's words |
| Dan, by hand | `errors_report` | `report` (or a kind he names), for a fault with no log line of its own |

## The device queue (PC and phone)

- Every error is one JSON line in `errors-queue.jsonl` in the app's log folder, written and
  synced at once, so a crash right after loses nothing. A panic is written by the hook before
  the default handler runs, without waiting on any lock.
- After every `ready` (and on each `pong`, every 15 s) the app sends the oldest 20. The relay keeps
  them and answers `errors.ack` with their ids; only then are they removed from the file. A batch
  with no answer in 30 s is sent again; the relay keeps each id once (stored as `device:id`, so two
  devices never clash). Every entry that reaches the relay is acknowledged, also one that is empty
  once cleaned and all of them when the book is off, so no device resends a batch forever; only a
  failed database write goes unacknowledged.
- The panic hook appends without waiting if the queue's lock is busy; a line torn that way is
  skipped when the queue is read.
- Offline (airplane mode, no network, the server restarting) the queue just waits; entries keep
  the time they happened, not the time they arrived.
- At most 500 entries wait; past that the oldest go, and one `errors.dropped` entry says how many.
- Pages can file only `page.*` kinds, as warn or error, at most 10 a minute.

## The store

SQLite (`node:sqlite`, no dependency) at `$DSH_HOME/jarvis-errors/errors.db`
(`JARVIS_ERRORS_DIR` moves it; `JARVIS_ERRORS=0` turns the book off). Tables are prefixed `book_`.

On first open it imports, once, what Dan's hand-built plugin kept in the same file (its `entries`
table: 55 entries and the 7 faults he seeded on 8 Dec) as `legacy:<id>` entries, and takes over its
activity-log cursors so those lines are not counted twice. His tables are left untouched; the old
`ingest.token`, `errors.json` and plugin files in that folder are no longer used.

- Entries are kept 14 days, day counts 90 days; at most 50,000 entries and 400 classes, oldest first.
- Redaction happens before a row exists: keys, tokens, emails, card and phone numbers
  (activity.ts `redact` plus phone numbers). Messages are cut to 400 characters, details to 1,000.
  Nothing the user said is stored: only the system's own error strings.
- A class (fingerprint) is the kind plus the message with quoted names, ids, hex and numbers taken
  out, so "Could not move w-12" and "Could not move w-99" are one class with a count.

## Tools (Dan only)

| Tool | Does |
|---|---|
| `errors_find` | Entries newest first, by `hours`/`days`, lowest `severity`, `source` (pc, phone, relay, server or a device name), `kind`, class `key`, or `text` |
| `errors_summary` | Classes over `days` (1–90): counts, sources, worst severity, which are new |
| `errors_report` | File one by hand |
| `errors_forget` | Delete a day (`today`, `yesterday` or YYYY-MM-DD, UTC), a class, or everything older than N days; only with `confirm: true` |

`health_check` has a `relay.errors` line: errors of the last 24 h; it warns on anything fatal, or on a
new class once it has happened 3 times (one new message after a release is not a warning).
`errors_forget` also corrects each class's first and last time and sample from what is left.

## The Errors panel

Written by Dan (DSH admin chat, 9 Dec 2026). `errors_panel` gives the user an address: a page
served by the admin screen's web server (`/jarvis-errors/panel`, data at
`/jarvis-errors/panel/panel.json`), reachable on the tailnet only, like the live browser view.
It shows the busiest classes (and which are new), the newest entries, and filters for period
(up to the 14 days entries are kept), source, severity and words, refreshing every 5 seconds.

- Read-only: nothing on the page writes to the book.
- It serves only the cleaned message, class and sample, never an entry's `detail`.
- The page writes everything as text (no HTML from the book), with `nosniff` and `no-store`.
- Like the live browser view, anyone who can open the admin screen's address can open it.
- The class table counts whole days (the book keeps day counts); entries use the exact hours.
