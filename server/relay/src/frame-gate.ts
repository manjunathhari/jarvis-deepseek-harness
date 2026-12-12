/**
 * Which model-stream frames belong to the request now running (J-26).
 *
 * DSH numbers turns per agent, rising with every request. A request takes the newest turn each
 * agent starts while it runs; a start from an older turn (a late frame of a stopped request) is
 * ignored, and so is every chunk whose attempt did not start in this request's turn. So a stray
 * frame can neither add a step, move the first-word legs, nor put an old line into this reply.
 * A fresh conversation mid-request is a new agent, with its own turn numbers.
 */
export class FrameGate {
  /** The turn this request follows, per agent number. */
  private readonly turns = new Map<number, number>()
  /** Attempts started in this request: which agent and turn they are for. */
  private readonly attempts = new Map<unknown, { agent: number; turn: number }>()
  /** Distinct (agent, turn, step) seen: a retried attempt of one step is not a new step. */
  private readonly steps = new Set<string>()

  /**
   * A start frame: 'ignored' for an older turn, 'rebound' when it replaces a turn seen first
   * (that one was a stopped request's, so legs taken from it must be dropped), else 'ok'.
   */
  start(agent: number, attemptId: unknown, turn: number, step: number): 'ok' | 'rebound' | 'ignored' {
    const now = this.turns.get(agent)
    if (now !== undefined && turn < now) return 'ignored'
    if (now !== undefined && turn > now) {
      // The turn seen first was an older request's: its steps were not this request's.
      for (const k of this.steps) if (k.startsWith(`${agent}:${now}:`)) this.steps.delete(k)
    }
    if (now === undefined || turn > now) this.turns.set(agent, turn)
    this.attempts.set(attemptId, { agent, turn })
    this.steps.add(`${agent}:${turn}:${step}`)
    return now !== undefined && turn > now ? 'rebound' : 'ok'
  }

  /** A chunk or end frame: true when its attempt started in this request's current turn. */
  owns(attemptId: unknown): boolean {
    const a = this.attempts.get(attemptId)
    return a !== undefined && this.turns.get(a.agent) === a.turn
  }

  /** How many distinct model steps this request has started. */
  get stepCount(): number { return this.steps.size }
}
