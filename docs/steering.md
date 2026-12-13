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
2. The new message **takes the reply over**, but only once the model has it: when DSH logs the
   steered message (`user/message`, same id) at the next step boundary. Until then the step in
   progress (the rest of what Dan was saying) stays the interrupted request's. At the handover the
   interrupted request ends with "(Carried on below.)" added to what it said, with its own chat
   line (and chips), activity entry, turn log and memory. From then on the reply belongs to the new
   request: its id, its device, its words (`turn.words`, which missions read), its via, its
   first-word clock; chips, the to-do flag and the tool count start afresh. So there is only ever
   one request running, and stop, Force stop, approval cards, helper lines, reconnects and the
   stuck guard all follow it (DeepSeek review, 13 Dec: a design with a second kind of request id
   broke all of these; round 2: handing over at `agent.steer()` time gave the rest of the old
   answer to the new request).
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

- A message steered in but not yet seen can be cancelled (Force stop on its pending bubble): if it
  is still in DSH's inbox it is taken out and ended as cancelled, and the job goes on. If DSH has
  already taken it into the step in progress, it still hands over when the model sees it and that
  reply is then stopped (otherwise it would answer the cancelled message). The app gets no frame
  for a steered message until the handover (a `turn.start` then would cut the voice of what Dan
  is still saying); the pending bubble waits, and its `turn.end` can come without a `turn.start`.
- The user's words go into the chat when said (steered or held), whatever happens to them.
- The handover uses the device's link at that moment (it may have reconnected meanwhile), and
  switches the reply first, so a failure ending the old request cannot leave the turn half-moved. The reply ending before the
  model saw it: asked on its own right after (completed), or ended with the reply's status.
- A helper's approval card is open: the message is held (asked on its own after), so the card
  stays with the device that has it.
- Tools already running at the handover (an artifact or window opening) finish on the device
  that asked for them.
- Turns never overlap: starts go through one gate (`startGate`) from the very top of
  `runTurnInner` (rotation, opening the session, a fresh conversation, the model choice) until the
  turn is taken; a start that raced a running turn waits for it first. However a turn ends (even a
  throw), it lets go of `turn`. `turnDone` is the turn that runs, so stopTurn waits on the right
  one, and frees a turn whose promise settled without clearing it. A queued message cancelled
  after the queue took it is told at once and never runs.
- A steered message the reply never reached is asked again on its own only when it was still in
  DSH's inbox (surely unseen); otherwise it ends with "say it again".
- Held messages start on the device's current link (they may wait across a reconnect).
- The turn is closing (DSH's `agent/turn-stopping` fired, or `turn/end`): the message is not
  steered (DSH would start a turn the relay doesn't follow); it is held and asked on its own the
  moment the reply ends.
- The conversation overflows the model in a reply that took a message: no automatic retry in a
  fresh conversation (the retry would only carry the first request's words); Dan says to ask again.

## Limits

- How fast the short answer comes depends on how long Dan's current step has left: usually a few
  seconds; longer in a slow tool call (a search, a page read).
- The job's result comes in the newest message's reply, after the short answer (not in the
  bubble of the request that started the job, which ends with "(Carried on below.)").

`JARVIS_STEER=0` turns steering off (messages get `busy` again).
