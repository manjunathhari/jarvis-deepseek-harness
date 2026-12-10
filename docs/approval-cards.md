# Approval cards and talking

A card ("Dan wants to save notes/test.md. Approve?") comes up in the middle of a reply. Until
December 2026, anything said while a card was up killed it: both apps stop the running reply
before sending a new message, and the card's tool call died with that reply ("Not approved
(cancelled)"). The workaround was "tap Approve and say nothing". That workaround was the bug.

Manj chose (10 Dec 2026) to **keep the card and answer at once**: talking about something else
keeps the card on screen for later, and Dan answers straight away.

## What happens now

| While cards wait, you say… | What happens |
|---|---|
| "yes", "yes please", "go ahead", "approve", "ok" (on its own) | The card is approved. Dan says "Approved." and the action runs. |
| "no", "no thanks", "cancel that", "stop", "not now" | The card is refused at once. Nothing runs. |
| "yes, and what's the weather" | The card is approved, then the weather question is answered. |
| anything else ("what time is it") | Answered at once. The card stays on screen ("Card kept for later: … Say yes or no whenever you like."), and each reply starts "(Still waiting for your yes: ….)" until it is answered. |
| "the second one, no", "no to the first", "yes to both", "2, yes" | With several cards up, the one named (numbered oldest first, as the cards show them). |
| a plain "yes" with several cards up | Dan asks "Which card? 1) …; 2) …". |

A yes to a kept card (spoken, or a tap on it, later) has Dan carry it out at once: he is told
the user said yes and calls the same tool again, and that one call runs without a new card
(`preApproved` in `server/relay/src/index.ts`: same tool, and for a file change exactly the
same action, or a new card is shown as usual). The yes is in the Ledger.

Only a message that *starts* with a clear answer counts. "No idea what time it is", "ok, what
time is it", "yesterday was fine" and "how do I cancel my subscription" are not answers. The
rules are in `server/relay/src/card-voice.ts`; the apps carry the same rules in
`app/ui/card-voice.js`, and a relay test checks that the two agree.

**A file change** (Dan's folder on the PC or phone) still needs that device's own yes: the
device checks it before changing a file. The apps read a spoken or typed yes themselves and
answer the card as a tap would, so a yes by voice works on the device that holds the folder.
From another device, or from an app built before this change, a yes to a file card gets "a file
change needs a tap on Approve on the PC/phone"; a no works from anywhere. A kept file card's
re-run reuses its card id, so the device's own yes (good for 2 minutes) covers it.

**Expiry.** A card nobody answers runs out after `JARVIS_APPROVAL_TIMEOUT_MS` (default 60 000
ms) from when it came up, kept or not. Running out is a no. Dan says "(The card ran out after
60 s without an answer, so it was not done: …)", the phone gets "Dan was stopped: nobody said
yes", and the Ledger records "asked, nobody answered in time", not cancelled.

## What did not change

- An explicit no denies, and denies at once.
- Nothing is granted by silence, a timeout or a dropped connection.
- The Ledger records who answered and where: a spoken answer shows as `<device> (said)`.
- A card left open when the app was swiped away (kept or not) is shown again when it reopens.
- A helper's card is answered by tapping it (it names the helper); it is never kept for later.

## How it works

- **Apps** (`app/ui/card-voice.js` `makeCardList`, `send()` in `orb.js` and `phone.js`): the
  cards on screen, oldest first; the newest is the big card, older ones are listed above it with
  their own Approve and No. A message never stops a reply that a card came up in. A yes or a no
  that names its card (or the only card) is answered on the device; the rest of the message, if
  any, is sent.
- **Server** (`server/relay/src/index.ts`, the `say`, `cancel` and `approval.answer` cases):
  - A `say` while cards wait is read with `readNamedReply`. An answer closes the cards it names.
    Anything else, while the running reply waits on its card, keeps that card (`parkLive`):
    the reply ends as completed with the "kept for later" line, and the message is answered.
  - A `cancel` while a card is up waits 1.5 s: an older app sends it just before every new
    message, and a message in that time means it was only that. A real Force stop still stops.
  - A message right after a card was answered, while its action finishes, is answered right
    after it.
- **Gate** (`server/gate/src/main.rs`, `PendingApprovals`): up to 8 answerable cards per link,
  each answered once, before it expires.

## Tests

- `server/relay/test/card-voice.test.mjs`: what counts as a yes or a no, which card it names,
  the lines Dan says, and the apps' copy agreeing.
- `server/gate` unit tests `pending_cards`: several cards, single use, expiry, the cap.
- `app/artifact-lib/test/phone-chat.test.mjs`: the phone page answers by number, lists kept
  cards, and never stops the reply a card came up in.
- `server/test/fake-pc.mjs`, the checks starting "cards:": three unrelated sentences (each
  answered at once, card kept and named, then a tap carries it out with no second card),
  "yes", "no", "yes, and …", two cards answered by number, expiry of a live and a kept card,
  and the Ledger lines (`JARVIS_APPROVAL_TIMEOUT_MS=8000` in the e2e run).
