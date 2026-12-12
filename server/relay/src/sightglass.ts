/**
 * Sightglass · the board (docs/sightglass.md): a read-only console in which Dan asks the platform
 * a fixed set of factual questions at will, and the user watches every line while the page is open. This file is the session service: one session at a time, the two presence clocks
 * (heartbeat and idle), the JSONL audit log, the summary at close, and the page's HTTP routes.
 *
 * The rules this file enforces (SPEC §5):
 *  - Only the page's POST /jarvis-sightglass/session creates a session. Nothing here is exposed to
 *    Dan that opens one (sightglass-tools.ts registers status, ask and propose only).
 *  - Close is final. A closed session is never reopened; a relay restart starts with none.
 *  - The only writes are this board's own session log and summary (and one error-book line).
 *  - Proposals are records. There is no code path that applies one.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, writeSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { liveAddress } from './browse-live.ts'
import { KINDS, ask as askQuestion, leaksSecret, scrub, secretValues, type Answer, type AskParams, type QuestionDeps } from './sightglass-questions.ts'
import { SIGHTGLASS_HTML } from './sightglass-page.ts'
import { gatherNow, nowSections, readSessions, type MoreDeps, type NowView } from './sightglass-kinds.ts'
import { surfaces } from './surfaces.ts'

export const BASE = '/jarvis-sightglass'
/** The page's Now screen reads the live state at most this often. */
const NOW_CACHE_MS = 15_000
/** One day's headless audit file stops growing past this size. */
export const HEADLESS_DAY_BYTES = 4 * 1024 * 1024
/** With no board open, Dan may ask at most this many questions a minute. */
export const HEADLESS_PER_MINUTE = 30
/** Kinds that read a lot of live state: with no board open, one answer serves for this long. */
const HEADLESS_CACHED = new Set(['now', 'health', 'resources'])
/**
 * Kinds asked only with a board open (the user watching). `sessions` reads earlier boards'
 * transcripts back, so with no page it would be a way to replay them unseen; `now` lists the user's
 * own pending work (Alfred's questions, approval cards and their reasons). Manj, 12 Dec.
 */
export const BOARD_ONLY_KINDS: readonly string[] = ['sessions', 'now']
/** An audit write that fails is said in the error book at most this often. */
const AUDIT_FAILED_EVERY_MS = 10 * 60_000
export type CloseReason = 'user' | 'no-heartbeat' | 'idle' | 'relay-restart'

/** A close reason in plain words, for Dan's closed answer and status (J-25). */
export function closeReasonText(reason: CloseReason | undefined, settings: { idleSeconds: number; graceSeconds: number }): string {
  switch (reason) {
    case 'idle': return `nobody used the board page for ${Math.round(settings.idleSeconds / 60)} minutes`
    case 'no-heartbeat': return `its page stopped checking in for ${settings.graceSeconds} s (the tab was closed, the device lost its connection, or the browser put a background tab to sleep)`
    case 'relay-restart': return 'the relay restarted'
    default: return 'the user closed it'
  }
}
export type Risk = 'low' | 'medium' | 'high'
export type ProposalStatus = 'pending' | 'approved' | 'rejected'

export interface Exchange {
  seq: number
  at: number
  kind: string
  question: string
  why?: string
  status: Answer['status']
  text: string
  facts?: Record<string, unknown>
  redactions: number
}

export interface Proposal {
  id: string
  at: number
  title: string
  risk: Risk
  rationale: string
  diff: string
  status: ProposalStatus
  decidedAt?: number
  decisionNote?: string
}

interface Session {
  id: string
  openedAt: number
  closedAt?: number
  closeReason?: CloseReason
  lastHeartbeat: number
  lastInteraction: number
  /** Dan's last question (J-25): it holds the idle clock off, by at most one idle period past the user's own last use. */
  lastAsk?: number
  summaryPath?: string
  summary?: string
  /** sha256 of the page token that opened it; the token itself is never kept or logged. */
  pageHash: string
  device: string
  seq: number
  exchanges: Exchange[]
  proposals: Proposal[]
  findings: Set<string>
}

export interface BoardSettings {
  on: boolean
  idleSeconds: number
  graceSeconds: number
  dir: string
  retentionDays: number
  maxDiffChars: number
  token?: string
  /** The server log for `logs`, checked once here: a directory or missing file is rejected. */
  serverLog: { path?: string; rejected?: string }
  maxLines: number
  /** Startup notes about clamped values, logged once. */
  notes: string[]
}

const clampInt = (raw: string | undefined, def: number, lo: number, hi: number, name: string, notes: string[]): number => {
  if (raw === undefined || raw.trim() === '') return def
  const n = Number(raw)
  if (!Number.isFinite(n)) { notes.push(`${name}=${raw.slice(0, 20)} is not a number, using ${def}`); return def }
  const v = Math.min(hi, Math.max(lo, Math.round(n)))
  if (v !== n) notes.push(`${name} clamped to ${v}`)
  return v
}

/** The board's settings from the environment (API §5). Odd values are clamped, never fatal. */
export function readSettings(env: Record<string, string | undefined>, dshHome: string): BoardSettings {
  const notes: string[] = []
  let serverLog: BoardSettings['serverLog'] = {}
  const logPath = (env.SIGHTGLASS_SERVER_LOG ?? '').trim()
  if (logPath !== '') {
    try {
      serverLog = statSync(logPath).isFile() ? { path: logPath } : { rejected: 'not a file' }
    } catch {
      serverLog = { rejected: 'no such file' }
    }
  }
  const token = (env.SIGHTGLASS_TOKEN ?? '').trim()
  return {
    on: env.SIGHTGLASS !== '0',
    idleSeconds: clampInt(env.SIGHTGLASS_IDLE_SECONDS, 900, 60, 7200, 'SIGHTGLASS_IDLE_SECONDS', notes),
    graceSeconds: clampInt(env.SIGHTGLASS_GONE_SECONDS, 90, 20, 900, 'SIGHTGLASS_GONE_SECONDS', notes),
    dir: (env.SIGHTGLASS_LOG_DIR ?? '').trim() || join(dshHome, 'sightglass'),
    retentionDays: clampInt(env.SIGHTGLASS_RETENTION_DAYS, 30, 1, 365, 'SIGHTGLASS_RETENTION_DAYS', notes),
    maxDiffChars: clampInt(env.SIGHTGLASS_MAX_DIFF_CHARS, 20_000, 1_000, 100_000, 'SIGHTGLASS_MAX_DIFF_CHARS', notes),
    maxLines: clampInt(env.SIGHTGLASS_MAX_LINES, 40, 1, 40, 'SIGHTGLASS_MAX_LINES', notes),
    serverLog,
    notes,
    ...(token !== '' ? { token } : {}),
  }
}

export interface BoardOptions {
  settings: BoardSettings
  deps: Omit<QuestionDeps, 'serverLog' | 'maxLines' | 'board'>
  now?: () => number
  /** Files one line in the error book (sightglass.session / .ask.failed / .finding). */
  report?(entry: { source: string; device: string; severity: 'info' | 'warn'; kind: string; message: string }): void
  /** How often the presence clock looks (ms, default 2000); 0 = never (tests tick by hand). */
  tickMs?: number
}

export type OpenResult =
  | { ok: true; created: boolean; session: { id: string; openedAt: number; idleSeconds: number; graceSeconds: number } }
  | { ok: false; error: 'open_elsewhere'; session: { id: string; openedAt: number; device: string } }
  | { ok: false; error: 'off' }

export interface AskResult { ok: boolean; status: Answer['status']; kind: string; session?: string; text: string; redactions: number; cachedAgeSec?: number }

/** Where a headless ask came from: Dan's conversation, its turn, and that turn's start in the log. */
export interface AskOrigin { chat?: string; turn?: number; turnSeq?: number }

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const hex = (n: number) => randomBytes(n).toString('hex')
const stamp = (ms: number) => { const d = new Date(ms).toISOString(); return `${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${d.slice(11, 13)}${d.slice(14, 16)}` }
const RISKS: Risk[] = ['low', 'medium', 'high']

export class Board {
  readonly settings: BoardSettings
  private readonly deps: QuestionDeps
  private readonly now: () => number
  private readonly report: BoardOptions['report']
  private readonly sessionsDir: string
  private current?: Session
  private asking = 0
  /**
   * Headless asks: numbered apart, so their audit never touches a live session's log. The numbers
   * start again at each relay start; `boot` on every line tells one start's run from the next.
   */
  private headlessSeq = 0
  private readonly bootId = hex(4)
  private readonly headlessFindings = new Set<string>()
  /** The day of the last headless write: a new day runs the retention sweep once (not only at start). */
  private headlessDay = ''
  private headlessFull = ''
  private auditFailedAt = 0
  private headlessAsks: number[] = []
  private readonly headlessCache = new Map<string, { at: number; answer: Awaited<ReturnType<typeof askQuestion>> }>()
  private timer?: NodeJS.Timeout
  private readonly secrets: string[]
  /** Set once at startup: how many old session files retention removed. */
  readonly removedOnStart: number

  constructor(opts: BoardOptions) {
    this.settings = opts.settings
    this.now = opts.now ?? Date.now
    this.report = opts.report
    this.deps = {
      ...opts.deps,
      serverLog: opts.settings.serverLog,
      maxLines: opts.settings.maxLines,
      board: { on: opts.settings.on, idleSeconds: opts.settings.idleSeconds, graceSeconds: opts.settings.graceSeconds },
      // "now" lists the open board's pending proposals; "sessions" reads the board's own logs.
      proposals: () => (this.live()?.proposals ?? []).filter(p => p.status === 'pending').map(p => ({ id: p.id, title: p.title, risk: p.risk })),
      sessions: () => readSessions(this.sessionsDir),
    }
    this.secrets = secretValues(opts.deps.env)
    this.sessionsDir = join(opts.settings.dir, 'sessions')
    mkdirSync(this.sessionsDir, { recursive: true })
    // A relay start has no session: whatever was open before the restart is gone (SPEC §6).
    rmSync(join(opts.settings.dir, 'state.json'), { force: true })
    this.removedOnStart = this.retention()
    this.headlessDay = new Date(this.now()).toISOString().slice(0, 10)
    const tick = opts.tickMs ?? 2_000
    if (tick > 0) {
      this.timer = setInterval(() => this.tick(), tick)
      this.timer.unref()
    }
  }

  /** Delete session logs and summaries older than the retention period. */
  private retention(): number {
    const cutoff = this.now() - this.settings.retentionDays * 86_400_000
    let n = 0
    for (const name of readdirSync(this.sessionsDir)) {
      if (!/^sg_[\w-]+\.(jsonl|md)$/.test(name)) continue
      try {
        if (statSync(join(this.sessionsDir, name)).mtimeMs < cutoff) { rmSync(join(this.sessionsDir, name), { force: true }); n++ }
      } catch { /* gone already */ }
    }
    // Headless asks: one file per day, pruned by its last write.
    try {
      const dir = join(this.sessionsDir, 'headless')
      for (const name of readdirSync(dir)) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
        const file = join(this.sessionsDir, 'headless', name)
        if (statSync(file).mtimeMs < cutoff) { rmSync(join(this.sessionsDir, 'headless', name), { force: true }); n++ }
      }
    } catch { /* no headless asks yet */ }
    return n
  }

  private log(s: Session, type: string, payload: Record<string, unknown> = {}): void {
    appendFileSync(join(this.sessionsDir, `${s.id}.jsonl`), `${JSON.stringify({ t: this.now(), session: s.id, seq: s.seq++, type, ...payload })}\n`)
  }

  /**
   * A question asked with no board open: answered read-only, audited apart from any session. The ask
   * and its answer go in one write with one size check, so the cap never splits an exchange.
   */
  private headlessLog(lines: Array<Record<string, unknown>>, origin: AskOrigin): void {
    try {
      const dir = join(this.sessionsDir, 'headless')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const day = new Date(this.now()).toISOString().slice(0, 10)
      if (day !== this.headlessDay) { this.headlessDay = day; this.retention() }
      const file = join(dir, `${day}.jsonl`)
      // A day's audit is capped: asks at will must not fill the disk. Past the cap the answer still
      // goes to Dan; the audit stops for the day and says so once, in the error book and in the file
      // itself (a "full" line, so a relay restart later that day does not say it again).
      let size = 0
      try { size = statSync(file).size } catch { /* first write today */ }
      if (size >= HEADLESS_DAY_BYTES) {
        if (this.headlessFull !== day) {
          this.headlessFull = day
          if (!tailHas(file, '"type":"full"')) {
            appendFileSync(file, `${JSON.stringify({ t: this.now(), session: 'headless', boot: this.bootId, type: 'full', bytes: HEADLESS_DAY_BYTES })}\n`, { mode: 0o600 })
            this.file('warn', 'sightglass.headless.full', `headless audit for ${day} reached ${HEADLESS_DAY_BYTES} bytes; later asks today are answered but not logged`)
          }
        }
        return
      }
      const who = {
        ...(origin.chat !== undefined ? { chat: origin.chat } : {}),
        ...(origin.turn !== undefined ? { turn: origin.turn } : {}),
        ...(origin.turnSeq !== undefined ? { turnSeq: origin.turnSeq } : {}),
      }
      const at = this.now()
      const body = lines.map((l, i) => `${JSON.stringify({ t: at, session: 'headless', boot: this.bootId, seq: this.headlessSeq + i, ...who, ...l })}\n`).join('')
      // A torn last line (an earlier write cut short) is ended first, so this exchange still parses.
      const data = Buffer.from(size > 0 && !tailEndsWithNewline(file) ? `\n${body}` : body)
      const fd = openSync(file, 'a', 0o600)
      let written = 0
      try {
        while (written < data.length) written += writeSync(fd, data, written, data.length - written)
      } catch (error) {
        // Part of the exchange may be in the file: its numbers are used up, never handed out again.
        if (written > 0) this.headlessSeq += lines.length
        throw error
      } finally {
        closeSync(fd)
      }
      // Numbers move on only once the lines are written: a write that put nothing in leaves no gap.
      this.headlessSeq += lines.length
    } catch (error) {
      // The answer stands; the audit is best effort, but a failing one is said (at most every 10 min).
      const at = this.now()
      if (at - this.auditFailedAt >= AUDIT_FAILED_EVERY_MS) {
        this.auditFailedAt = at
        this.file('warn', 'sightglass.audit.failed', `headless audit could not be written: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private live(): Session | undefined {
    return this.current !== undefined && this.current.closedAt === undefined ? this.current : undefined
  }

  /** The user's Open, from the page. Same page token while open → the same session (attach). */
  open(pageToken: string, device: string): OpenResult {
    if (!this.settings.on) return { ok: false, error: 'off' }
    this.tick()
    const live = this.live()
    if (live !== undefined) {
      if (live.pageHash === hash(pageToken)) return { ok: true, created: false, session: this.brief(live) }
      return { ok: false, error: 'open_elsewhere', session: { id: live.id, openedAt: live.openedAt, device: live.device } }
    }
    const at = this.now()
    const s: Session = {
      id: `sg_${stamp(at)}_${hex(3)}`, openedAt: at, lastHeartbeat: at, lastInteraction: at,
      pageHash: hash(pageToken), device, seq: 0, exchanges: [], proposals: [], findings: new Set(),
    }
    this.current = s
    this.log(s, 'open', { device })
    return { ok: true, created: true, session: this.brief(s) }
  }

  private brief(s: Session) {
    return { id: s.id, openedAt: s.openedAt, idleSeconds: this.settings.idleSeconds, graceSeconds: this.settings.graceSeconds }
  }

  private owns(s: Session, pageToken: string): boolean {
    const a = Buffer.from(s.pageHash, 'hex')
    const b = Buffer.from(hash(pageToken), 'hex')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  heartbeat(id: string, pageToken: string, interacted: boolean): { ok: true; closesInSec: number } | { ok: false; error: 'closed'; reason?: CloseReason } | { ok: false; error: 'not_this_session' } {
    this.tick()
    const s = this.current
    if (s === undefined || s.id !== id || !this.owns(s, pageToken)) return { ok: false, error: 'not_this_session' }
    if (s.closedAt !== undefined) return { ok: false, error: 'closed', ...(s.closeReason ? { reason: s.closeReason } : {}) }
    const at = this.now()
    // A page that comes back after a long silence (a lost network) is noted, not trusted blindly.
    if (at - s.lastHeartbeat > 30_000) this.log(s, 'heartbeat-gap', { seconds: Math.round((at - s.lastHeartbeat) / 1000) })
    s.lastHeartbeat = at
    if (interacted) s.lastInteraction = at
    return { ok: true, closesInSec: this.closesIn(s) }
  }

  private closesIn(s: Session): number {
    const at = this.now()
    const idleLeft = this.settings.idleSeconds - (at - this.idleSince(s)) / 1000
    const graceLeft = this.settings.graceSeconds - (at - s.lastHeartbeat) / 1000
    return Math.max(0, Math.floor(Math.min(idleLeft, graceLeft)))
  }

  /**
   * Where the idle clock counts from: the user's last use, or Dan's last question if later, but
   * never more than one idle period past the user's last use (J-25).
   */
  private idleSince(s: Session): number {
    if (s.lastAsk === undefined || s.lastAsk <= s.lastInteraction) return s.lastInteraction
    return Math.min(s.lastAsk, s.lastInteraction + this.settings.idleSeconds * 1000)
  }

  /** The presence clock: closes the session when heartbeats stop or the user goes idle. */
  tick(): void {
    const s = this.live()
    if (s === undefined) return
    const at = this.now()
    if (at - s.lastHeartbeat >= this.settings.graceSeconds * 1000) this.close(s.id, 'no-heartbeat')
    else if (at - this.idleSince(s) >= this.settings.idleSeconds * 1000) this.close(s.id, 'idle')
  }

  /** Close: final. Writes the summary and one error-book line. A user close needs the opener's page. */
  close(id: string, reason: CloseReason, pageToken?: string): { ok: true; closedAt: number; reason: CloseReason; summary: string; serverPath: string } | { ok: false; error: 'closed'; reason?: CloseReason; serverPath?: string } | { ok: false; error: 'not_this_session' } {
    const s = this.current
    if (s === undefined || s.id !== id) return { ok: false, error: 'not_this_session' }
    if (reason === 'user' && (pageToken === undefined || !this.owns(s, pageToken))) return { ok: false, error: 'not_this_session' }
    if (s.closedAt !== undefined) return { ok: false, error: 'closed', ...(s.closeReason ? { reason: s.closeReason } : {}), ...(s.summaryPath ? { serverPath: s.summaryPath } : {}) }
    s.closedAt = this.now()
    s.closeReason = reason
    this.log(s, 'close', { reason, questions: s.exchanges.length, proposals: s.proposals.length })
    const summary = this.summaryOf(s)
    const path = join(this.sessionsDir, `${s.id}.md`)
    try {
      writeFileSync(path, summary)
      s.summaryPath = path
    } catch { /* the transcript log stays the record */ }
    s.summary = summary
    this.file('info', 'sightglass.session', `${s.id} closed (${reason}): ${s.exchanges.length} question${s.exchanges.length === 1 ? '' : 's'}, ${s.proposals.length} proposal${s.proposals.length === 1 ? '' : 's'}`)
    return { ok: true, closedAt: s.closedAt, reason, summary, serverPath: s.summaryPath ?? '' }
  }

  private file(severity: 'info' | 'warn', kind: string, message: string): void {
    try { this.report?.({ source: 'relay', device: 'server', severity, kind, message }) } catch { /* the error book is best effort */ }
  }

  private nowCache: { id: string; at: number; view: NowView } | undefined

  /**
   * The page's Now screen: the same three sections as the "now" kind, asked by the user's own page
   * (never by Dan), for the open board only. Read-only; at most one fresh read every 15 s.
   */
  async nowView(id: string, pageToken: string): Promise<{ ok: true; view: NowView; cached: boolean } | { ok: false; error: 'closed' | 'not_this_session' }> {
    this.tick()
    const s = this.current
    if (s === undefined || s.id !== id || !this.owns(s, pageToken)) return { ok: false, error: 'not_this_session' }
    if (s.closedAt !== undefined) return { ok: false, error: 'closed' }
    const at = this.now()
    if (this.nowCache !== undefined && this.nowCache.id === id && at - this.nowCache.at < NOW_CACHE_MS) return { ok: true, view: this.nowCache.view, cached: true }
    const facts = await gatherNow({ ...this.deps, now: this.now } as unknown as MoreDeps)
    this.tick()
    if (this.live() !== s) return { ok: false, error: 'closed' }
    const raw = nowSections(facts)
    const line = (t: string) => this.safe(this.clean(t, 400))
    const view: NowView = { at: raw.at, footer: line(raw.footer), sections: raw.sections.map(sec => ({ ...sec, countText: line(sec.countText), items: sec.items.map(line), notes: sec.notes.map(line) })) }
    this.nowCache = { id, at, view }
    this.log(s, 'now', { counts: Object.fromEntries(view.sections.map(sec => [sec.key, sec.count])) })
    return { ok: true, view, cached: false }
  }

  /**
   * Dan's question. With a board open the exchange joins its transcript and log; with none it is
   * answered read-only and audited apart (`sessions/headless/<day>.jsonl`), so asking at will never
   * writes into a session the user is watching. A board that closes mid-ask still drops the answer.
   */
  async ask(rawKind: string, params: AskParams, why?: string, origin: AskOrigin = {}): Promise<AskResult> {
    // Only a known kind name is ever logged or shown; anything else is refused by the router as "other".
    const kind = (KINDS as readonly string[]).includes(rawKind) ? rawKind : 'other'
    this.tick()
    const s = this.live()
    // Dan asking while the page is still checking in means the user is likely talking about it:
    // that holds the idle clock off (J-25), but only for one idle period past the user's own last
    // click or key, so a page left alone still closes. Only an open board has a clock to hold.
    if (s !== undefined) s.lastAsk = this.now()
    if (s === undefined) {
      const refused = this.headlessRefusal(kind)
      if (refused !== undefined) return refused
    }
    const cacheKey = s === undefined && HEADLESS_CACHED.has(kind) ? `${kind} ${JSON.stringify(params ?? {})}` : undefined
    const hit = cacheKey === undefined ? undefined : this.headlessCache.get(cacheKey)
    let answer: Awaited<ReturnType<typeof askQuestion>>
    let cached = false
    let cachedAgeSec = 0
    if (hit !== undefined && this.now() - hit.at < NOW_CACHE_MS) {
      answer = hit.answer
      cached = true
      cachedAgeSec = Math.floor((this.now() - hit.at) / 1000)
    } else {
      this.asking++
      try {
        answer = await askQuestion(rawKind, params, { ...this.deps, now: this.now })
      } finally {
        this.asking--
      }
      // Only a clean answer is kept: a "Not known", a refusal or a failed read is asked fresh next time.
      if (cacheKey !== undefined && answer.status === 'ok' && answer.failed === undefined) {
        this.headlessCache.clear()
        this.headlessCache.set(cacheKey, { at: this.now(), answer })
      }
    }
    this.tick()
    // The user closed it, or it timed out, while the answer was being read: that answer is dropped.
    if (s !== undefined && this.live() !== s) return this.closedAnswer(kind, s)
    const whyLine = why === undefined ? undefined : this.safe(this.clean(why, 200))
    if (s === undefined) {
      this.headlessLog([
        { type: 'ask', kind, question: answer.question, ...(whyLine ? { why: whyLine } : {}) },
        { type: 'answer', kind, status: answer.status, text: answer.text, redactions: answer.redactions, ...(cached ? { cached: true } : {}) },
      ], origin)
      if (answer.failed) this.file('warn', 'sightglass.ask.failed', `headless: ${kind} failed (${answer.failed})`)
      for (const f of answer.findings ?? []) {
        if (this.headlessFindings.has(f)) continue
        this.headlessFindings.add(f)
        this.file('info', 'sightglass.finding', `headless: ${f}`)
      }
      return { ok: answer.status === 'ok', status: answer.status, kind, session: 'headless', text: answer.text, redactions: answer.redactions, ...(cached ? { cachedAgeSec } : {}) }
    }
    const ex: Exchange = {
      seq: s.seq, at: this.now(), kind, question: answer.question, status: answer.status, text: answer.text, redactions: answer.redactions,
      ...(whyLine ? { why: whyLine } : {}), ...(answer.facts ? { facts: answer.facts } : {}),
    }
    s.exchanges.push(ex)
    this.log(s, 'ask', { kind, question: ex.question, ...(whyLine ? { why: whyLine } : {}) })
    this.log(s, 'answer', { kind, status: ex.status, text: ex.text, redactions: ex.redactions })
    if (answer.failed) this.file('warn', 'sightglass.ask.failed', `${s.id}: ${kind} failed (${answer.failed})`)
    for (const f of answer.findings ?? []) {
      if (s.findings.has(f)) continue
      s.findings.add(f)
      this.file('info', 'sightglass.finding', `${s.id}: ${f}`)
    }
    return { ok: answer.status === 'ok', status: answer.status, kind, session: s.id, text: answer.text, redactions: answer.redactions }
  }

  /**
   * A closed answer. For a proposal: no board is open. For a question whose board closed while it was
   * being answered (`dropped`): why it closed, and that the question can simply be asked again.
   */
  private closedAnswer(kind: string, dropped?: Session): AskResult {
    const where = this.address() ?? `${BASE}/`
    if (dropped !== undefined) {
      const next = this.live()
      const again = next !== undefined
        ? `ask again and it goes to the open board ${next.id}`
        : 'ask again and it is answered with no board open (read-only, not on the page)'
      return { ok: false, status: 'closed', kind, text: `Closed while answering: board ${dropped.id} closed before the answer was ready, because ${closeReasonText(dropped.closeReason, this.settings)}. The answer was dropped; ${again}. Tell the user the reason once.`, redactions: 0 }
    }
    return { ok: false, status: 'closed', kind, text: `Closed: ${this.closedWhy()} ${kind === 'propose' ? 'A proposal' : 'This'} needs an open board. The user opens it at ${where} (tailnet only).`, redactions: 0 }
  }

  /** With no board open: a board-only kind, or too many asks in a minute, is refused before any work. */
  private headlessRefusal(kind: string): AskResult | undefined {
    const where = this.address() ?? `${BASE}/`
    // Every attempt counts toward the minute's cap, a refused one too.
    const at = this.now()
    this.headlessAsks = this.headlessAsks.filter(t => at - t < 60_000)
    if (this.headlessAsks.length >= HEADLESS_PER_MINUTE) {
      return { ok: false, status: 'refused', kind, text: `Refused: ${HEADLESS_PER_MINUTE} questions in the last minute with no board open. Wait a minute, then ask again.`, redactions: 0 }
    }
    this.headlessAsks.push(at)
    if (BOARD_ONLY_KINDS.includes(kind)) {
      return { ok: false, status: 'refused', kind, text: `Refused: ${kind} is asked only with a board open, so the user sees it. The user opens it at ${where} (tailnet only).`, redactions: 0 }
    }
    return undefined
  }

  /** Why the board is not open, in one sentence, from the last session's close (J-25). */
  closedWhy(): string {
    const s = this.current
    if (s === undefined) return 'the board has not been opened since the relay started.'
    // A new board opened while the question ran (the old one was closed): this answer belonged to the old one.
    if (s.closedAt === undefined) return 'a new board is open now (the earlier one closed).'
    const ago = Math.max(0, Math.round((this.now() - s.closedAt) / 60_000))
    const when = ago === 0 ? 'just now' : `${ago} min ago`
    return `the board closed ${when} because ${closeReasonText(s.closeReason, this.settings)}.`
  }

  /** Dan's line, or a proposal field: one line or block of plain text, scrubbed and cut. */
  private clean(text: string, max: number, multiline = false): string {
    const flat = multiline ? text.replace(/\r\n?/g, '\n') : text.replace(/\s+/g, ' ').trim()
    const out = scrub(flat).text
    return out.length > max ? `${out.slice(0, max - 1)}…` : out
  }

  /** Free text after redaction: replaced whole when a configured secret value still shows. */
  private safe(text: string): string {
    return leaksSecret(text, this.secrets) ? '[withheld: secret match]' : text
  }

  /** Dan's proposal: appended to the session, never applied. */
  propose(input: { title?: unknown; diff?: unknown; risk?: unknown; rationale?: unknown }): { ok: true; proposalId: string } | { ok: false; status: 'closed' | 'refused'; message: string } {
    this.tick()
    const s = this.live()
    if (s === undefined) return { ok: false, status: 'closed', message: this.closedAnswer('propose').text }
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : ''
    const diff = typeof input.diff === 'string' ? input.diff : ''
    const risk = input.risk as Risk
    if (title === '' || title.length > 120) return { ok: false, status: 'refused', message: 'Refused: title must be 1 to 120 characters.' }
    if (rationale === '' || rationale.length > 400) return { ok: false, status: 'refused', message: 'Refused: rationale must be 1 to 400 characters.' }
    if (diff === '' || diff.length > this.settings.maxDiffChars) return { ok: false, status: 'refused', message: `Refused: diff must be 1 to ${this.settings.maxDiffChars} characters.` }
    if (!RISKS.includes(risk)) return { ok: false, status: 'refused', message: 'Refused: risk must be low, medium or high.' }
    const p: Proposal = {
      id: `p_${hex(2)}`, at: this.now(), title: this.clean(title, 120), risk, rationale: this.clean(rationale, 400),
      diff: this.clean(diff, this.settings.maxDiffChars, true), status: 'pending',
    }
    if (leaksSecret(`${p.title}\n${p.rationale}\n${p.diff}`, this.secrets)) return { ok: false, status: 'refused', message: 'Refused: the proposal contains a configured secret value, so it was not recorded.' }
    s.proposals.push(p)
    this.log(s, 'propose', { id: p.id, title: p.title, risk: p.risk, rationale: p.rationale, diffChars: p.diff.length })
    return { ok: true, proposalId: p.id }
  }

  /** The user's decision on a proposal: a record only. Nothing is applied, ever. */
  decide(id: string, pid: string, pageToken: string, decision: unknown, reason: unknown): { ok: true; status: ProposalStatus } | { ok: false; error: 'not_this_session' | 'closed' | 'already_decided' | 'bad_request'; detail?: string } {
    this.tick()
    const s = this.current
    if (s === undefined || s.id !== id || !this.owns(s, pageToken)) return { ok: false, error: 'not_this_session' }
    if (s.closedAt !== undefined) return { ok: false, error: 'closed' }
    const p = s.proposals.find(x => x.id === pid)
    if (p === undefined) return { ok: false, error: 'bad_request', detail: 'no such proposal' }
    if (p.status !== 'pending') return { ok: false, error: 'already_decided' }
    if (decision !== 'approve' && decision !== 'reject') return { ok: false, error: 'bad_request', detail: 'decision must be approve or reject' }
    const note = typeof reason === 'string' ? this.safe(this.clean(reason, 300)) : ''
    if (decision === 'reject' && note === '') return { ok: false, error: 'bad_request', detail: 'a rejection needs a reason' }
    p.status = decision === 'approve' ? 'approved' : 'rejected'
    p.decidedAt = this.now()
    if (decision === 'reject') p.decisionNote = note
    s.lastInteraction = p.decidedAt
    this.log(s, 'decide', { id: p.id, status: p.status, ...(p.decisionNote ? { note: p.decisionNote } : {}) })
    return { ok: true, status: p.status }
  }

  /** The page's polling answer: the current (or last) session, exchanges after `since`. */
  state(since: number | undefined, pageToken: string | undefined, address: string | undefined): Record<string, unknown> {
    this.tick()
    const s = this.current
    const at = this.now()
    if (s === undefined) return { now: at, on: this.settings.on, session: null, exchanges: [], proposals: [], nextSeq: 0, asking: false, ...(address ? { address } : {}) }
    const mine = pageToken !== undefined && this.owns(s, pageToken)
    const open = s.closedAt === undefined
    return {
      now: at,
      on: this.settings.on,
      session: {
        id: s.id, openedAt: s.openedAt, closedAt: s.closedAt ?? null, closeReason: s.closeReason ?? null, device: s.device, mine,
        lastHeartbeatAgeSec: Math.floor((at - s.lastHeartbeat) / 1000), lastInteractionAgeSec: Math.floor((at - s.lastInteraction) / 1000),
        idleSeconds: this.settings.idleSeconds, graceSeconds: this.settings.graceSeconds,
        idleLeftSec: open ? Math.max(0, Math.floor(this.settings.idleSeconds - (at - this.idleSince(s)) / 1000)) : 0,
        lastAskAgeSec: s.lastAsk === undefined ? null : Math.floor((at - s.lastAsk) / 1000),
        closesInSec: open ? this.closesIn(s) : 0,
        summaryPath: mine ? (s.summaryPath ?? null) : null,
      },
      // The transcript is shown only to the page that opened it; another device sees the holder only.
      exchanges: mine ? s.exchanges.filter(e => since === undefined || e.seq > since).map(({ facts: _f, ...e }) => e) : [],
      proposals: mine ? s.proposals : [],
      nextSeq: s.seq,
      asking: open && this.asking > 0,
      ...(mine && s.summary ? { summary: s.summary } : {}),
      ...(address ? { address } : {}),
    }
  }

  /** What Dan's sightglass_status says. */
  status(): { open: boolean; sessionId?: string; openedAt?: number; device?: string; lastHeartbeatAgeSec?: number; closesInSec?: number; pendingProposals: number; lastClosed?: { id: string; reason: string; why: string; summary?: string } } {
    this.tick()
    const s = this.current
    if (s === undefined) return { open: false, pendingProposals: 0 }
    if (s.closedAt !== undefined) {
      return { open: false, pendingProposals: 0, lastClosed: { id: s.id, reason: s.closeReason ?? 'user', why: closeReasonText(s.closeReason, this.settings), ...(s.summary ? { summary: s.summary } : {}) } }
    }
    const at = this.now()
    return {
      open: true, sessionId: s.id, openedAt: s.openedAt, device: s.device, lastHeartbeatAgeSec: Math.floor((at - s.lastHeartbeat) / 1000),
      closesInSec: this.closesIn(s), pendingProposals: s.proposals.filter(p => p.status === 'pending').length,
    }
  }

  private summaryOf(s: Session): string {
    const t = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
    const lines = [
      `# Sightglass · the board — ${s.id}`, '',
      `Opened ${t(s.openedAt)} on ${s.device}; closed ${t(s.closedAt!)} (${s.closeReason}).`,
      `${s.exchanges.length} question${s.exchanges.length === 1 ? '' : 's'}, ${s.proposals.length} proposal${s.proposals.length === 1 ? '' : 's'}.`, '',
      '## What was asked and found', '',
    ]
    if (s.exchanges.length === 0) lines.push('Nothing was asked.')
    for (const e of s.exchanges) {
      lines.push(`- ${t(e.at).slice(11)} · ${e.question} → **${e.status}**${e.why ? ` (Dan asked because: ${e.why})` : ''}`)
      lines.push('', '```', e.text, '```', '')
    }
    if (s.findings.size > 0) lines.push('', '## Findings', '', ...[...s.findings].map(f => `- ${f}`))
    lines.push('', '## Proposals', '')
    if (s.proposals.length === 0) lines.push('None.')
    for (const p of s.proposals) {
      lines.push(`- ${p.id} · ${p.title} · risk ${p.risk} · **${p.status}**${p.decisionNote ? ` (reason: ${p.decisionNote})` : ''}`, `  ${p.rationale}`, '', '```diff', p.diff, '```', '')
    }
    const next: string[] = []
    const pending = s.proposals.filter(p => p.status === 'pending')
    if (pending.length) next.push(`Decide ${pending.length === 1 ? 'the pending proposal' : `the ${pending.length} pending proposals`} (approve, reject, or hand to Alfred).`)
    if (s.proposals.some(p => p.status === 'approved')) next.push('Approved proposals were recorded only: nothing was applied. Hand them to Alfred if they should be made.')
    const unknowns = s.exchanges.filter(e => e.status === 'unknown')
    if (unknowns.length) next.push(`The board could not see ${unknowns.length === 1 ? 'one thing' : `${unknowns.length} things`}: ${unknowns.map(e => e.kind).join(', ')}. Do not fill the gap with a guess.`)
    lines.push('', '## Next steps', '', ...(next.length ? next.map(n => `- ${n}`) : ['- None.']), '')
    return lines.join('\n')
  }

  address(): string | undefined { return this.addressFn?.() }
  addressFn?: () => string | undefined

  /** The relay is stopping: close what is open (relay-restart), best effort. */
  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    const s = this.live()
    if (s !== undefined) this.close(s.id, 'relay-restart')
  }
}

// ── HTTP: the page and its JSON (API §1) ─────────────────────────────────

export interface HttpRequest { method: string; url: string; headers: Record<string, string | undefined>; body: string }
export interface HttpResponse { status: number; headers: Record<string, string>; body: string }

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const json = (status: number, body: unknown, extra: Record<string, string> = {}): HttpResponse =>
  ({ status, headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra }, body: JSON.stringify(body) })
const err = (status: number, error: string, detail: string, extra: Record<string, unknown> = {}) => json(status, { error, detail, ...extra })
const COOKIE = 'sg_page'
export const MAX_BODY = 8 * 1024

function cookieOf(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, v] = part.trim().split('=')
    if (k === COOKIE && v !== undefined && /^[0-9a-f]{32}$/.test(v)) return v
  }
  return undefined
}

/** A short device family from the user agent: pc or phone, plus the browser. Never more. */
export function deviceOf(ua: string | undefined): string {
  const u = ua ?? ''
  const phone = /Android|iPhone|iPad|Mobile/i.test(u)
  const os = /Android/i.test(u) ? 'android' : /iPhone|iPad/i.test(u) ? 'ios' : /Windows/i.test(u) ? 'win' : /Mac OS/i.test(u) ? 'mac' : /Linux/i.test(u) ? 'linux' : 'other'
  const br = /Edg\//.test(u) ? 'edge' : /Chrome\//.test(u) ? 'chrome' : /Firefox\//.test(u) ? 'firefox' : /Safari\//.test(u) ? 'safari' : 'web'
  return `${phone ? 'phone' : 'pc'} (${br}-${os})`
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Answer one request under /jarvis-sightglass. Pure apart from the board: the tests call it directly. */
export function handle(board: Board | undefined, req: HttpRequest, address?: string, allowedHosts: string[] = [], offReason = 'the board could not start'): HttpResponse | Promise<HttpResponse> {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : url.pathname
  const method = req.method.toUpperCase()
  if (board === undefined || !board.settings.on) {
    if (path === '' || path === '/') return { status: 200, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' }, body: SIGHTGLASS_HTML }
    // The page reads this to show "The board is off: …" (POSTs stay 503).
    if (path === '/state.json' && (method === 'GET' || method === 'HEAD')) return json(200, { on: false, reason: board === undefined ? offReason : 'SIGHTGLASS=0', session: null, exchanges: [], proposals: [] })
    return err(503, 'off', 'the board is off')
  }
  const token = board.settings.token
  if (token !== undefined && !safeEq(url.searchParams.get('t') ?? '', token)) return err(401, 'bad_token', 'add the board token to the address')
  const page = cookieOf(req.headers.cookie)

  if (path === '' || path === '/') {
    if (method !== 'GET' && method !== 'HEAD') return err(405, 'method', 'GET only')
    // Keep this browser's page token if it has one, so a reload keeps hold of its own board.
    const secure = /^https$/i.test(req.headers['x-forwarded-proto'] ?? '') ? '; Secure' : ''
    const extra: Record<string, string> = page === undefined ? { 'set-cookie': `${COOKIE}=${hex(16)}; HttpOnly; SameSite=Strict; Path=${BASE}${secure}` } : {}
    return { status: 200, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8', ...extra }, body: SIGHTGLASS_HTML }
  }
  if (path === '/state.json') {
    if (method !== 'GET' && method !== 'HEAD') return err(405, 'method', 'GET only')
    const since = url.searchParams.get('since')
    const n = since === null ? undefined : Number(since)
    return json(200, board.state(n !== undefined && Number.isInteger(n) ? n : undefined, page, address))
  }

  // Every change is a POST of JSON from this origin, by the page that holds the cookie.
  if (method !== 'POST') return err(405, 'method', 'POST only')
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return err(400, 'bad_request', 'JSON only')
  const origin = req.headers.origin
  if (origin !== undefined && origin !== 'null') {
    let host = ''
    try { host = new URL(origin).host } catch { /* treated as foreign */ }
    const ok = [req.headers.host, req.headers['x-forwarded-host'], ...allowedHosts].filter(Boolean).includes(host)
    if (!ok) return err(403, 'cross_origin', 'open the board from its own address')
  } else if (origin === 'null') {
    return err(403, 'cross_origin', 'open the board from its own address')
  }
  if (page === undefined) return err(403, 'no_page_token', 'reload the page')
  if (req.body.length > MAX_BODY) return err(413, 'too_large', 'the request is too large')
  let body: Record<string, unknown> = {}
  if (req.body.trim() !== '') {
    try {
      const parsed = JSON.parse(req.body) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return err(400, 'bad_request', 'the body must be a JSON object')
      body = parsed as Record<string, unknown>
    } catch {
      return err(400, 'bad_request', 'the body is not JSON')
    }
  }

  if (path === '/session') {
    const r = board.open(page, deviceOf(req.headers['user-agent']))
    if (r.ok) return json(r.created ? 201 : 200, { session: r.session })
    if (r.error === 'off') return err(503, 'off', 'the board is off')
    return err(409, 'open_elsewhere', 'a board is already open on another device', { session: r.session })
  }
  const m = /^\/session\/(sg_[\w-]{1,40})\/(heartbeat|now|close|proposals\/(p_[0-9a-f]{4})\/decide)$/.exec(path)
  if (m === null) return err(404, 'not_found', 'no such address')
  const [, id, action, pid] = m
  if (action === 'heartbeat') {
    const r = board.heartbeat(id!, page, body.interacted === true)
    if (r.ok) return json(200, r)
    return r.error === 'closed' ? err(409, 'closed', 'the board is closed', { reason: r.reason }) : err(404, 'not_this_session', 'this page does not hold that board')
  }
  if (action === 'now') {
    return board.nowView(id!, page).then(
      r => (r.ok ? json(200, r) : r.error === 'closed' ? err(409, 'closed', 'the board is closed') : err(404, 'not_this_session', 'this page does not hold that board')),
      () => err(500, 'failed', 'the board could not read the live state'),
    )
  }
  if (action === 'close') {
    if (body.reason !== undefined && body.reason !== 'user') return err(400, 'bad_request', 'only the user closes from the page')
    const r = board.close(id!, 'user', page)
    if (r.ok) return json(200, r)
    return r.error === 'closed' ? err(409, 'closed', 'the board is already closed', { reason: r.reason, ...(r.serverPath ? { serverPath: r.serverPath } : {}) }) : err(404, 'not_this_session', 'this page does not hold that board')
  }
  const r = board.decide(id!, pid!, page, body.decision, body.reason)
  if (r.ok) return json(200, r)
  if (r.error === 'not_this_session') return err(404, 'not_this_session', 'this page does not hold that board')
  if (r.error === 'closed') return err(409, 'closed', 'the board is closed')
  if (r.error === 'already_decided') return err(409, 'already_decided', 'that proposal is already decided')
  return err(400, 'bad_request', r.detail ?? 'bad request')
}

/** The node:http side: read a bounded body, answer with handle(). */
export function nodeHandler(board: () => Board | undefined, address: () => string | undefined, allowedHosts: string[]) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    const send = (r: HttpResponse) => {
      if (res.headersSent) return
      res.writeHead(r.status, r.headers)
      res.end(req.method === 'HEAD' ? undefined : r.body)
    }
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) { tooLarge = true; return }
      chunks.push(c)
    })
    req.on('error', () => send(err(400, 'bad_request', 'the request failed')))
    req.on('end', () => {
      if (tooLarge) { send(err(413, 'too_large', 'the request is too large')); return }
      const headers: Record<string, string | undefined> = {}
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : v
      try {
        Promise.resolve(handle(board(), { method: req.method ?? 'GET', url: req.url ?? '/', headers, body: Buffer.concat(chunks).toString('utf8') }, address(), allowedHosts))
          .then(send, () => send(err(500, 'failed', 'the board could not answer')))
      } catch {
        send(err(500, 'failed', 'the board could not answer'))
      }
    })
  }
}

interface WebServerLike {
  register(route: { kind: 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }): () => void
  getOrigin?(): string
}

/** Serve the page on the admin web server (tailnet only), like the Errors panel. */
export function registerSightglassPage(ctx: Context, board: Board | undefined, env: { adminHost?: string; webUrl?: string }): { address(): string | undefined; served(): boolean } {
  let web: WebServerLike | undefined
  let served = false
  const address = () => (served && web !== undefined ? liveAddress(`${BASE}/`, env, () => web?.getOrigin?.() ?? '') : undefined)
  const allowed = [env.adminHost ?? '', (() => { try { return env.webUrl ? new URL(env.webUrl).host : '' } catch { return '' } })()].filter(Boolean)
  ctx.inject(['webServer'], (webCtx) => {
    web = (webCtx as unknown as { webServer: WebServerLike }).webServer
    try {
      webCtx.effect(() => {
        const off = web!.register({ kind: 'prefix', path: BASE, handler: nodeHandler(() => board, address, allowed) })
        return () => { off(); surfaces.unroute(BASE, 'prefix') }
      })
      served = true
      surfaces.route({ path: BASE, kind: 'prefix', owner: 'jarvis-dsh-relay', what: 'the Sightglass board (page, state, ask, close), opened by the user in a browser', served: true })
      ctx.logger.info(`jarvis-relay: sightglass at ${BASE}/`)
    } catch (error) {
      surfaces.route({ path: BASE, kind: 'prefix', owner: 'jarvis-dsh-relay', what: 'the Sightglass board, opened by the user in a browser', served: false, why: 'the web server refused it (path already taken)' })
      ctx.logger.warn(`jarvis-relay: sightglass not served (${error instanceof Error ? error.message : String(error)})`)
    }
    webCtx.effect(() => () => { served = false; web = undefined })
  })
  if (board !== undefined) board.addressFn = address
  return { address, served: () => served }
}

/** Whether the last few hundred bytes of a file contain a marker. */
function tailHas(file: string, marker: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const size = statSync(file).size
    const n = Math.min(512, size)
    const buf = Buffer.alloc(n)
    readSync(fd, buf, 0, n, size - n)
    return buf.toString('utf8').includes(marker)
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Whether a non-empty file's last byte is a newline. */
function tailEndsWithNewline(file: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const size = statSync(file).size
    if (size === 0) return true
    const buf = Buffer.alloc(1)
    readSync(fd, buf, 0, 1, size - 1)
    return buf[0] === 0x0a
  } catch {
    return true
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
