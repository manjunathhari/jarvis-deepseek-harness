# Searching Dan's history

Written by Dan (DSH admin chat, history-search patch, 9 Dec 2026), brought into the repo
with review fixes.

"When did we discuss the EV charging notes?" should be a search, not a guess.

## What it is

One SQLite file with full-text search (`node:sqlite` and FTS5, no dependency) at
`$DSH_HOME/jarvis-history/history.db` (`JARVIS_HISTORY_DIR` moves it), filled from the chat
log the relay already writes, `jarvis-chat/chat.jsonl`: both sides of the conversation,
every device, already redacted there. Nothing new is recorded.

- Lines are taken by their id, once each. The chat log keeps only its last 500 lines and
  rewrites itself now and then; the index is not thrown by that (Dan's draft read it with a
  byte cursor, which stopped for good after the first rewrite).
- The index keeps lines for **90 days** (`JARVIS_HISTORY_DAYS`), longer than the chat log
  itself, and then drops them. `JARVIS_HISTORY=0` turns it off.
- The turn log (`jarvis-activity/turns-*.jsonl`) is not indexed: its turns are already in
  the chat, so every hit came twice, and it is kept only 14 days on purpose.
- It is read every five minutes and before each search, never on the live path.

## The tools (Dan only)

`history_search(query, days?, who?, limit?)`: every word must appear; the last one may be
a prefix, so "charg" finds "charging". `who` narrows to the user or Dan. It answers with the
time (UTC), who said it, the device, and the words around the match. The query is reduced
to plain words, so nothing in it reaches SQLite as search syntax.

`history_status()` says how many lines are indexed and for how long they are kept.

## What it is not

It searches the conversation, not Dan's long-term memory (`recall`), not tool output, and
not files (`documents_find`). Something the user asked Dan to forget in memory can still be
in the chat, and so in this index, until it ages out. To clear it at once, delete
`jarvis-history/history.db` (it is rebuilt from the chat log's last 500 lines).
