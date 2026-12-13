// Messages that arrive while Dan is working (docs/steering.md). Dan used to answer one
// request at a time and refuse the rest with "busy". Now a message said or typed mid-reply
// goes into the running reply through DSH's own steering (agent.steer: the message joins at
// the next step boundary, as in DSH's web chat). The new message takes the reply over: the
// request it interrupted ends with what it has, and Dan answers the new message first, briefly,
// then carries on with the job under the new request, so only one request runs at a time.
//
// Pure parts only: index.ts owns the turn, the frames and the logs.

/**
 * The message as the model sees it at its next step: what was said, and how to handle it.
 * The device line comes first, as on every request.
 */
export function steerText(head: string, said: string): string {
  return `${head}
[The user said this while you were working on the request above. Answer it now, first and briefly, in your next words. If it changes the work in hand, say so and change course; if it asks for something new that needs tools, do it after you finish the current work, unless it is quick. Then carry on with the current work and finish it as before; do not repeat what you already said.]
${said}`
}

/**
 * A reply silent for this long looks stuck: a message then gets "busy" (with the force stop),
 * or, when its device sent a stop just before it, the reply is stopped and the message asked,
 * instead of joining a reply that may never reach its next step.
 */
export function steerQuietMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.JARVIS_STEER_QUIET_MS)
  return Number.isFinite(n) && n >= 500 ? n : 45_000
}

/** Steering is on unless JARVIS_STEER=0. */
export function steeringOn(env: Record<string, string | undefined> = process.env): boolean {
  return env.JARVIS_STEER !== '0'
}
