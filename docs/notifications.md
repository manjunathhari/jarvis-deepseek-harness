# Notifications: the short list worth a buzz

Dan runs on the server, so his phone notifications are not "PC to phone": the relay decides what
is worth telling the user and sends a `notify` frame to every connected phone, which raises a
real Android notification. The PC may be off; it makes no difference.

The list is deliberately short. Five things earn their place:

| # | When | Title on the phone | Channel |
|---|---|---|---|
| 1 | An approval card is waiting | "Dan is waiting for your yes" | Dan needs you |
| 2 | Alfred needs the user: a question only they can answer, a plan waiting for their OK, a job that failed, a pull request that is ready | "Alfred needs you" / "Alfred's plan is ready" / "Alfred's job stopped" / "Alfred's pull request is ready" | Dan needs you |
| 3 | Jeeves's brief is ready, on his schedule (once a day, before the meeting) | "Jeeves's brief is ready" | Dan |
| 4 | A helper finished **with a result** | "Research finished: …" (the role and the task) | Dan |
| 5 | A **new** error class appeared and it is fatal | "A new fatal error class" | Dan |

What is deliberately **not** sent:

- "The job is still running", or any progress line (Alfred building, helpers queuing).
- Routine completions that need nothing from the user.
- A helper that failed or was stopped quietly: it is in the chat, not in the notification shade.
- The same thing twice, however long it sits unanswered.
- Anything at all during quiet hours.

## The approval card is the one that matters

A card used to be shown only on the device that asked: ask Dan something on the PC, walk off with
the phone, and the card waited on a screen nobody was looking at until it expired.

- A card that is **not** a file change is now mirrored to a connected phone as an
  `approval.request`, and the phone raises the notification. Either device may answer it; the
  other gets `approval.closed` at once. The app skips the buzz when it is already in front (the
  card is on its screen); a phone that asked the question and was then locked still gets it.
- A **file change** is never mirrored: only the device holding the folder can carry it out, and a
  card approved on the wrong screen would be a lie. It stays on the PC (or on the phone, for the
  phone's own folder). The phone is still told that a card is waiting, with its reason and, when
  it is on the PC, "(on the PC)": knowing a card is up is useful even from the wrong device.
- A phone that connects while a card is open gets the card itself at once (the
  `approval.request` again). It is not listed in the "Waiting for you" strip: the card is already
  on the screen, and the gate's `history` check allows only replies and Alfred items there.
- The buzz is posted while the card is open. When the card is answered or expires, a buzz still
  waiting (held by quiet hours, or no phone connected) is withdrawn, so it never arrives later
  pointing at a card that is gone; one already in the shade is cleared (every phone gets
  `approval.closed`, and the app cancels the notification tagged `approval:<id>`).
- A card that **expires** unanswered (not one the user answered, and not a stopped turn) is
  reported once: **"Dan was stopped: nobody said yes"**, with the card's reason. Held by quiet
  hours like everything else, so a card that ran out at 23:31 is one line in the morning.
- If the asking device's link has just dropped (the phone's does every minute or so), the relay
  waits up to 3 s for it to come back, then shows the card on any connected device instead.
- **Approvals are no longer asked at all in some setups** (the harness's approval policy can be
  set to never ask). When no Jarvis device is connected at all and the answerer behind the relay
  does not allow the action, the relay files **"Dan was stopped: nobody was asked"** ("not
  approved: no Jarvis device was connected"), so a silently declined action is not mistaken for
  one that never came up. A turn the user stopped is not reported.
- Mirrored cards are tracked by device name, not by link, so an answer from a phone that has just
  reconnected still counts.

## Quiet hours

They are the reminder settings' own (Settings > Reminders, default 23:00–07:00). A notification
posted inside them waits for their end, then goes out — or goes out at once when a phone connects
afterwards.

Nothing is urgent by design. An approval is the awkward case: it expires after
`JARVIS_APPROVAL_TIMEOUT_MS` (60 s by default), so a notification held until 07:00 would be
pointing at a card long gone; so a held approval buzz is withdrawn when its card closes and the
expiry is reported instead ("nobody said yes"). `urgent: true` exists in the frame
and the store for a future thing that genuinely cannot wait; nothing sets it today.

## Never the same thing twice

Every notification carries a key that repeats exactly:

| kind | key |
|---|---|
| approval | `approval:<approvalId>`, `approval:expired:<approvalId>` (ran out), `approval:nobody:<callId>` (no device) |
| alfred | `alfred:<job>:<question\|plan\|failed\|pr\|done>:<seq\|v<n>\|failed\|<pr number>\|receipt>` |
| jeeves | `jeeves:<date>` |
| helper | `helper:<h1>` |
| error | `error:<class key>` |
| council | `council:<council name>:<report file>` ([council-watch.md](council-watch.md)) |

A key told in the last seven days is never sent again, so a reconnect, a restart, a repeated
event or a phone that drops mid-delivery cannot duplicate it. The keys and the waiting queue live
in one file, so both survive a restart of the server.

## Delivery

1. Something happens; the relay posts it (`NotificationCenter.post`), and the store decides:
   already told (dropped), quiet hours (queued), or due.
2. `flush` sends a `notify` frame (with `tag` = the key) to **every connected phone**. The record
   stays queued until a phone answers `notify.ack`, which the page sends only once Android has the
   notification (or the card is already on the screen): a send into a link that died unnoticed, a
   page still loading, notifications not allowed or an older app is not a delivery. With no phone
   connected it simply waits.
3. The queue is tried again after every post and on a 60-second clock (so the end of quiet hours
   is noticed). A record sent but not acknowledged goes again at the next phone connection, or
   after 5 minutes, at most 5 times (an older app that never acks is given up, not spammed).
4. The app (`app/ui/notify.js`) hands the frame to `DanAndroid.showNotification` and
   `DanNotifications.kt` posts it: two channels, "Dan needs you" (an approval or Alfred: sound,
   vibration) and "Dan" (the rest). Tapping opens Dan; the card, the job or the brief is there.
   Each is posted under its tag with an id worked out from it (2000-2999, apart from reminders'
   100-1000) and alerts only once, so a repeat replaces itself silently. The last hundred ids
   shown are kept on disk, so a resend after the app restarts still buzzes once. (The bridge is
   not called `notify`, which would sit beside Java's own `Object.notify`.)

The phone must be running: the app's foreground service keeps the link with the screen off, which
is how reminders already work. With the app killed (swiped away, battery kill, reboot) nothing
arrives until it is opened; that is the one gap a real push service (FCM) would close, and it is
not taken yet.

## Where it lives

`<DSH_HOME>/jarvis-notifications/notifications.json` (`JARVIS_NOTIFICATIONS_DIR` changes it):

```json
{ "version": 1, "sent": { "jeeves:2026-12-09": 1765281600000 }, "queue": [] }
```

`JARVIS_NOTIFICATIONS=0` turns the whole thing off (nothing is chosen, nothing is kept).

## Code

- `server/relay/src/notifications.ts` — the store: text limits, dedupe, quiet hours, the queue.
- `server/relay/src/index.ts` — where each of the five is posted, the `notify` frame, the mirror
  of a card to a phone, the "nobody was asked" line, and the 60-second flush.
- `server/relay/src/alfred-link.ts` — the five Alfred moments (done = a job that changes nothing in the repository ended with its receipt) (`host.phone`).
- `server/relay/src/jeeves-agent.ts` — the brief once a day (`host.briefReady`, scheduled runs only).
- `server/relay/src/errors.ts` — `onNewClass`, fired after COMMIT when the error book sees a class for the first time.
- `server/gate/src/frames.rs` — `check_notify`: known kinds, 1–10 plain lines of at most 300
  characters, no newlines, nothing else.
- `app/src-tauri/src/lib.rs` — `notify` is an orb frame; `app/ui/notify.js` sends it to Android;
  `app/android/kotlin/DanNotifications.kt` posts it (copied in by `app/android/patch.py`).

## Tests

- Unit: `server/relay/test/notifications.test.mjs` (text limits, dedupe, quiet hours and their end,
  urgent, a queue that waits for a phone, the file across a restart, an aged-out key).
- Gate: `frames::tests::reminder_frames` (the `notify` cases beside the reminder ones).

## The next three, if they are ever wanted

1. **One digest** when several things land together: "3 things want you", tap opens the Waiting
   strip — instead of three buzzes.
2. **Tap lands on the thing**: the notification opens the card, the job or the brief itself, not
   just the app.
3. **FCM**, if the app being closed starts to matter enough to pay for it.
