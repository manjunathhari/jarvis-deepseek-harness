/**
 * Room quiet (Jeeves 19 Dec, R-12 carrying J-49): Dan stops answering room noise.
 *
 * On 18 Dec Dan answered about 45 stray spoken fragments one by one ("I can't make that out"),
 * and at one of them said he would stay quiet, then answered 35 more. A prompt rule alone gives
 * another promise he can talk himself out of: every turn the brain gets, it answers. So the
 * relay keeps the state, like listing mode (listing.ts).
 *
 * How it works, per device:
 * - Dan judges each spoken turn as now. When he decides it was not for him (a fragment he can't
 *   make sense of, room talk, the television), he opens his reply with ROOM_MARK. The relay takes
 *   the tag out before anything is shown or spoken (MarkStripper).
 * - ROOM_QUIET_AFTER such spoken replies in a row turn room quiet on, and the relay adds one
 *   line to that reply (QUIET_OFFER_LINE): Dan offers sleep once.
 * - While quiet, a spoken turn gets no model call and nothing spoken: a QUIET_MARK in the chat
 *   (no letters, so the apps say nothing), and the words are not kept on the server.
 * - Escapes (quiet ends and the turn is answered as usual): anything typed, Dan's name, a sleep,
 *   wake or stop phrase, a card waiting for an answer, listing mode, the device going to sleep,
 *   or ROOM_QUIET_IDLE_MS with nothing heard.
 * - Any spoken reply without the tag, or a typed turn, resets the count.
 *
 * Pure: index.ts feeds it and acts on what it returns. JARVIS_ROOM_QUIET=0 turns it off.
 */

/** Dan opens a reply with this when a spoken turn was not meant for him. Never shown or spoken. */
export const ROOM_MARK = '[room]'
/** Tagged spoken replies in a row before Dan goes quiet. */
export const ROOM_QUIET_AFTER = 2
/** Quiet ends by itself after this long with nothing heard. */
export const ROOM_QUIET_IDLE_MS = 10 * 60_000
/** What a dropped turn shows in the chat: no letters or digits, so nothing is said aloud. */
export const QUIET_MARK = '🤫'
/** Added once, to the reply that turns quiet on. */
export const QUIET_OFFER_LINE = "That all sounds like the room rather than me, so I'll keep quiet until you say my name. Say \"go to sleep\" if you'd like the microphone off."

/** Added to Dan's rules for spoken turns while room quiet is on. */
export const ROOM_RULE = `When a spoken turn was plainly not meant for you (a fragment you cannot make sense of, people talking in the room, the television), start your reply with the tag ${ROOM_MARK}, then your usual one short line. The tag is never shown or spoken. Never tag a turn you answer or act on as a real request, and when you are unsure whether it was for you, answer it without the tag. Do not promise to stay quiet yourself: after a run of tagged turns the house goes quiet for you and tells the user how to call you back.`

/** Settings from the environment: JARVIS_ROOM_QUIET=0 off, JARVIS_ROOM_QUIET_AFTER, JARVIS_ROOM_QUIET_IDLE_MS. */
export function roomQuietSettings(env: Record<string, string | undefined>): { on: boolean; after: number; idleMs: number } {
  const on = !['0', 'off', 'false', 'no'].includes((env.JARVIS_ROOM_QUIET ?? '').trim().toLowerCase())
  const n = Number(env.JARVIS_ROOM_QUIET_AFTER)
  const ms = Number(env.JARVIS_ROOM_QUIET_IDLE_MS)
  return {
    on,
    after: Number.isInteger(n) && n >= 2 && n <= 10 ? n : ROOM_QUIET_AFTER,
    idleMs: Number.isFinite(ms) && ms >= 60_000 && ms <= 6 * 3_600_000 ? ms : ROOM_QUIET_IDLE_MS,
  }
}

/** The user said Dan's name: "Dan", "hey Dan", "Dan, what's the time". */
export function addressesDan(text: string): boolean {
  return /\b(?:dan|danny)\b/i.test(text)
}

/** Sleep, wake or stop words: always answered, so "go to sleep" works while quiet. */
export function isListenCommand(text: string): boolean {
  return /\b(?:(?:go\s+to\s+)?sleep|wake\s+up|stop\s+listening|start\s+listening|mute|unmute|be\s+quiet|shut\s+up|i'?m\s+talking\s+to\s+you|are\s+you\s+(?:there|listening))\b/i.test(text)
}

export type QuietCheck =
  | { kind: 'answer' }                         // not quiet: answer as usual
  | { kind: 'drop'; dropped: number }          // quiet: nothing said, no model call
  | { kind: 'woken'; why: string }             // quiet ended by this turn: answer it as usual

export type Escape = { cardWaiting?: boolean; listing?: boolean }

interface DeviceState { run: number; quietSince?: number; last: number; dropped: number }

export class RoomQuiet {
  private readonly devices = new Map<string, DeviceState>()
  private readonly after: number
  private readonly idleMs: number
  constructor(after = ROOM_QUIET_AFTER, idleMs = ROOM_QUIET_IDLE_MS) {
    this.after = after
    this.idleMs = idleMs
  }

  private state(device: string): DeviceState {
    let s = this.devices.get(device)
    if (s === undefined) { s = { run: 0, last: 0, dropped: 0 }; this.devices.set(device, s) }
    return s
  }

  /** True while the device is quiet (an idle quiet ends here). */
  quiet(device: string, now: number): boolean {
    const s = this.devices.get(device)
    if (s?.quietSince === undefined) return false
    if (now - s.last >= this.idleMs) { this.end(device); return false }
    return true
  }

  /** A user turn arrives, before anything else is done with it. */
  check(device: string, text: string, via: 'voice' | 'text', now: number, escape: Escape = {}): QuietCheck {
    if (!this.quiet(device, now)) return { kind: 'answer' }
    const why = via !== 'voice' ? 'typed'
      : addressesDan(text) ? 'name'
      : isListenCommand(text) ? 'listen words'
      : escape.cardWaiting === true ? 'a card waiting'
      : escape.listing === true ? 'listing'
      : undefined
    if (why !== undefined) { this.end(device); return { kind: 'woken', why } }
    const s = this.state(device)
    s.last = now
    s.dropped += 1
    return { kind: 'drop', dropped: s.dropped }
  }

  /**
   * A user turn's reply finished. `marked`: Dan opened it with ROOM_MARK. Returns 'entered' when
   * this reply turned quiet on (add QUIET_OFFER_LINE to it).
   */
  afterReply(device: string, via: 'voice' | 'text', marked: boolean, now: number): 'entered' | 'none' {
    const s = this.state(device)
    if (via !== 'voice' || !marked) { s.run = 0; return 'none' }
    s.run += 1
    if (s.quietSince === undefined && s.run >= this.after) {
      s.quietSince = now
      s.last = now
      s.dropped = 0
      return 'entered'
    }
    return 'none'
  }

  /** Quiet ends (woken, typed to, gone to sleep, idle). */
  end(device: string): { wasQuiet: boolean; dropped: number } {
    const s = this.devices.get(device)
    if (s === undefined) return { wasQuiet: false, dropped: 0 }
    const out = { wasQuiet: s.quietSince !== undefined, dropped: s.dropped }
    s.quietSince = undefined
    s.run = 0
    s.dropped = 0
    return out
  }
}

/**
 * Takes ROOM_MARK off the start of a streamed reply. Text is held only while it could still be
 * the tag (at most its length); after that every piece goes straight through.
 */
export class MarkStripper {
  private held = ''
  private decided = false
  private trimLead = false
  marked = false

  /** A piece of the reply as it streams: what to forward now ('' while undecided). */
  push(delta: string): string {
    if (this.decided) {
      if (!this.trimLead) return delta
      const rest = delta.trimStart()
      if (rest !== '') this.trimLead = false
      return rest
    }
    this.held += delta
    const lead = this.held.trimStart()
    if (lead === '') return ''
    if (lead.length < ROOM_MARK.length) {
      if (ROOM_MARK.startsWith(lead.toLowerCase())) return ''
      return this.release()
    }
    if (lead.slice(0, ROOM_MARK.length).toLowerCase() === ROOM_MARK) {
      this.marked = true
      this.decided = true
      this.held = ''
      const rest = lead.slice(ROOM_MARK.length).trimStart()
      this.trimLead = rest === ''
      return rest
    }
    return this.release()
  }

  /** The reply ended: anything still held goes out. */
  flush(): string {
    if (this.decided) return ''
    return this.release()
  }

  private release(): string {
    this.decided = true
    const out = this.held
    this.held = ''
    return out
  }
}
