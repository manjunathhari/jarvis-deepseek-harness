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
2. The new message **takes the reply over**. The request it interrupted ends there with what it
   has said ("(Carried on below.)" if nothing yet), logged as `origin: "handed-over"`. From then
   on the reply belongs to the new request: its id, its device, its words (`turn.words`, which
   missions read), its first-word clock. So there is only ever one request running, and stop,
   Force stop, approval cards, helper lines, reconnects and the stuck guard all follow it with no
   extra bookkeeping (DeepSeek review, 13 Dec: a design with a second kind of request id broke
   all of these).
3. Dan answers the new message first, briefly, and then carries on with the job; the job's
   result arrives in the same (new) reply. A second message hands over again, so the last one
   carries the reply.

The steered text tells the model what happened: answer the new message first and briefly, change
course if it changes the work, then finish the work and don't repeat itself
(`server/relay/src/steer.ts`, `steerText`).

## What still works as before

- "stop" / "cancel" (any device) stops the job: `turn-guard.ts`, checked before steering.
- The app's stop just before a new message is held for `CANCEL_GRACE_MS` (1.5 s). If a message
  from the same device follows and is steered in, the stop was only that and is dropped. If the
  message can't be steered (the reply looks stuck), the stop stands: the reply is stopped and the
  message asked, exactly as before steering. A real Esc or Force stop stops 1.5 s later.
  Server-only: old apps work unchanged.
- Cards: a yes or no answers them; anything else said while a reply waits on its card keeps the
  card for later and is answered at once (`docs/approval-cards.md`). That comes first.
- A helper's announcement is still interrupted by the user, not steered.
- A reply silent for `JARVIS_STEER_QUIET_MS` (default 45 s; a slow tool counts as silent) looks
  stuck: a message from another device gets `busy` and the Force stop. Silent for
  `JARVIS_TURN_STALE_MS` (5 min), the new message replaces it, as before.

## Edge cases

- The turn is closing (DSH's `agent/turn-stopping` fired, or `turn/end`): the message is not
  steered (DSH would start a turn the relay doesn't follow); it is held and asked on its own the
  moment the reply ends.
- The conversation overflows the model in a reply that took a message: no automatic retry in a
  fresh conversation (the retry would only carry the first request's words); Dan says to ask again.
- A steered message the model never sees (the step is rejected before it starts) is simply not
  answered; the reply still ends normally under its id.

## Limits

- How fast the short answer comes depends on how long Dan's current step has left: usually a few
  seconds; longer in a slow tool call (a search, a page read).
- The job's result comes in the newest message's reply, after the short answer (not in the
  bubble of the request that started the job, which ends with "(Carried on below.)").

`JARVIS_STEER=0` turns steering off (messages get `busy` again).
