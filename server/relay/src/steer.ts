// Messages that arrive while Dan is working (docs/steering.md). Dan used to answer one
// request at a time and refuse the rest with "busy". Now a message said or typed mid-reply
// goes into the running reply through DSH's own steering (agent.steer: the message joins at
// the next step boundary, as in DSH's web chat), Dan answers it first in a short reply of its
// own, and goes back to what he was doing. The job's result still arrives in its own reply.
//
// Pure parts only: index.ts owns the turn, the frames and the logs.

/** One message steered into the running reply. */
export interface Steer {
  /** The app's request id for this message: its short answer streams under it. */
  requestId: string
  /** DSH's id for the steered user message (the user/message event that shows it joined). */
  messageId: string
  /** What the user said (for the chat, the logs and long-term memory). */
  text: string
  /** The device that said it. */
  device: string
  received: number
  /** waiting: not yet seen by the model; answering: the model has it, its text comes here; done. */
  state: 'waiting' | 'answering' | 'done'
  firstText: number | null
  reply: string
}

/**
 * The message as the model sees it at its next step: what was said, and how to handle it.
 * The device line comes first, as on every request.
 */
export function steerText(head: string, said: string): string {
  return `${head}
[The user said this while you were working on the request above. Answer it now, first and briefly, in your next words (this answer is shown and spoken on its own). If it changes the work in hand, say so and change course; if it asks for something new that needs tools, do it after you finish the current work, unless it is quick. Then carry on with the current work and finish it as before; do not repeat what you already said.]
${said}`
}

/**
 * A reply silent for this long looks stuck: a message then gets "busy" (with the force stop)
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

/**
 * Where a text delta goes once steers are in play: to the steers the model is answering now,
 * or (none) to the running reply itself.
 */
export function answering<S extends Steer>(steers: readonly S[] | undefined): S[] {
  return (steers ?? []).filter(s => s.state === 'answering')
}

/**
 * At the end of a model step: the steers whose answer is complete. A steer is answered by the
 * first step after it joined that wrote any words; a step of only tool calls leaves it open.
 */
export function answeredAtStepEnd<S extends Steer>(steers: readonly S[] | undefined): S[] {
  return answering(steers).filter(s => s.reply.trim() !== '')
}
