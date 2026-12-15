/**
 * The voice path, made observable (docs/turn-taking.md). Measurement only: nothing here changes
 * how the voice service decides a turn is over.
 *
 *   - voice.turns, a health check: the voice service up or down, the live detector and its
 *     settings, and the turns heard since it started.
 *   - voice.turn.cutoff, one info class in the error book (rule v2): a turn that ended at low
 *     confidence (SAVA's P(turn) at or above 0.6 and below the threshold), or the user speaking
 *     again within 1.5 s of a turn ending — never a turn the hold ran out on after a long
 *     silence. One entry per turn at most. Numbers only: never text, audio or transcripts.
 *   - a daily aggregate for the night's report: turns heard, median P(turn), cut-offs, turns that
 *     fell back to classic, and the longest wait before Dan's turn began.
 *
 * The only source is the voice service's bounded ring of the last 50 turns (GET /turns, the same
 * one voice_turns reads). The day's counts live in memory: a relay restart starts them again, and
 * the night's line says since when it counted.
 *
 * Kept free of Node and DSH imports so the tests run it directly.
 */

import { cleanRecords, type TurnRecord, type TurnsReport } from './voice-turns.ts'

/** A new turn that began this soon after the last one ended (same device) counts as a cut-off. */
export const SPOKE_AGAIN_MS = 1500
export const CUTOFF_KIND = 'voice.turn.cutoff'
/** A SAVA turn ended at this confidence or above is a plausible cut-off; below it the alarm is quiet. */
export const CUTOFF_FLOOR = 0.6
/** v1 = below the threshold / within 1 s; v2 adds the floor and the hold-ran-out exclusion. */
export const CUTOFF_RULE_VERSION = '2'
/** At most this many P(turn) values are kept for the day's median. */
const MAX_DAY_VALUES = 5000
const MAX_BOOKED = 400

export interface CutoffEntry {
  id: string
  at: number
  source: 'voice'
  device: string
  severity: 'info'
  kind: typeof CUTOFF_KIND
  message: string
  detail: string
}

export interface VoiceDay {
  since: number
  heard: number
  turns: number[]
  cutoffs: number
  classic: number
  longestWaitMs: number
}

export interface VoiceProbe {
  up: boolean
  error?: string
  detector?: string
  threshold?: number
  minPauseMs?: number
  holdBelow?: number
  heardSinceStart?: number
  startedAt?: number
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** The report's settings and counters, checked (the endpoint is ours, but its shape is not trusted). */
export function probeOf(raw: unknown): VoiceProbe {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { turns?: unknown }).turns)) return { up: false, error: 'the voice service answered in an unknown shape' }
  const r = raw as Record<string, unknown>
  const detector = r.detector === 'sava' || r.detector === 'classic' ? r.detector : undefined
  return {
    up: true,
    ...(detector ? { detector } : {}),
    ...(num(r.turnThreshold) !== undefined ? { threshold: num(r.turnThreshold) } : {}),
    ...(num(r.minPauseMs) !== undefined ? { minPauseMs: num(r.minPauseMs) } : {}),
    ...(num(r.holdBelow) !== undefined ? { holdBelow: num(r.holdBelow) } : {}),
    ...(num(r.heardSinceStart) !== undefined ? { heardSinceStart: num(r.heardSinceStart) } : {}),
    ...(num(r.startedAt) !== undefined ? { startedAt: num(r.startedAt) } : {}),
  }
}

function hhmm(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone }).format(ms)
  } catch {
    return new Date(ms).toISOString().slice(11, 16) + ' UTC'
  }
}

/** The health check's detail line, e.g. "up; detector sava; threshold 0.90, min pause 200 ms, hold below 0.10; 12 turns heard since 22:55". */
export function probeLine(p: VoiceProbe, timeZone = 'Asia/Kolkata'): string {
  if (!p.up) return `down: ${p.error ?? 'no answer'}`
  const parts = [`up; detector ${p.detector ?? 'not reported'}`]
  const settings = [
    p.threshold === undefined ? 'threshold not reported' : `threshold ${p.threshold.toFixed(2)}`,
    p.minPauseMs === undefined ? 'min pause not reported' : `min pause ${p.minPauseMs} ms`,
    p.holdBelow === undefined ? 'hold below not reported' : `hold below ${p.holdBelow.toFixed(2)}`,
  ]
  parts.push(settings.join(', '))
  const heard = p.heardSinceStart
  parts.push(heard === undefined ? 'turns heard not reported (older voice build)' : `${heard} ${heard === 1 ? 'turn' : 'turns'} heard since ${p.startedAt === undefined ? 'start' : hhmm(p.startedAt, timeZone)}`)
  return parts.join('; ')
}

type Rec = TurnRecord & { seq: number }

/** Records with their sequence numbers (records from an older voice build have none and are skipped). */
function withSeq(raw: unknown): Rec[] {
  return cleanRecords(raw).filter((r): r is Rec => typeof r.seq === 'number').sort((a, b) => a.seq - b.seq)
}

function cutoffEntry(startedAt: number, r: Rec, reason: 'low-confidence' | 'spoke-again', threshold: number | undefined, gapMs?: number): CutoffEntry {
  const fields: Record<string, unknown> = {
    reason, detector: r.detector ?? 'unknown', turn: r.turn, speechMs: r.speechMs, quietMs: r.quietMs, device: r.device,
    ...(threshold === undefined ? {} : { threshold }),
    ...(gapMs === undefined ? {} : { gapMs }),
    ruleVersion: CUTOFF_RULE_VERSION,
  }
  return {
    id: `voice-${startedAt}-${r.seq}`,
    at: r.at,
    source: 'voice',
    device: r.device,
    severity: 'info',
    kind: CUTOFF_KIND,
    // One message for every entry, so the book keeps one class; the numbers are in the detail.
    message: 'a voice turn may have been cut off',
    detail: JSON.stringify(fields),
  }
}

export function emptyDay(now: number): VoiceDay {
  return { since: now, heard: 0, turns: [], cutoffs: 0, classic: 0, longestWaitMs: 0 }
}

export interface VoiceWatchOptions {
  now(): number
  /** Files cut-off entries in the error book. */
  book?(entries: CutoffEntry[]): void
}

/**
 * Follows the voice service's ring by sequence number. The first report after the relay starts
 * only sets the cursor (those turns were before this relay, and may have been counted already);
 * a new voice service start (startedAt changes) starts the cursor at 0.
 */
export class VoiceWatch {
  private startedAt: number | undefined
  private cursor = 0
  private readonly lastHeard = new Map<string, Rec>()
  private readonly booked = new Set<number>()
  day: VoiceDay
  private readonly opts: VoiceWatchOptions

  constructor(opts: VoiceWatchOptions) {
    this.opts = opts
    this.day = emptyDay(opts.now())
  }

  /** Takes one /turns report: books cut-offs and counts the day. Returns the entries filed. */
  take(raw: unknown): CutoffEntry[] {
    const probe = probeOf(raw)
    if (!probe.up) return []
    const report = raw as TurnsReport & { startedAt?: number }
    const startedAt = probe.startedAt
    const recs = withSeq(report.turns)
    if (startedAt === undefined) return [] // an older voice build: no sequence numbers to follow
    if (this.startedAt === undefined) {
      // First look since this relay started: only set the cursor.
      this.startedAt = startedAt
      this.cursor = recs.at(-1)?.seq ?? 0
      for (const r of recs) if (r.heard) this.lastHeard.set(r.device, r)
      return []
    }
    if (startedAt !== this.startedAt) {
      this.startedAt = startedAt
      this.cursor = 0
      this.lastHeard.clear()
      this.booked.clear()
    }
    const fresh = recs.filter(r => r.seq > this.cursor)
    if (fresh.length === 0) return []
    this.cursor = fresh.at(-1)!.seq
    const entries: CutoffEntry[] = []
    const threshold = probe.threshold
    const book = (r: Rec, reason: 'low-confidence' | 'spoke-again', gapMs?: number) => {
      if (this.booked.has(r.seq)) return
      this.booked.add(r.seq)
      if (this.booked.size > MAX_BOOKED) this.booked.delete(this.booked.values().next().value!)
      entries.push(cutoffEntry(startedAt, r, reason, threshold, gapMs))
      this.day.cutoffs++
    }
    for (const r of fresh) {
      if (!r.heard) continue
      this.day.heard++
      if (r.turn !== null && this.day.turns.length < MAX_DAY_VALUES) this.day.turns.push(r.turn)
      // In SAVA mode: the classic 800 ms rule ended it (why pause), or SAVA failed and this microphone fell back.
      if (probe.detector === 'sava' && (r.detector === 'classic' || r.why === 'pause')) this.day.classic++
      // A pause longer than the turn itself is the voice service's stale count (fixed there), not a wait.
      if (r.quietMs !== null && (r.speechMs === null || r.quietMs <= r.speechMs)) this.day.longestWaitMs = Math.max(this.day.longestWaitMs, r.quietMs)
      // The user spoke again soon after the last turn ended: that one was cut short.
      const prev = this.lastHeard.get(r.device)
      // A turn the hold ran out on after a long silence (SAVA `why: 'silence'`) is not a cut-off.
      if (prev !== undefined && r.speechMs !== null && !(prev.detector === 'sava' && prev.why === 'silence')) {
        // speechMs is the whole turn's audio (its closing pause included), so it alone reaches back to the start.
        const began = r.at - r.speechMs
        const gap = Math.round(began - prev.at)
        if (gap < SPOKE_AGAIN_MS) book(prev, 'spoke-again', Math.max(0, gap))
      }
      if (r.detector === 'sava' && r.why !== 'silence' && r.turn !== null && threshold !== undefined && r.turn >= CUTOFF_FLOOR && r.turn < threshold) book(r, 'low-confidence')
      this.lastHeard.set(r.device, r)
    }
    if (entries.length > 0) this.opts.book?.(entries)
    return entries
  }

  /** The day's line for the night's report; `take` resets the count. */
  dayLine(now: number, timeZone = 'Asia/Kolkata', reset = false): string {
    const d = this.day
    const med = median(d.turns)
    const sinceStart = now - d.since < 23 * 3600_000 ? ` (counted since ${hhmm(d.since, timeZone)}, when the relay started)` : ''
    const line = `Voice, last day${sinceStart}: ${d.heard} ${d.heard === 1 ? 'turn' : 'turns'} heard; median P(turn) ${med === undefined ? 'none' : med.toFixed(2)}; `
      + `${d.cutoffs} cut-off ${d.cutoffs === 1 ? 'event' : 'events'}; ${d.classic} fell back to classic; longest wait before Dan's turn began ${d.longestWaitMs} ms.`
    if (reset) this.day = emptyDay(now)
    return line
  }
}

export function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
