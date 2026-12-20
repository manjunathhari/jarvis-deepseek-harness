/**
 * Dan's activity log: what happened in his day-to-day work, for Jeeves to learn from.
 *
 * One JSON line per event in $DSH_HOME/jarvis-activity/YYYY-MM-DD.jsonl (UTC dates):
 *   tool        a tool Dan called: name, ok, milliseconds, the error's first line
 *   turn        a request: device, voice or typed, time to first word, total, status, and the
 *               conversation's size in tokens when it began (ctxTokens)
 *               and the time spent summarising it during the turn (compactMs)
 *   correction  the user correcting Dan ("no, I meant..."), redacted, at most 200 characters
 *   approval    a yes/no card for one of Dan's tool calls: the tool, the outcome, which device
 *               answered (the Ledger, docs/ledger.md)
 *
 * Every line made during one of Dan's requests carries `req`, that request's id (the one the
 * devices, the chat log and the artefact tray use), so a tool call, its card, a correction and the
 * turn they belong to can be joined exactly rather than by time. A card kept for later keeps the
 * request that raised it; its yes runs the tool again as a new request (origin "card"), whose turn
 * and tool lines carry `rerunOf`, the raising request, so the approved action joins its card.
 * Only Dan's own tool calls are logged at all (helpers' and Jeeves' are not); a helper's card
 * gets an approval line without `req`. Lines from before this field have none.
 *
 * A tool line also carries a short call id and a short target (a site's host, a path, a window,
 * an id; see toolTarget), so the Ledger can say what each call touched and join it to its card.
 * Secrets are redacted before anything is written. File contents, replies, and the text a tool
 * writes or searches for are never logged: only the few argument fields toolTarget picks. Old days are deleted after 60 days.
 *
 * Written off the live path: appends are queued and flushed in the background.
 * No DSH imports, so it is unit-tested as is.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export type ActivityEvent =
  | { t: number; kind: 'tool'; name: string; ok: boolean; ms: number; error?: string; by?: string; call?: string; target?: string; aborted?: boolean; req?: string; rerunOf?: string }
  | { t: number; kind: 'approval'; tool: string; outcome: ApprovalOutcome; call?: string; on?: string; by?: string; req?: string }
  | { t: number; kind: 'turn'; device: string; via: string; firstTextMs: number | null; legs?: TurnLegs; totalMs: number; status: string; origin?: string; code?: string; error?: string; model?: string; tools?: number; req?: string; rerunOf?: string; ctxTokens?: number; compactMs?: number; rules?: string[] }
  | { t: number; kind: 'correction'; text: string; device: string; req?: string }
  /** Room quiet (room-quiet.ts): turned on, ended (why), or a spoken turn dropped. Never the words. */
  | { t: number; kind: 'room-quiet'; device: string; event: 'on' | 'off' | 'dropped'; why?: string; dropped?: number }

/**
 * How a card for one of Dan's tool calls ended. Shown to a person: allowed / denied (answered on
 * the device in `on`), expired (nobody answered in time), stopped (the turn was stopped while it
 * was open). Never shown: auto-denied (the relay said no without asking: Jeeves, a helper's
 * non-file card, a second card while one is open), not-shown (a helper's card withdrawn while it
 * waited its turn), no-device (no Jarvis device connected; the server's own rule said no),
 * rule-allowed (no Jarvis device connected; the server's own rule allowed it).
 */
export type ApprovalOutcome = 'allowed' | 'denied' | 'expired' | 'stopped' | 'auto-denied' | 'not-shown' | 'no-device' | 'rule-allowed'

/** The outcomes where a card was actually in front of a person. */
export const SHOWN_OUTCOMES: readonly ApprovalOutcome[] = ['allowed', 'denied', 'expired', 'stopped']

/** How the relay's approval handler ended, beyond DSH's bare outcome. */
export type ApprovalHow = 'auto' | 'not-shown' | 'no-device' | 'expired'

/** DSH's outcome plus how it came about, as one Ledger outcome. */
export function approvalOutcome(outcome: string, how: ApprovalHow | undefined): ApprovalOutcome {
  if (how === 'no-device') return outcome === 'allowed-once' ? 'rule-allowed' : 'no-device'
  if (outcome === 'allowed-once') return 'allowed'
  if (how === 'auto') return 'auto-denied'
  if (how === 'not-shown') return 'not-shown'
  if (outcome === 'rejected') return 'denied'
  return how === 'expired' ? 'expired' : 'stopped'
}

/** An event without its time (the log stamps it). */
export type ActivityInput = ActivityEvent extends infer E ? E extends ActivityEvent ? Omit<E, 't'> & { t?: number } : never : never

/** A reference Jeeves can cite as evidence: "log:2026-12-05#12" (file date, line number). */
export interface LoggedEvent { ref: string; event: ActivityEvent }

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk-(?:ant-)?[A-Za-z0-9_-]{12,})/g, '[key]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[key]'],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/g, '[token]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [token]'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[jwt]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key]'],
  [/\b(?:\d[ -]?){13,19}\b/g, '[number]'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '[hex]'],
  [/\b[A-Za-z0-9+/_-]{48,}={0,2}/g, '[blob]'],
]

/** Remove anything that looks like a secret, a card number or an email address. */
export function redact(text: string): string {
  let out = text
  for (const [re, by] of SECRET_PATTERNS) out = out.replace(re, by)
  return out
}

// ── tool targets (what a call touched) ────────────────────────────────────

export const TARGET_CHARS = 160

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Argument fields that name a web address (the first one present): only the host is kept. */
const URL_KEYS = ['url', 'href', 'link']
/**
 * Fields that may hold a web address but not always (a Morning Room channel is a link or a bare
 * name): only the host of a link; anything else is not kept.
 */
const MAYBE_URL_KEYS = ['channel']
/**
 * Argument fields that name a place on disk, a window, or a thing by id: kept, redacted, cut short.
 * Fields that can hold the user's own words (a tile's title, a window move's `to`) are not here.
 */
const PLACE_KEYS = ['path', 'file', 'filePath', 'folder', 'dir', 'room', 'windowId', 'window', 'id', 'jobId', 'drawerId', 'artifactId', 'reminderId']

const hostOf = (v: string): string | undefined => {
  try { return new URL(v).host || undefined } catch { return undefined }
}

/**
 * A short, redacted line saying what one tool call touched, from a fixed list of argument
 * fields: `host=example.com`, `path=notes/today.md`, `windowId=w-3`. Text a tool writes,
 * sends or searches for (text, content, body, message, query, prompt, code...) is never read,
 * so it cannot reach the log. Undefined when no listed field is present.
 */
export function toolTarget(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const a = args as Record<string, unknown>
  const parts: string[] = []
  const scalar = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : undefined)
  for (const k of URL_KEYS) {
    const v = scalar(a[k])
    if (!v) continue
    parts.push(`host=${hostOf(v) ?? '(not a web address)'}`)
    break
  }
  for (const k of MAYBE_URL_KEYS) {
    const v = scalar(a[k])
    const host = v ? hostOf(v) : undefined
    if (host) parts.push(`${k}=${host}`)
  }
  // Redact each value before it is cut: a cut can break a pattern (an email without its TLD).
  for (const k of PLACE_KEYS) {
    const v = scalar(a[k])
    if (v) parts.push(`${k}=${clip(redact(v), 100)}`)
  }
  if (parts.length === 0) return undefined
  return clip(redact(parts.join(' ')), TARGET_CHARS)
}

/** The last 12 characters of a tool call id: enough to join a call to its card within a day. */
export function shortCall(callId: unknown): string | undefined {
  if (callId === undefined || callId === null) return undefined
  const s = String(callId).replace(/[^A-Za-z0-9_-]/g, '')
  return s === '' ? undefined : s.slice(-12)
}

const CORRECTION = /^(?:no|nope|not that|wrong|that's wrong|that is wrong)\b[\s,.!-]|\bi meant\b|\bthat'?s not what i\b|\bi said\b.*\bnot\b|\byou misunderstood\b/i

/** Whether a user request reads as a correction of Dan's last answer. */
export function isCorrection(text: string): boolean {
  return CORRECTION.test(text.trim())
}

const DAY_MS = 86_400_000
const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export class ActivityLog {
  private queue: string[] = []
  private queuedFor = ''
  private timer: NodeJS.Timeout | undefined

  readonly dir: string
  private readonly now: () => number
  private readonly onError: (message: string) => void
  private readonly keepDays: number
  /** The working rules on now (how-to-work.ts ids), stamped on each turn line; [] = rules off. A line without `rules` predates the stamp. */
  private readonly turnRules: (() => string[]) | undefined

  constructor(dir: string, now: () => number = Date.now, onError: (message: string) => void = () => {}, keepDays = 60, turnRules?: () => string[]) {
    this.dir = dir
    this.now = now
    this.onError = onError
    this.keepDays = keepDays
    this.turnRules = turnRules
  }

  record(event: ActivityInput): void {
    const e = { ...event, t: event.t ?? this.now() } as ActivityEvent
    const clean = e.kind === 'tool' ? {
      ...e,
      ...(e.error ? { error: redact(e.error.split('\n')[0]!).slice(0, 200) } : {}),
      ...(e.target ? { target: clip(redact(e.target), TARGET_CHARS) } : {}),
    }
      : e.kind === 'correction' ? { ...e, text: redact(e.text).slice(0, 200) }
        : e.kind === 'turn' && e.rules === undefined && this.turnRules !== undefined ? { ...e, rules: [...this.turnRules()] }
          : e
    const date = utcDate(clean.t)
    if (date !== this.queuedFor) this.flush()
    this.queuedFor = date
    this.queue.push(JSON.stringify(clean))
    if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), 250)
      this.timer.unref()
    }
  }

  /** Write queued lines now (also called on a timer). */
  flush(): void {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    if (this.queue.length === 0) return
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(join(this.dir, `${this.queuedFor}.jsonl`), `${this.queue.join('\n')}\n`)
    } catch (error) {
      this.onError(`could not write the activity log: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.queue = []
  }

  /** Events of the last `hours`, each with a citable reference. */
  read(hours: number): LoggedEvent[] {
    this.flush()
    const since = this.now() - hours * 3_600_000
    const out: LoggedEvent[] = []
    // Each day's file once (a Set, not a scan of what was read: a 60-day read is ~20k lines).
    const days = new Set<string>()
    for (let d = since - DAY_MS; d <= this.now() + DAY_MS; d += DAY_MS) {
      const date = utcDate(d)
      if (days.has(date)) continue
      days.add(date)
      const file = join(this.dir, `${date}.jsonl`)
      if (!existsSync(file)) continue
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (!line.trim()) return
        try {
          const event = JSON.parse(line) as ActivityEvent
          if (event.t >= since) out.push({ ref: `log:${date}#${i + 1}`, event })
        } catch { /* a torn line */ }
      })
    }
    return out.sort((a, b) => a.event.t - b.event.t)
  }

  /** Whether a "log:DATE#N" reference names a real line. */
  has(ref: string): boolean {
    const m = /^log:(\d{4}-\d{2}-\d{2})#(\d{1,7})$/.exec(ref)
    if (!m) return false
    this.flush()
    const file = join(this.dir, `${m[1]}.jsonl`)
    if (!existsSync(file)) return false
    const line = readFileSync(file, 'utf8').split('\n')[Number(m[2]) - 1]
    return line !== undefined && line.trim() !== ''
  }

  /** Delete days older than keepDays. */
  prune(): void {
    if (!existsSync(this.dir)) return
    const cutoff = utcDate(this.now() - this.keepDays * DAY_MS)
    for (const f of readdirSync(this.dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)
      if (m && m[1]! < cutoff) rmSync(join(this.dir, f), { force: true })
    }
  }
}

/**
 * Where the time to the first word went, in ms from the relay receiving the request (server
 * clock only; timestamps and a count, never text). `ask`: the model was first asked (our own
 * work before it: prompt, compaction). `token`: its first token of any kind. `textStep`: the
 * model step that began the first word (later than `ask` when tools or earlier steps ran first).
 * `steps`: distinct model steps up to the first word (a retried attempt of a step is not another
 * step). Null where it never happened.
 * `rounds`: tool rounds in the whole request (model steps that called tools). `preRounds`: those
 * of them before the first word, while the user heard nothing. Lines from before 14 Dec have neither.
 */
export interface TurnLegs {
  ask: number | null; token: number | null; textStep: number | null; steps: number; rounds?: number; preRounds?: number
  /** Holding lines sent in the request (hold-line.ts) and when the first went, from received. Lines from before 15 Dec have neither. */
  holds?: number; holdMs?: number
}

export function turnLegs(received: number, l: { firstStart?: number; firstChunk?: number; textStart?: number; steps: number; frames?: { rounds: number; preRounds: number }; hold?: { n: number; firstAt?: number } }): TurnLegs {
  const since = (t: number | undefined) => (t === undefined ? null : Math.max(0, t - received))
  return {
    ask: since(l.firstStart), token: since(l.firstChunk), textStep: since(l.textStart), steps: l.steps,
    ...(l.frames === undefined ? {} : { rounds: l.frames.rounds, preRounds: l.frames.preRounds }),
    ...(l.hold === undefined || l.hold.n === 0 || l.hold.firstAt === undefined ? {} : { holds: l.hold.n, holdMs: Math.max(0, l.hold.firstAt - received) }),
  }
}

/** Tool rounds per turn, over turns that recorded them (Outside Council 13 Dec: "count the rounds"). */
export interface RoundStats {
  n: number
  roundsP50: number
  roundsP95: number
  preP50: number
  preP95: number
  /** Turns by tool rounds before the first word: none, one, two or more. */
  pre: { none: number; one: number; more: number }
  /** First word p50 ms for each of those groups (null with no turns in it). */
  firstWordP50Ms: { none: number | null; one: number | null; more: number | null }
  /**
   * Turns with two or more silent rounds that got a holding line, and the p50 of the first thing
   * the user heard from Dan in that group: the holding line or his first word, whichever came first.
   */
  held: number
  firstSoundP50Ms: number | null
}

export function roundStats(turns: Array<{ firstTextMs: number | null; legs?: TurnLegs }>): RoundStats | undefined {
  const have = turns.filter((t): t is { firstTextMs: number | null; legs: TurnLegs & { rounds: number; preRounds: number } } =>
    typeof t.legs?.rounds === 'number' && typeof t.legs?.preRounds === 'number')
  if (have.length === 0) return undefined
  const group = (k: 'none' | 'one' | 'more') => have.filter(t => (k === 'none' ? t.legs.preRounds === 0 : k === 'one' ? t.legs.preRounds === 1 : t.legs.preRounds >= 2))
  const firstP50 = (g: typeof have) => {
    const v = g.map(t => t.firstTextMs).filter((x): x is number => typeof x === 'number')
    return v.length === 0 ? null : pct(v, 50)
  }
  const rounds = have.map(t => t.legs.rounds)
  const pre = have.map(t => t.legs.preRounds)
  const more = group('more')
  const sounds = more.map(t => {
    const v = [t.firstTextMs, t.legs.holdMs].filter((x): x is number => typeof x === 'number')
    return v.length === 0 ? null : Math.min(...v)
  }).filter((x): x is number => x !== null)
  return {
    held: more.filter(t => (t.legs.holds ?? 0) > 0).length,
    firstSoundP50Ms: sounds.length === 0 ? null : pct(sounds, 50),
    n: have.length,
    roundsP50: pct(rounds, 50), roundsP95: pct(rounds, 95),
    preP50: pct(pre, 50), preP95: pct(pre, 95),
    pre: { none: group('none').length, one: group('one').length, more: group('more').length },
    firstWordP50Ms: { none: firstP50(group('none')), one: firstP50(group('one')), more: firstP50(group('more')) },
  }
}

export function roundsLine(r: RoundStats | undefined): string | undefined {
  if (r === undefined) return undefined
  const ms = (v: number | null) => (v === null ? '-' : `${(v / 1000).toFixed(1)} s`)
  return `Tool rounds per turn (${r.n} turns): p50 ${r.roundsP50}, p95 ${r.roundsP95}; before the first word p50 ${r.preP50}, p95 ${r.preP95}. `
    + `Turns with no round before speaking ${r.pre.none} (first word p50 ${ms(r.firstWordP50Ms.none)}), one ${r.pre.one} (${ms(r.firstWordP50Ms.one)}), two or more ${r.pre.more} (${ms(r.firstWordP50Ms.more)}).`
    + (r.held > 0 ? ` A holding line played in ${r.held} of the two-or-more turns; first sound from Dan there p50 ${ms(r.firstSoundP50Ms)}.` : '')
}

export interface LegStats { name: string; label: string; n: number; p50Ms: number; p95Ms: number }

/** The four legs of the first word, p50/p95 over turns that recorded them. */
export function legStats(turns: Array<{ firstTextMs: number | null; legs?: TurnLegs }>): LegStats[] {
  const rows: Array<[string, string, (t: { firstTextMs: number | null; legs: TurnLegs }) => number | null]> = [
    ['ask', 'until the model was asked (our side)', t => t.legs.ask],
    ['token', "model's first token (provider)", t => (t.legs.token === null || t.legs.ask === null ? null : t.legs.token - t.legs.ask)],
    ['before', 'tools and earlier steps', t => (t.legs.textStep === null || t.legs.ask === null ? null : t.legs.textStep - t.legs.ask)],
    ['last', 'last step to first word', t => (t.firstTextMs === null || t.legs.textStep === null ? null : t.firstTextMs - t.legs.textStep)],
  ]
  const withLegs = turns.filter((t): t is { firstTextMs: number | null; legs: TurnLegs } => t.legs !== undefined)
  return rows.map(([name, label, f]) => {
    const v = withLegs.map(f).filter((x): x is number => typeof x === 'number' && x >= 0)
    return { name, label, n: v.length, p50Ms: pct(v, 50), p95Ms: pct(v, 95) }
  })
}

export function legsLine(stats: LegStats[]): string | undefined {
  const have = stats.filter(s => s.n > 0)
  if (have.length === 0) return undefined
  return `Where the first word went (p50/p95 ms, up to ${Math.max(...have.map(s => s.n))} turns): ${have.map(s => `${s.label} ${s.p50Ms}/${s.p95Ms}`).join('; ')}.`
}

export interface ToolStats { name: string; calls: number; failures: number; p50Ms: number; p95Ms: number; errors: Array<{ ref: string; error: string }> }

export interface ActivitySummary {
  hours: number
  turns: number
  failedTurns: number
  firstTextP50Ms: number | null
  firstTextP95Ms: number | null
  /** The first word's legs (turns logged since the legs were added). */
  legs: LegStats[]
  /** Tool rounds per turn (turns logged since rounds were added). */
  rounds?: RoundStats
  slowTurns: Array<{ ref: string; firstTextMs: number | null; totalMs: number; legs?: TurnLegs }>
  tools: ToolStats[]
  corrections: Array<{ ref: string; text: string }>
}

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!
}

/** What went wrong or slowly: per-tool failures and times, slow turns, corrections. */
export function summarize(events: LoggedEvent[], hours: number, slowFirstTextMs = 2_000): ActivitySummary {
  const tools = new Map<string, { ms: number[]; failures: number; errors: Array<{ ref: string; error: string }> }>()
  const turns = events.filter(e => e.event.kind === 'turn') as Array<{ ref: string; event: Extract<ActivityEvent, { kind: 'turn' }> }>
  for (const { ref, event } of events) {
    if (event.kind !== 'tool') continue
    const t = tools.get(event.name) ?? { ms: [], failures: 0, errors: [] }
    t.ms.push(event.ms)
    if (!event.ok) {
      t.failures += 1
      if (t.errors.length < 5) t.errors.push({ ref, error: event.error ?? 'failed' })
    }
    tools.set(event.name, t)
  }
  const first = turns.map(t => t.event.firstTextMs).filter((x): x is number => typeof x === 'number')
  return {
    hours,
    turns: turns.length,
    failedTurns: turns.filter(t => t.event.status === 'failed').length,
    firstTextP50Ms: first.length ? pct(first, 50) : null,
    firstTextP95Ms: first.length ? pct(first, 95) : null,
    legs: legStats(turns.map(t => t.event)),
    ...(roundStats(turns.map(t => t.event)) === undefined ? {} : { rounds: roundStats(turns.map(t => t.event)) }),
    slowTurns: turns.filter(t => t.event.firstTextMs === null || t.event.firstTextMs > slowFirstTextMs).slice(-10)
      .map(t => ({ ref: t.ref, firstTextMs: t.event.firstTextMs, totalMs: t.event.totalMs, ...(t.event.legs ? { legs: t.event.legs } : {}) })),
    tools: [...tools].map(([name, t]) => ({ name, calls: t.ms.length, failures: t.failures, p50Ms: pct(t.ms, 50), p95Ms: pct(t.ms, 95), errors: t.errors }))
      .sort((a, b) => b.failures - a.failures || b.p95Ms - a.p95Ms),
    corrections: events.filter(e => e.event.kind === 'correction').slice(-10)
      .map(e => ({ ref: e.ref, text: (e.event as Extract<ActivityEvent, { kind: 'correction' }>).text })),
  }
}

/** A metric over a window, for before/after comparisons on the scorecard. */
export function metric(events: LoggedEvent[], m: { kind: 'failures' | 'slow' | 'corrections' | 'first-text'; tool?: string }): { value: number; of: number } {
  if (m.kind === 'corrections') {
    return { value: events.filter(e => e.event.kind === 'correction').length, of: events.filter(e => e.event.kind === 'turn').length }
  }
  if (m.kind === 'first-text') {
    const first = events.flatMap(e => (e.event.kind === 'turn' && typeof e.event.firstTextMs === 'number' ? [e.event.firstTextMs] : []))
    return { value: first.length ? pct(first, 50) : 0, of: first.length }
  }
  const calls = events.filter(e => e.event.kind === 'tool' && (m.tool === undefined || e.event.name === m.tool)) as Array<{ event: Extract<ActivityEvent, { kind: 'tool' }> }>
  if (m.kind === 'failures') return { value: calls.filter(c => !c.event.ok).length, of: calls.length }
  return { value: calls.length ? pct(calls.map(c => c.event.ms), 95) : 0, of: calls.length }
}

// ── turn excerpts (for Jeeves's daily reflection) ──────────────────────────

/** One user request and Dan's reply, cut short and redacted. */
export interface TurnExcerpt { t: number; device: string; via: string; status: string; said: string; reply: string }

/** A turn Jeeves can quote: "turn:2026-12-06#4". */
export interface LoggedTurn { ref: string; turn: TurnExcerpt }

export const TURN_SAID_CHARS = 200
export const TURN_REPLY_CHARS = 300

/**
 * Short, redacted excerpts of the user's requests and Dan's replies, so Jeeves can reflect
 * on how Dan thought (not just on what failed). Kept apart from the activity log, in
 * turns-YYYY-MM-DD.jsonl, for 14 days only, and read only by Jeeves's dan_turns tool.
 */
export class TurnLog {
  readonly dir: string
  private readonly now: () => number
  private readonly onError: (message: string) => void
  private readonly keepDays: number

  constructor(dir: string, now: () => number = Date.now, onError: (message: string) => void = () => {}, keepDays = 14) {
    this.dir = dir
    this.now = now
    this.onError = onError
    this.keepDays = keepDays
  }

  record(input: Omit<TurnExcerpt, 't' | 'said' | 'reply'> & { said: string; reply: string; t?: number }): void {
    const cut = (s: string, n: number) => {
      const one = redact(s).replace(/\s+/g, ' ').trim()
      return one.length > n ? `${one.slice(0, n - 1)}…` : one
    }
    const turn: TurnExcerpt = { t: input.t ?? this.now(), device: input.device, via: input.via, status: input.status, said: cut(input.said, TURN_SAID_CHARS), reply: cut(input.reply, TURN_REPLY_CHARS) }
    if (turn.said === '') return
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(join(this.dir, `turns-${utcDate(turn.t)}.jsonl`), `${JSON.stringify(turn)}\n`)
    } catch (error) {
      this.onError(`could not write the turn log: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  read(hours: number): LoggedTurn[] {
    const since = this.now() - hours * 3_600_000
    const out: LoggedTurn[] = []
    for (let d = since - DAY_MS; d <= this.now() + DAY_MS; d += DAY_MS) {
      const date = utcDate(d)
      const file = join(this.dir, `turns-${date}.jsonl`)
      if (!existsSync(file) || out.some(o => o.ref.startsWith(`turn:${date}#`))) continue
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (!line.trim()) return
        try {
          const turn = JSON.parse(line) as TurnExcerpt
          if (turn.t >= since) out.push({ ref: `turn:${date}#${i + 1}`, turn })
        } catch { /* a torn line */ }
      })
    }
    return out.sort((a, b) => a.turn.t - b.turn.t)
  }

  /** The turn a "turn:DATE#N" reference names, if it is real. */
  get(ref: string): TurnExcerpt | undefined {
    const m = /^turn:(\d{4}-\d{2}-\d{2})#(\d{1,7})$/.exec(ref)
    if (!m) return undefined
    const file = join(this.dir, `turns-${m[1]}.jsonl`)
    if (!existsSync(file)) return undefined
    const line = readFileSync(file, 'utf8').split('\n')[Number(m[2]) - 1]
    try { return line ? JSON.parse(line) as TurnExcerpt : undefined } catch { return undefined }
  }

  prune(): void {
    if (!existsSync(this.dir)) return
    const cutoff = utcDate(this.now() - this.keepDays * DAY_MS)
    for (const f of readdirSync(this.dir)) {
      const m = /^turns-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)
      if (m && m[1]! < cutoff) rmSync(join(this.dir, f), { force: true })
    }
  }
}
