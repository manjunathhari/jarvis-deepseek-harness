/**
 * The pre-speech cap (Outside Council 13 Dec, "count the rounds"): Dan speaks after at most N
 * tool rounds, then carries on.
 *
 * A tool round is a model step that calls tools. While Dan has said nothing, the user hears
 * silence for every round. With the cap on (JARVIS_SPEAK_AFTER_ROUNDS = N, 1 or more), once N
 * rounds have run in a turn without a word, the next step gets one note asking him to open with
 * a sentence of what he has so far, then go on with whatever tools he still needs. Once a turn;
 * nothing is stopped, refused or cut short. 0 (the default) is off.
 *
 * The note asks for a real finding, not a holding line: "one moment" filler was turned down on
 * 6 Dec. No DSH runtime imports here except through the installer's arguments, so the state
 * machine is unit-tested as is.
 */

import type { Context } from '@deepseek-ai/cordis'

export const SPEAK_NOTE = '[Timing note from the relay: you have run a round of tools and the user has heard nothing yet. '
  + 'Open this step with one short sentence telling them what you have found or worked out so far: a real result, '
  + 'not "one moment" or "let me check". Then carry on with any tools you still need, and finish the answer as usual.]'

/** How many rounds JARVIS_SPEAK_AFTER_ROUNDS allows before speaking: 0 = off. */
export function speakAfterFrom(raw: string | undefined): number {
  const n = Number((raw ?? '').trim())
  return Number.isInteger(n) && n > 0 && n <= 10 ? n : 0
}

/** One agent's turn, as the stream shows it. */
export class SpeakCap {
  private turn = -1
  private spoke = false
  private nudged = false
  private readonly attempts = new Map<unknown, number>()
  private readonly silentRounds = new Set<number>()
  readonly after: number
  constructor(after: number) { this.after = after }

  /** A model attempt started (its turn and step). */
  start(attemptId: unknown, turn: number, step: number): void {
    if (turn < this.turn) return
    if (turn > this.turn) {
      this.turn = turn
      this.spoke = false
      this.nudged = false
      this.attempts.clear()
      this.silentRounds.clear()
    }
    this.attempts.set(attemptId, step)
  }

  /** A text piece of an attempt: anything but blanks means the user has heard something. */
  text(attemptId: unknown, text: string): void {
    if (this.attempts.has(attemptId) && text.trim() !== '') this.spoke = true
  }

  /** A tool call began streaming in an attempt: its step is a round, silent if nothing was said yet. */
  toolCall(attemptId: unknown): void {
    const step = this.attempts.get(attemptId)
    if (step !== undefined && !this.spoke) this.silentRounds.add(step)
  }

  /** Whether the step about to start in `turn` gets the note (true at most once a turn). */
  nudge(turn: number): boolean {
    if (this.after <= 0 || turn !== this.turn || this.spoke || this.nudged) return false
    if (this.silentRounds.size < this.after) return false
    this.nudged = true
    return true
  }
}

type Frame = { type: string; attemptId?: unknown; turn?: number; step?: number; chunk?: { type?: string; text?: string } }

/**
 * Install the cap on one agent's own scope (its setup). `note` makes the message added to the
 * step (createUserMessage with a notice source, passed in so this file stays importable in tests).
 */
export function installSpeakCap(agentCtx: Context, after: number, note: () => unknown, log?: (m: string) => void): void {
  if (after <= 0) return
  const caps = new WeakMap<object, SpeakCap>()
  const capOf = (agent: object) => {
    let c = caps.get(agent)
    if (c === undefined) { c = new SpeakCap(after); caps.set(agent, c) }
    return c
  }
  const on = agentCtx.on.bind(agentCtx) as unknown as (name: string, fn: (...args: any[]) => unknown) => void
  on('agent/assistant-stream', ({ agent, frame }: { agent: object; frame: Frame }) => {
    const c = capOf(agent)
    if (frame.type === 'start' && typeof frame.turn === 'number' && typeof frame.step === 'number') c.start(frame.attemptId, frame.turn, frame.step)
    else if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') c.text(frame.attemptId, frame.chunk.text ?? '')
    else if (frame.type === 'chunk' && frame.chunk?.type === 'tool-call-delta') c.toolCall(frame.attemptId)
  })
  on('agent/pre-step', async ({ agent, turn, signal }: { agent: object; turn: number; signal: AbortSignal }, next: () => Promise<{ kind: string; messages?: unknown[] }>) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || decision.messages === undefined) return decision
    if (!capOf(agent).nudge(turn)) return decision
    log?.(`speak cap: ${after} silent tool round${after === 1 ? '' : 's'} in turn ${turn}, asking Dan to speak first`)
    return { ...decision, messages: [...decision.messages, note()] }
  })
}
