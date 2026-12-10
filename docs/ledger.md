# The Ledger: what Dan did, per tool call

Step 1 of the guard rails plan ([draft plan](https://claude.ai/artifact/TcEsowJsZcox1cNpRHky21)), borrowed from
OpenBot's audit trail. One tool, `ledger_read(hours, tool, asked, failed, limit)`, answers "what did
you do today?", "did you touch that file?" and "what did I approve?" from Dan's own log.

## What is kept

The Ledger is the relay's activity log (`$DSH_HOME/jarvis-activity/YYYY-MM-DD.jsonl`, `activity.ts`),
with more detail on each tool line and one new kind of line:

- **tool** lines now also carry `call`, the last 12 characters of the tool call id, and `target`, a
  short line saying what the call touched. `toolTarget` builds it from a fixed list of argument fields:
  - `url`, `href`, `link`: only the host (`host=news.example.com`), never the path or query
  - `channel`: only the host when it is a link (a Morning Room channel); a bare name is not kept
  - `path`, `file`, `filePath`, `folder`, `dir`, `room`, `windowId`, `window`, `id`, `jobId`,
    `drawerId`, `artifactId`, `reminderId`: redacted first, then cut to 100 characters

  Any other field is never read. That covers the text a tool writes, sends or searches for (`text`,
  `content`, `body`, `message`, `query`, `prompt`, `code`), so none of it reaches the log. It also
  covers fields that can hold the user's own words, such as a Morning Room tile's title (`tile`) and
  `to`, which is a window position here. No tool sends messages to people yet, so there are no
  recipient fields. The whole target is redacted again and cut to 160 characters.
- **approval** lines (new): one per yes/no card for Dan, his helpers or Jeeves. Each has the tool,
  the outcome, the call id when the card has one, the device that answered (`on`), and the helper's
  name (`by`). `approvalOutcome` in `activity.ts` maps DSH's answer to one of these outcomes.
  - **A person saw the card:**
    - `allowed` / `denied`: a person answered, on the device in `on`.
    - `expired`: nobody answered before the card ran out.
    - `stopped`: the turn was stopped while the card was open.
  - **Nobody was asked:**
    - `auto-denied`: the relay said no without asking. That happens for Jeeves, for a helper's
      non-file card, and for a second card while one is already open.
    - `not-shown`: a helper's card was withdrawn while it waited for its turn.
    - `no-device` / `rule-allowed`: no Jarvis device was connected, so the server's own approval
      rule said no or yes.

  The report's "N asked you" counts only the first group. A fault while writing the line is
  logged and never changes the answer.

  Cards from the DSH web admin screen are not Dan's and are not logged.

Retention stays at 60 days, as for the rest of the activity log. Reading all 60 days reads each
day's file once in a single pass: about 30k lines take well under a second. Nothing new is written in the live
path: lines are queued and flushed off it, as before. The error book, `performance` and Jeeves read
the same files and ignore the new line kind.

## What Dan sees

`ledger_read` joins each tool call to its card by call id. A card whose tool never ran (a no, or a
helper's card) gets a row of its own, marked "did not run". The newest rows come last, in the user's
time zone (the Morning Room's zone setting, else `JARVIS_TIMEZONE`, else Asia/Kolkata). Each row
has a `log:DATE#N` reference:

```
Ledger, last 1 day (with a card): 2 entries, 2 asked you, 0 failed. Times in Asia/Kolkata.
10 Dec, 08:30  fs_write · path=notes/a.md · asked, you said yes (phone) · ok  [log:2026-12-10#2]
10 Dec, 08:32  forget · asked, you said no (pc) · did not run  [log:2026-12-10#4]
```

Tool lines written before the Ledger went live (10 Dec 2026, 10:02 IST) have no call id, so the
Ledger can't know whether a card was shown for them. Each one is marked "card not recorded (before
the Ledger)", and the report's first line says how many there are and not to count them as "no card".
This was added after Dan read his first Ledger, over 11 hours of older lines, as "0 cards for 5 file
writes".

One prompt line tells Dan to answer "what did you do" questions from the Ledger, not from memory,
and never to read a "card not recorded" line as a call made without a card.
`JARVIS_LEDGER=0` turns the tool and its prompt line off; the log lines are still written.

## Not in this step

- Sightglass has no Ledger question. Its question list is fixed by its spec, so adding one would be a
  separate change.
- Rules before risky actions, and the what-if check over the Ledger, are step 2.
