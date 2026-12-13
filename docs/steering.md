# Talking to Dan while he works (steering)

Until December 2026 Dan answered one request at a time. Anything said or typed while a reply ran,
from either device, was refused with `busy` ("Dan is still busy with the last request", with a
Force stop button). It was not queued or saved. Worse, on the device that asked, the app sends a
stop for its own running reply just before every new message, so the stop ended the job **and**
the new message, arriving a moment later while the job was still winding down, was refused too.

Now a message said while Dan works joins the running reply, the way a Claude Code session takes
a message mid-task:

1. The relay hands it to DSH's own steering (`agent.steer`, the same call DSH's web chat uses for
   "steer"). DSH adds it to the model's context at the **next step boundary** (after the model
   call or tool call in progress ends). Nothing is stopped and no second model is used.
2. The message gets its own reply. When DSH logs the steered message (`user/message`), the words
   the model writes next go to the new message's request id, on the device that said it, until
   the end of the first step that wrote any words. That is its short answer: shown, spoken,
   in the chat, the activity log (`origin: "steer"`) and long-term memory like any reply.
3. Then the job carries on. Later words go back to the job's own reply, and the job's device
   hears it again from there (the relay sends that reply's `turn.start` once more; the apps'
   voice follows the newest `turn.start`).

The steered text tells the model what happened: answer the new message first and briefly, change
course if it changes the work, then finish the work and don't repeat itself
(`server/relay/src/steer.ts`, `steerText`).

## What still works as before

- "stop" / "cancel" (any device) stops the job: `turn-guard.ts`, checked before steering.
- The app's stop just before a new message is held for `CANCEL_GRACE_MS` (1.5 s). If a message
  from the same device follows, the stop was only that, and is dropped. A real Esc or Force stop
  stops 1.5 s later. (Old apps work unchanged: this is server-only.)
- Cards: a yes or no answers them; anything else said while a reply waits on its card keeps the
  card for later and is answered at once (`docs/approval-cards.md`). That comes first.
- A helper's announcement is still interrupted by the user, not steered.
- A reply silent for `JARVIS_STEER_QUIET_MS` (default 45 s) looks stuck: a message then gets
  `busy` and the Force stop, rather than waiting on a step that may never end. Silent for
  `JARVIS_TURN_STALE_MS` (5 min), the new message replaces it, as before.

## Edge cases

- The job ends before its next step: DSH starts a turn of its own for the waiting steer, inside
  the same relay reply (the relay waits for `whenIdle`, which follows it). If the message is still
  in DSH's inbox when the reply ends, the relay takes it out and asks it as a request of its own
  under the same id, right after.
- The job is stopped or fails first: each steered message still waiting is ended with that
  status ("Dan's reply ended before he got to this. Please say it again.").
- Two messages in one step: both join together and both get the same short answer.
- Approvals raised while answering go to the job's device (the reply's device), as before.

## Limits

- How fast the short answer comes depends on how long Dan's current step has left: usually a few
  seconds; longer in a slow tool call (a search, a page read).
- On today's apps, the orb shows "idle" once the short answer ends, even though the job is still
  running; the job's words keep filling its own chat bubble and are spoken.

`JARVIS_STEER=0` turns steering off (messages get `busy` again).
