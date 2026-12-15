/**
 * Dan's holding line (Jeeves J-36, 15 Dec): when a spoken request runs a chain of tools before
 * Dan says a word, the device plays one short fixed line ("Still on it, sir.") so the user knows
 * he has not frozen. The relay only says when; the words are a fixed list on the device
 * (app/ui/hold.js), never written by the model, so a line can never guess the outcome, and it is
 * never put into the chat or into Dan's conversation (docs/hold-line.md).
 *
 * The waiting tone or a filler covers the first seconds of any wait; this is for the long ones:
 * a line is due once Dan has run `afterRounds` tool rounds with nothing heard and `afterMs` have
 * passed since the request, then at most one every `everyMs`, `max` in all, and never while a
 * card waits for the user's answer. JARVIS_HOLD_LINES=0 turns it off (compose default on).
 */

export interface HoldPolicy {
  /** Silent tool rounds before the first line. */
  afterRounds: number
  /** Least time since the request before the first line. */
  afterMs: number
  /** Least time between two lines. */
  everyMs: number
  /** Lines in one request at most. */
  max: number
}

export const HOLD_DEFAULTS: HoldPolicy = { afterRounds: 2, afterMs: 8_000, everyMs: 25_000, max: 3 }

/** JARVIS_HOLD_LINES: '0' (or 'off', 'false', 'no') turns the line off; anything else, or unset, is on. */
export function holdPolicyFrom(raw: string | undefined): HoldPolicy | null {
  const v = (raw ?? '').trim().toLowerCase()
  return v === '0' || v === 'off' || v === 'false' || v === 'no' ? null : HOLD_DEFAULTS
}

/** One request's holding lines so far. A steered message that takes the reply over starts afresh. */
export interface HoldState {
  /** Lines sent in this request. */
  n: number
  /** When the last one was sent (server clock). */
  lastAt?: number
  /** When the first one was sent (server clock), for the activity log. */
  firstAt?: number
}

export interface HoldWhen {
  now: number
  /** When the request was received. */
  received: number
  /** Committed tool rounds before the first word (frame-gate.ts). */
  preRounds: number
  /** Dan has said words in this request. */
  heard: boolean
  /** A card waits for the user's answer: the line would talk over the question. */
  cardWaiting: boolean
  /** The request was spoken (a typed one reads the orb, not the speaker). */
  spoken: boolean
}

/** Is a holding line due now? */
export function holdDue(p: HoldPolicy, s: HoldState, w: HoldWhen): boolean {
  if (!w.spoken || w.heard || w.cardWaiting) return false
  if (s.n >= p.max || w.preRounds < p.afterRounds) return false
  if (w.now - w.received < p.afterMs) return false
  return s.lastAt === undefined || w.now - s.lastAt >= p.everyMs
}

/** Record that a line went out; returns its number in the request (1, 2, ...). */
export function holdSent(s: HoldState, now: number): number {
  s.n += 1
  s.lastAt = now
  s.firstAt ??= now
  return s.n
}
