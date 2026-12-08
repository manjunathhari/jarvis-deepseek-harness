// Keeps one stuck reply from blocking Dan for good. Dan answers one request at a time, and a
// request that arrives meanwhile gets "busy". A reply that never ends (a model stream that
// stalls, a tool that never returns) used to block every device until the server restarted,
// and Esc on the orb could not reach it when the orb had not started it (another device, a
// helper's announcement, or a page reloaded mid-reply).
//
// Pure rules only: index.ts owns the turn and does the stopping.

/** "stop", "cancel", "stop it", "Dan, stop."... said or typed while Dan is busy. */
const STOP_WORDS = /^(?:(?:dan|jarvis)[,\s]+)?(?:stop|cancel|abort|halt|enough|never ?mind|be quiet|shut up)(?:\s+(?:it|that|now|please))*[\s.!]*$/i

export function isStopRequest(text: string): boolean {
  return STOP_WORDS.test(text.trim())
}

export interface GuardSettings {
  /** No sign of life for this long, and a new request arrives: the old reply is given up. */
  staleMs: number
  /** No sign of life for this long: the reply is stopped even if nobody asks. */
  limitMs: number
  /** After asking the reply to stop, how long to wait before giving up on it anyway. */
  graceMs: number
}

export function guardSettings(env: Record<string, string | undefined> = process.env): GuardSettings {
  const ms = (name: string, fallback: number, min: number): number => {
    const n = Number(env[name])
    return Number.isFinite(n) && n >= min ? n : fallback
  }
  return {
    staleMs: ms('JARVIS_TURN_STALE_MS', 5 * 60_000, 1_000),
    limitMs: ms('JARVIS_TURN_LIMIT_MS', 15 * 60_000, 1_000),
    graceMs: ms('JARVIS_TURN_GRACE_MS', 15_000, 100),
  }
}

export interface TurnLife {
  /** Last time the reply showed any sign of life (text, a tool call, a model step). */
  lastActivity: number
  /** An approval card is open for it: waiting on the user is not being stuck. */
  waitingOnUser: boolean
}

export type BusyAnswer = 'stop' | 'replace' | 'busy'

/** What to do with a new request that arrives while a reply is still running. */
export function onRequestWhileBusy(text: string, t: TurnLife, s: GuardSettings, now = Date.now()): BusyAnswer {
  if (isStopRequest(text)) return 'stop'
  if (!t.waitingOnUser && now - t.lastActivity > s.staleMs) return 'replace'
  return 'busy'
}

/** The watchdog's question: has this reply been silent for too long? */
export function overLimit(t: TurnLife, s: GuardSettings, now = Date.now()): boolean {
  return !t.waitingOnUser && now - t.lastActivity > s.limitMs
}
