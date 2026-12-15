# Conversations and the artefact tray

Asked for by Manj on 11 Dec 2026 (mock board approved the same day, with one current
conversation shared by the PC and the phone).

The tray answers one question: **what came out of this conversation?** Never "what has Dan
ever made?".

## What a conversation is

An id (`c-YYYYMMDD-xxxxxxxx`), a title (its first request, cut to 40 characters, which the
user may rename), when it started, its chat lines and the artefacts made in it. There is one
**current** conversation, shared by the PC and the phone, because Dan has one brain. Both
devices show the whole chat: a line said on the phone appears on the PC too, and the other
way round ([relay-protocol.md](relay-protocol.md#chat-history)). Until 12 Dec each device
showed only its own lines (PR 54); `JARVIS_SHARED_CHAT=0` on the relay brings that back.

Every artefact records the conversation that made it, and optionally a **parent** (Dan's
`open_artifact` takes `parentId` for something built inside another artefact, such as a
journal shortlist for a draft). The tray nests a child one level under its parent.

## On the devices

- **Phone**: the tray button at the far left of the header (its badge counts this
  conversation's artefacts), or a swipe in from the left edge. The drawer covers the page
  over a dim backdrop and never sits beside a card. The backdrop, ✕, Esc or a swipe left
  closes it. The title strip under the header shows the conversation's name; tap it to
  rename.
- **PC orb, full (maximized) view**: the tray is docked at the right edge under the title bar,
  open by default, beside the orb and chat (it covers nothing and has no backdrop). Opening an
  artefact leaves it open. » or Ctrl+B folds it to a thin rail with the count; the rail or
  Ctrl+B brings it back. Open or folded is remembered on the PC (`dan.trayDock`). The chat
  header shows the conversation's name in place of "Chat"; click it to rename.
- **PC orb, normal view**: the tray button under ⚙ (with the count), or Ctrl+B, pulls the tray
  out beside the orb. The app first asks Rust (`orb_side_tray`) to make the window 340 px wider:
  on the left when there is room, so the orb stays where it was on screen, else on the right.
  ✕, the button, Ctrl+B or Esc pushes it back and the window narrows. Any change of view pushes
  it back too.
- The tray has the glass look of Dan's other windows: hairline edges, quiet line icons, and no
  scrollbar track; a small red handle rides the list only while the pointer is over it.

The drawer lists, in order:

1. this conversation's artefacts: kind, when made, latest version; children under their
   parent. The user's deletions are folded under "Deleted by you (n)", each with Restore;
2. earlier conversations, filed by date (see [Organising and search](#organising-and-search));
3. one **+ New conversation** button.

Tapping an artefact closes the drawer and opens it on that device at its latest version
(the existing card on the phone, the artefact panel on the PC); its earlier versions are on
the card as before. An artefact already open on that device comes to the front. Long-press
(phone) or right-click / ⋯ (PC) gives Open and Delete.

**New conversation** asks nothing: the chat on both devices clears, the tray is empty, and
Dan starts a fresh brain conversation (`jarvis-main-N+1`) at his next turn, told only that
the user started afresh. Long-term memory (MemPalace) and files are untouched. Pressed on an
empty conversation it reuses it, and a blank conversation left behind is dropped.

**Reopening** an earlier conversation makes it current again on both devices: its lines and
its tray come back as they were. Dan also starts a fresh brain conversation, handed a note
with that conversation's last 12 exchanges and the ids of its artefacts, so he can carry on
and revise them.

## Organising and search

Asked for by Manj on 15 Dec 2026 ("conversation storage getting lengthy... topic wise or date
and monthwise and a search for particular doc or artifact"). Phase 1 of the plan
(https://claude.ai/artifact/DrFuaWHunqcftnmHftpGiT); topics, pins and archiving are Phase 2
(below).

### Filed by date

Earlier conversations are folded, newest first:

- **Today**, **Yesterday** and **This week** (open);
- each earlier **month of this year** (shut);
- each **earlier year** as one fold with its months inside.

Inside a month, conversations that made something come first; the ones that made nothing are
folded under "Quick chats, nothing made". Months are local time (`JARVIS_TIMEZONE`, default
Asia/Kolkata). The `tray` frame lists the newest 300 earlier conversations in full and only
counts the rest by month (`older: [{month, count}]`); opening such a month asks for it
(`tray.do month`, answered by `tray.month` with up to 500 rows). There is no cap of 60 any more.

### Series: conversations Dan started

A conversation that began with Dan speaking unasked (a reminder going off, Alfred's plan or
receipt, a helper or evidence report) is marked with that **source** (`reminder`, `alfred`,
`helper`). These are not filed by date: each source is one fold at the top of the list
("🔁 Reminders", "🔁 Alfred's jobs", "🔁 Helpers"). As soon as the user says something in it,
the mark is dropped and it files by date like any other. Jeeves's meeting and the morning brief
do not write chat lines today, so they start no conversation and have no series.

### A new conversation after a quiet spell

When nothing has been said or made in the current conversation for **3 hours**, the relay
starts a new one by itself (checked once a minute, never during a reply, an approval card or a
pending switch). Dan gets a fresh brain conversation at his next turn with a short note: that
it went quiet, the earlier conversation's title, and its last exchanges, to use only if the user
refers back. An empty conversation is never replaced. The gap is chosen at the bottom of the
tray (never, 1, 3, 6 or 12 hours); the server keeps the choice in `index.json` (`gapHours`),
so the PC and the phone share it.

### Search

A search box at the top of the tray (Ctrl+K on the PC) finds, across every conversation:

- **artefacts and notes** by title and by their words (HTML, SVG and code are reduced to plain
  text, up to 200,000 characters of the latest version), each with the conversation it was made in
  and, for a word match, the words around it;
- **conversations** by title or by what was said in them;
- **lines said in chat** (both sides), with the words around the match. Tapping one reopens its
  conversation and scrolls to the line, which glows.

Kind chips (Documents, Pictures, Diagrams, Apps, Notes) narrow it. Typing waits 220 ms before
asking; Enter asks at once; Esc clears. Deleted artefacts are found and say so.

The **Artefacts** tab lists everything ever made, newest first, with a count per kind; a kind
narrows it.

Behind it is a SQLite full-text index (`search.db` in the conversations folder, FTS5,
accent-insensitive). It is built from the conversation files and the artefact and note stores
15 seconds after start when missing or from an older layout, then kept current as lines,
artefacts and notes are added. It is only an index: deleting it loses nothing, and it is
rebuilt. `JARVIS_TRAY_SEARCH=0` turns it off. Dan has the same search as a read-only tool,
`tray_search` (query, optional kind), for "find the document about…".

## Titles, topics, pins and the Archive

Phase 2 of the plan (Manj said "good to go phase 2" on 15 Dec 2026; topics decided as "Dan
suggests, you can change").

### Dan's title and topic

Once a conversation is no longer current, or has gone quiet (the gap above), the relay asks
DeepSeek Flash once for a short title (2 to 6 words, at most 40 characters) and a topic from the
user's list (`tray-namer.ts`). It sends the last 16 chat lines (at most 800 characters each,
6,000 in all) and the titles of what was made; the prompt says the quoted text is data, never
instructions. The answer is JSON, cleaned, and kept only if it is on the list. One conversation
is asked about per minute, newest first.

- A title the user gave (rename) is never replaced; a topic the user chose is never replaced.
- Each conversation is asked about once. A failure is tried again on later minutes, then given
  up after 3 tries.
- Conversations Dan started (a source) get their topic from the source with no model call:
  reminders are Home, Alfred's jobs Projects, helpers Research.
- "Earlier work · …" conversations and empty ones are skipped.
- The relay logs `Dan filed "<old>" as "<new>" (<topic>)`. `JARVIS_TRAY_NAMER=0` turns it off;
  with no `DEEPSEEK_API_KEY` it is off. `JARVIS_TRAY_NAMER_MODEL` / `_URL` change the model or
  address.

### Topics

The list starts as Work, Health, Projects, Home, Research, People and is the user's: the ✎ chip
opens an editor where a topic is renamed in place, removed, or added (1 to 12 topics, each up to
24 characters, no two the same). Each change is saved at once (`tray.do topics`): a list of the
same length is a rename, and conversations follow the new name; a removed topic leaves its
conversations with none. Chips under "Earlier conversations" filter the list by topic (months
the server only counted are not filtered; the search finds those). Each row shows its topic,
and the current conversation's topic sits beside "This conversation" (tap to choose).

### Pins, the menu and the Archive

Long-press (phone), right-click or ⋯ (PC) on a conversation: **Pin to the top**, **Rename**,
**Topic** (or None), **Archive**. Pinned conversations head the list in a "📌 Pinned" fold and
never go to the Archive. A conversation untouched for **90 days** (nothing said, made or opened),
or archived by hand, moves to the "🗄 Archive" fold at the bottom; the tray only counts them
(`archivedCount`), and opening the fold asks for the list (`tray.do archived`, answered by
`tray.archived`, up to 500). Nothing is deleted: search still finds archived conversations and
says so, and opening one, or "Take out of the Archive", brings it back with a fresh 90 days.
Archiving a pinned conversation unpins it; pinning an archived one takes it out.

Artefacts can be **starred** from their menu (★ before the title). A starred artefact heads the
Artefacts tab and the newest-first list.

## Which request made it

Each artefact remembers the request (chat turn) that made it, and the last five later requests
that made a new version of it (`update_artifact`; a live view's in-place refresh does not
count). A helper's artefact names the request that started the helper, and Alfred's plan and
receipt the request that started his job (both land later, while other requests run); their own
revisions are not put on whatever request is running then. Alfred's Jobs board belongs to no
request. Artefacts made before this was added have none.

- In the chat, Dan's reply carries a chip for each artefact its request made (**made**) or
  changed (**updated**). Tapping a chip opens the artefact.
- In the tray, each artefact has a "↳ from" line quoting the request (up to 80 characters).
  Tapping it scrolls the chat back to that request, and the request and Dan's reply glow for a
  moment. On the phone the drawer closes first. On the PC's normal view the full view opens
  first, because that is where the chat is. Deleted artefacts get no chip.

### Action chips

What Dan did in a reply besides making an artefact also gets a chip under that reply, after
the artefact chips: a quieter, dashed chip that is not a button (relay `src/actions.ts`).

| Kind | Tools | Chip |
|---|---|---|
| 🌐 web | `browse_open`, `lookout_read`, `lookout_capture` | opened / read / captured bbc.co.uk (the host only) |
| 🔎 search | `lookout_search`, `web_search`, `lookout_news` | searched “…”, headlines |
| 💾 file | `fs_write`, `fs_append`, `fs_copy`, `fs_move`, `fs_mkdir`, `fs_delete`, `evidence_save_pdf` | saved report.pdf (the file name only) |
| 📚 document | `documents_save` | filed its title |
| ☀️ room, 🧭 work, ▶️ video | `morning_open`, `work_open`, `yt_play` | opened Morning Room, playing DW |
| ⏰ reminder, ✅ to-do | `reminder`, `todo` (not list or settings) | reminder: its text, ticked off |

- Only Dan's own calls that succeeded, in the reply running then. A helper's or Alfred's work
  shows through its artefacts. Reads, lists and window moves are not chips.
- At most 8 per reply, no repeats, each label one plain line of up to 60 characters. Only the
  host of an address and the name of a file are kept, never a call's other arguments or result.
- The relay sends `{type:"actions", requestId, actions:[{kind,label}]}` each time one is
  added, and keeps them on Dan's chat line (`actions` in `history`), so a reopened app shows
  them again. The gate allows only the kinds above and short plain labels.
- Replies from before this was added have none.

### Notes in the tray

Dan's notes (`open_window` kind `note`) are kept too (relay `src/notes.ts`), so a note made on
the phone can be opened on the PC and the other way round. Before, a note lived only in the
window on the device that showed it, and its chip was a label.

- Each note is saved when Dan opens it, whether or not the device confirmed it, in
  `$DSH_HOME/jarvis-notes/note-<12 hex>.json` (`JARVIS_NOTES_DIR` moves it): title, text, text
  style, times, and the windows that show it. `update_window` on any of those windows changes
  the kept note. The newest 500 are kept.
- It is filed under the running request like Dan's own artefacts, so the tray lists it (kind
  `note`, 📝) and his reply gets a chip for it. Tapping the chip or the row sends
  `tray.do show` with the note's id; the relay opens a note window at the front on the device
  that tapped (a copy already open there is closed first). One open on the other device stays.
- Delete and Restore work as for artefacts. `list_artifacts` does not list notes.
- The gate accepts `note-` ids in `tray` and `tray.do`, always as type and kind `note`.
- The PC note window has a Copy all button in its header (the phone's card already had one).

## Rules

- Only the user changes the tray. Dan has no tool to delete, move or rename a tray item, and
  his rules say never to do it on his own (`ARTIFACT_RULES`). A `tray.do` frame comes only
  from a device, through the gate.
- A delete is a mark (`deletedAt`): the artefact's file and all its versions stay, it is still
  listed under "Deleted by you" in the conversation that made it, and Restore brings it back.
- `list_artifacts` lists this conversation's artefacts (deleted ones flagged); with `all` true,
  the 20 most recent from every conversation, as before.

## Where it is kept

`$DSH_HOME/jarvis-conversations/` (`JARVIS_CONVERSATIONS_DIR` moves it):

- `index.json`: the conversations, which one is current, and for each artefact id its
  conversation, parent, deleted time, star, the request that made it and the later ones that changed it;
  each conversation's topic (and who chose it), pin, archive mark and last opening; the topic list. The artefact files in `jarvis-artifacts/` are never
  changed by this.
- `<id>.jsonl`: the chat lines of one conversation (every device), up to 2,000.

The chat log (`jarvis-chat/chat.jsonl`) is still written as before (history search reads it).

### The first start: grouping what was already there

With no `index.json`, the relay groups the existing chat lines and artefacts once:

- the chat lines kept so far are split into conversations wherever nothing was said for
  **3 hours**, each titled from its first request;
- each artefact joins the conversation that was running when its first kept version was
  made;
- artefacts older than the oldest chat line go into one "Earlier work · <date>"
  conversation per day.

Nothing is deleted and no artefact file is touched. The most recent part becomes the
current conversation, so Dan carries on where he was. A broken `index.json` is never
silently replaced: it is kept aside as `index.broken-<time>.json` and the warning is
logged.

## Speed

The tray frame carries titles, kinds, versions and times only. The relay reads every
artefact file once (on the first tray), then keeps those summaries in memory. Twenty
artefacts are drawn in a few milliseconds on both pages (`app/ui-check/tray.mjs`).

## Tests

- `server/relay/test/conversations.test.mjs`: the store, the first-start grouping, delete,
  rename, restart, speed.
- `server/gate` `tray_frames`: what the gate lets through.
- `server/relay/test/notes.test.mjs`: the note store, restart, pruning, the tray listing.
- `app/ui-check/notes.mjs`: the note chip on phone and PC asks for `show`; the PC note window copies.
- `server/relay/test/tray-organise.test.mjs`: month counts, quiet gap, series marks, the search
  index, rebuild, `tray.do` parsing.
- `server/relay/test/tray-topics.test.mjs`: the topic list and renames, Dan's suggestion (never
  over the user's own, retries), the namer's input and parsing, pins, the 90-day Archive, stars.
- `app/ui-check/tray-topics.mjs`: chips, badges, Pinned and Archive folds, the conversation menu
  (long-press, right-click, ⋯), the topic editor, stars, on phone and PC.
- `server/gate` `tray_search_months_and_gap`: the new frames.
- `app/ui-check/tray-organise.mjs`: date, month and year folds, series, a counted month fetched,
  the gap choice, search (debounce, chips, Esc, Ctrl+K, a found line glowing), the Artefacts tab.
- `app/ui-check/tray.mjs`: both pages in Chromium (drawer, nesting, delete/restore, rename,
  new, reopen, 20 artefacts, edge swipe, light theme).
- `server/test/fake-pc.mjs` "a note made on the phone opens on the PC from the tray", and "tray": end to end through DSH, the relay and the gate.
