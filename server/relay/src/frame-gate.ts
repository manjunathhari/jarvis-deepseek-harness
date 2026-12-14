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
  private readonly attempts = new Map<unknown, { agent: number; turn: number; step: number }>()
  /** Distinct (agent, turn, step) seen: a retried attempt of one step is not a new step. */
  private readonly steps = new Set<string>()
  /** Steps that called tools (a tool round), and those of them before Dan had said a word. */
  private readonly toolSteps = new Set<string>()
  private readonly silentToolSteps = new Set<string>()

  /**
   * A start frame: 'ignored' for an older turn, 'rebound' when it replaces a turn seen first
   * (that one was a stopped request's, so legs taken from it must be dropped), else 'ok'.
   */
  start(agent: number, attemptId: unknown, turn: number, step: number): 'ok' | 'rebound' | 'ignored' {
    const now = this.turns.get(agent)
    if (now !== undefined && turn < now) return 'ignored'
    if (now !== undefined && turn > now) {
      // The turn seen first was an older request's: its steps were not this request's.
      for (const set of [this.steps, this.toolSteps, this.silentToolSteps]) {
        for (const k of set) if (k.startsWith(`${agent}:${now}:`)) set.delete(k)
      }
    }
    if (now === undefined || turn > now) this.turns.set(agent, turn)
    this.attempts.set(attemptId, { agent, turn, step })
    this.steps.add(`${agent}:${turn}:${step}`)
    return now !== undefined && turn > now ? 'rebound' : 'ok'
  }

  /** A chunk or end frame: true when its attempt started in this request's current turn. */
  owns(attemptId: unknown): boolean {
    const a = this.attempts.get(attemptId)
    return a !== undefined && this.turns.get(a.agent) === a.turn
  }

  /**
   * A tool call began streaming in this attempt: its step is a tool round. `spoke`: Dan had
   * already said something in this request (a step that speaks and then calls tools is a round
   * after the first word, not before it). An attempt this request does not own is ignored.
   */
  toolCall(attemptId: unknown, spoke: boolean): void {
    if (!this.owns(attemptId)) return
    const a = this.attempts.get(attemptId)!
    const key = `${a.agent}:${a.turn}:${a.step}`
    this.toolSteps.add(key)
    if (!spoke) this.silentToolSteps.add(key)
  }

  /** Tool rounds in this request: model steps that called tools (a retried attempt is not another round). */
  get rounds(): number { return this.toolSteps.size }

  /** Tool rounds before the first word (the time the user waits in silence). */
  get preRounds(): number { return this.silentToolSteps.size }

  /** A new request took this one over (steering): the rounds so far were the old request's. */
  resetRounds(): void { this.toolSteps.clear(); this.silentToolSteps.clear() }

  /** How many distinct model steps this request has started. */
  get stepCount(): number { return this.steps.size }
}
