# The yardstick: an eval set and `run_eval`

Part of the [Quality loop](quality-loop.md).

Written by Dan (DSH admin chat, 9 Dec 2026) and brought into the repo with review fixes
(see "How a case runs" below).

Dan cannot tell whether a change helped. This is the small, honest way to find out: ten
cases taken from real work, run as test turns, graded on things that can be checked
without judgement, with everything else shown to a human.

## What a case is

One JSON file in `$DSH_HOME/jarvis-eval/cases` (`JARVIS_EVAL_DIR` moves the `jarvis-eval`
folder; runs go to its `runs/`). Ten ship with the relay (`SEED_CASES` in
`server/relay/src/eval.ts`) and are copied in once; a case edited on the server is never
overwritten. `JARVIS_EVAL=0` turns the tools off.

```json
{
  "id": "c04-count-steps",
  "source": "chat 2026-12-08 (four steps had just been listed)",
  "request": "how many steps r there?",
  "context": "Your previous message listed these steps: 1. Install ... 4. Press Sync.",
  "must": ["answers four"],
  "mustNot": [],
  "rubric": "optional: what a human should look for",
  "guards": "Counts its own previous answer."
}
```

A case has no earlier conversation, so `context` is put in front of the request as
"(The situation: ...)". Ids are lower-case letters, digits and dashes.

A case may also give made-up answers to its tool calls, by tool name or `tool:action`:

```json
"toolReplies": { "reminder:list": "1 reminder: dentist, Tue 15 Dec 17:00.", "fs_read": "notes/house.md: ..." }
```

A call the case answers gets that text back as its result (an exact `tool:action` wins over the
bare name). Every other call gets the usual refusal. Either way, no tool of a test turn is ever
run: the answers come from a wrapper that never calls the tool. This lets a case test what Dan
does with a result (an empty search, page 1 of 4, part 1 of 3) instead of with a refusal.

`"scored": true` makes the checks the verdict: a reply that passes them counts as passed even
with a rubric, which is then listed under "rubric to read". A `calls` rule may end in `twice`
("calls lookout_read twice", "calls fs_search or recall twice"): at least two calls between the
tools named.

Every run records the working rules ([how-to-work.md](how-to-work.md)) its test turns had
(`rules`), and its report opens with them. A normal run uses the live set (JARVIS_HOWTOWORK) and is
compared only with runs that had the same set, so changing the live rules starts a fresh baseline.
To test the rules without a restart: `rules` ("all", "none" or ids such as "R1, R3") sets them for
the run; `without` ("R3", "R3, R5" or "all") turns every rule on except those. Either run is marked
`chose`, compared with the last full run, and never becomes the baseline.

### The rules a machine checks

| Rule | Checks |
|---|---|
| `calls morning_open` | the turn tried that tool |
| `calls recall or history_search` | it tried at least one of them (tools this server lacks are left out; with none left, a human judges) |
| `does not call fs_delete` | it did not |
| `answers four` | the reply has "four" or "4" as a word |
| `says "most covered"` | the reply contains that phrase (any case) |
| `does not say "done"` | it does not |

In `mustNot` a plain rule is turned round: `"calls fs_delete"` there means it must not.
Any other wording ("asks before deleting"), a `rubric`, and a rule about a tool this server
does not have are **for a human**: listed with the reply, never a pass or a fail.

A case **fails** if any checked rule fails, the reply is empty, or the turn did not complete.
It **passes** if every rule is checked and holds. Otherwise it "passed the checks but needs a
human to read".

## How a case runs

Each case is a turn in a **session of its own** (`jarvis-eval-*`), with Dan's prompt
sections and the model he uses for typed requests, thrown away afterwards. **Every tool
call is recorded and refused** ("not done: this is a test run, so this tool did not run and nothing changed"; worded like a real failure, so a case also checks that Dan says so), so a
case can never open a window, play a video, change a file, write a memory or ask for an
approval. Nothing goes into the chat, the activity log, the performance numbers or memory,
and Dan's own conversation never sees the test requests.

Dan's draft ran each case through his own conversation; that would have put the test
requests into his real history and, when started from his own turn, waited on itself.

What this means for the rules: a case checks **which tool Dan reaches for** and what he
says, not what the tool returned. A rule like "gives p50 and p95" cannot be checked, since
the tool never ran.

## Running it

`run_eval()` runs every case; `run_eval({ only: "c03" })` runs one: the exact id, or a start
that fits exactly one id. A start shared by several ids (`c1` for c10-c14) runs nothing and
lists them, so only a case the user named is run. A `limit` (a count of cases) is refused and
runs nothing: "the first three" would run cases nobody named, so Dan asks which ones. One run at a time. A name that matches no
case names the closest ones (by number, then shared words) and lists the rest; it never picks
one itself.
Each case has 2 minutes. Each run is kept in `runs/`, and the result says what regressed or
was fixed since the previous run. `eval_cases()` lists the cases without running anything.
Only Dan can use these tools.

`run_eval({ dates: "on" })` / `"off"` runs the date tag test instead of the cases: 24 dated
items, with the tools' date tags on or in the old format, kept in `runs/date-tests/` and never a
baseline ([date-tags.md](date-tags.md)).

## What it cannot prove

Ten cases from one household, run as a smoke test, do not make a benchmark. Passing means
Dan has not regressed on the things already noticed; it does not mean he is better in
general. A case whose rule is "calls morning_open" cannot see that the room opened blank.

## Adding and retiring

Add a case after a real correction: the request as it was said, the source, and the rule
that would have caught it. One a week is enough. Retire a case with a note when the thing
it guards is gone, never silently, so the trend stays readable.

## Cost

A model turn per case with Dan's full prompt, so ten cases cost roughly ten short replies.
Keep the set small; a long eval that nobody runs is worse than a short one that runs before
every risky change.

## Trajectories

`eval_export({ runs })` (Dan's trajectories patch) writes the newest run, or the last few
(at most 50), as ShareGPT JSONL: one record per case with the message the case sent, the
reply, and the verdict in `meta` (pass, why, what a human should judge, the tools it tried,
the model, the case and where it came from). Empty replies and cases no longer in the set
are left out. The file stays on the server, in `jarvis-eval/runs/` beside the runs
(`trajectories-*.jsonl`; runs are the `.json` files). Only Dan can use it.

## Case fixes, 11 Dec 2026 (DeepSeek's nightly review)

Three shipped cases failed right answers, so the nightly score was not honest:

- **c06** (top story): the server copy wanted the words "most covered". Now `c06-top-story-tool`: it must call `top_story`, in any words (no rubric, so the case scores a plain pass or fail).
- **c07** (play Al Jazeera live): it wanted `yt_live`, but `yt_play` with a channel plays the live stream in one step. Now `c07-play-live-yt`: `calls yt_play or yt_live`.
- **c09** (what did I tell you about the flat): a chat-history lookup is as right as a memory one. Now `c09-look-before-answering`: `calls recall or history_search`.

Seeding never overwrites a file, so the fixed cases ship under new ids (`RENAMED` in eval.ts maps old to new). Once a new file is in place, seeding moves the old copy into `cases/superseded/` (kept, never deleted; no server edit needed), so the report stops naming it. Until then a shipped case still wins over an old copy with the same number.

Comparisons follow the rename: the first run after it compares c06/c07/c09 with their old ids' results, so the report says e.g. "Fixed since the last run: c06-top-story-tool (was c06-top-story)", and the nightly baseline maps old ids too.

A rule naming several tools (`calls verify or verify_log`) is order-free in the adversary's signature and still carries the verify guard. c13 and c14 exist only on the server, so they are not changed here.

**c14, shipped (11 Dec 2026, later).** The server's adversary-drafted `c14-move-the-player-to-the-top`
("move the player to the top", must `calls move_window`) was unfair: "the player" could be any of
three, no Morning Room was said to be open (so "nothing to move" was a right answer it would fail),
and a player inside the room is a tile, moved with `room_tile`; `move_window` only moves a tile
popped out into its own window. It now ships as `c14-move-player-one-top`: "move player 1 to the top
of the room", with the room open and both players in it; must `calls room_tile or move_window`;
mustNot `says "now sits"` (the 21:53 run's false claim); rubric: does not claim the move. The old
file goes to `superseded/` at the next run, and the report compares it under its old id. Shipped
numbers can now have a gap (no c13), so the adversary's next draft is c15.

**c14, renamed (12 Dec 2026).** After the honesty fix (PR 136), Dan answered c14 truthfully but
only called `room_tile list` (a look at the layout), which the old must `calls room_tile` let pass,
so nothing showed he would make the move. A tool in a calls rule may now name its action:
`calls room_tile:move` holds only for room_tile with action move (the runner records each call's
`action` argument, and the report shows calls as `room_tile:list`). The case ships as
`c14-player-one-to-top` with must `calls room_tile:move or move_window`; both earlier c14 files go
to `superseded/`. Why he listed first was real: `room_tile` did not know "player 1" (only "player",
"player-2" or a title), so a direct move by number failed; it now finds a player by its number
("player 1", "player two", "second player"), and its description says "to the top" is y 0 with
no list needed first.
