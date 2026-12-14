/**
 * Sightglass's later kinds (docs/sightglass.md): now, resources, code, changes, secrets, sessions
 * and trace. The same discipline as sightglass-questions.ts: strict parameters, one fixed
 * renderer each, plain text, "Not known" where the platform cannot see, and no model anywhere.
 *
 * Read-only by construction: this module reads files only (the board's own session logs and the
 * deployment file), and everything else comes through the deps it is handed. It imports nothing
 * that writes, spawns a process, fetches or calls a model (a test checks the imports).
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { runChecks, type CheckOutcome, type HealthCheck } from './health.ts'
import type { CgroupUse } from './cgroup.ts'
import type { ChangeRow } from './changes.ts'
import type { ClientRow, Refusal, WindowEvent } from './surfaces.ts'

export const MORE_KINDS = ['now', 'resources', 'code', 'changes', 'secrets', 'sessions', 'trace'] as const
export type MoreKind = typeof MORE_KINDS[number]
export const CODE_OPS = ['files', 'grep', 'read'] as const

// ── what the kinds read (all optional: a missing source is an honest "not known") ─────────────

export interface NowLive {
  /** Alfred's jobs that are open, or that started or ended in the last hour. */
  jobs: Array<{ id: string; state: string; step?: string; action?: string; createdAt: number; updatedAt: number; ended: boolean }>
  /** Dan's helpers running or queued, or that ended in the last hour. */
  helpers: Array<{ id: string; role: string; state: string; elapsedS: number; endedAt?: number }>
  /** Approval cards on screen now: the live one and those kept for later. */
  cards: Array<{ tool: string; reason: string; device: string; kept: boolean }>
  /** Alfred's plans waiting for the user's OK. */
  plans: Array<{ id: string; version: number }>
  /** Alfred's pull requests that wait for the user's yes to merge (ended jobs of the last 7 days). */
  merges: Array<{ id: string; pr: number; github?: PrState }>
  /** Questions Alfred parked for the user. */
  questions: Array<{ id: string; text: string }>
  /** Dan's first word in the last hour against its budget. */
  firstWord?: { p95: number | null; replies: number; budgetMs: number }
}

export interface ServiceUse { service: string; use?: CgroupUse; why?: string }
export interface CiRun { name: string; status: string; conclusion: string | null; started?: string; updated?: string; number?: number; sha?: string }
export interface AlfredRun { job: string; cmd: string; pass: boolean; by: string; at: string; ms?: number }
export interface ResourceFacts {
  cores: number
  memTotal: number
  /** The deployment file shipped in the image (its path), or undefined when there is none. */
  composeFile?: string
  commit?: string
  use: ServiceUse[]
  ci?: { runs: CiRun[] } | { error: string }
  alfredRuns?: AlfredRun[]
}

export interface CodeAsk { op: string; path?: string; text?: string; from?: number; to?: number }
export type CodeReply =
  | { ok: true; commit: string; branch: string; stale?: boolean; files?: string[]; total?: number; hits?: Array<{ path: string; line: number; text: string }>; lines?: string[]; from?: number; path?: string }
  | { ok: false; error: string; status?: number }

export interface SecretRow {
  name: string
  provider: string
  /** Where it is held: "the relay" or "Alfred's gate". */
  where: string
  set: boolean
  /** never, a date (ms), not known, or expired. */
  expires: { kind: 'never' } | { kind: 'date'; at: number; note?: string } | { kind: 'unknown'; why: string }
}

export interface PastSession {
  id: string
  openedAt: number
  device: string
  closedAt?: number
  reason?: string
  asks: Array<{ at: number; kind: string; question: string; why?: string; status?: string; text?: string }>
  proposals: Array<{ id: string; title: string; risk: string; status: string; note?: string }>
}

export interface TraceSources {
  health?(): HealthCheck[]
  windows?(): WindowEvent[]
  clients?(): ClientRow[]
  refusals?(): Refusal[]
  /** Window kinds the harness sends. */
  windowKinds?: readonly string[]
  book?(): { find(q: { hours?: number; limit?: number; text?: string }): Array<{ at: number; severity: string; kind: string; message: string; source: string }> } | undefined
}

/** Where a pull request stands on GitHub, as the gate read it; or why it could not be read. */
export type PrState = { state: string; merged: boolean; mergedAt?: string } | { error: string }

export interface MoreDeps {
  now(): number
  /** GitHub's word on Alfred's pull requests (through the gate), so a PR merged on GitHub is not listed as waiting. */
  prs?(numbers: number[]): Promise<Map<number, PrState>>
  live?(): NowLive
  health?(): HealthCheck[]
  book?(): { find(q: { hours?: number; days?: number; limit?: number; severity?: 'fatal'; text?: string }): Array<{ at: number; severity: string; kind: string; message: string; source: string }> } | undefined
  /** Pending proposals on the open board (the board fills this in). */
  proposals?(): Array<{ id: string; title: string; risk: string }>
  resources?(): Promise<ResourceFacts>
  code?(q: CodeAsk): Promise<CodeReply>
  changes?(hours: number): { rows: ChangeRow[]; since?: number }
  /** The keys, and Alfred's gate: ok, off, or why it did not answer. */
  secrets?(): Promise<{ rows: SecretRow[]; gate: string }>
  sessions?(): PastSession[]
  trace?: TraceSources
}

// ── parameters ────────────────────────────────────────────────────────────────────────────────

export type Checked = { ok: true; params: Record<string, unknown> } | { ok: false; refusal: string }
const intIn = (v: unknown, lo: number, hi: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : undefined
const given = (v: unknown) => v !== undefined && v !== null && v !== ''
export const ALLOWED: Record<MoreKind, string[]> = {
  now: [], resources: [], secrets: [],
  code: ['op', 'path', 'text', 'from', 'to'],
  changes: ['hours'],
  sessions: ['limit', 'session', 'text'],
  trace: ['item'],
}
/** Edit distance, for "nearest allowed" hints (short strings only). */
function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]!
    prev[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const up = prev[j]!
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = up
    }
  }
  return prev[b.length]!
}

/**
 * The allowed values nearest to what was given, at most `n`, for a refusal that helps Dan correct
 * himself. The input itself is never echoed (a refusal may be shown on the page and kept in the
 * audit, and the input could be anything): only allowlisted names come back. Empty when none is near.
 */
export function nearest(given: unknown, allowed: readonly string[], n = 3): string[] {
  if (typeof given !== 'string') return []
  const g = given.trim().toLowerCase().slice(0, 80)
  if (g === '') return []
  const scored = allowed.map(a => {
    const x = a.toLowerCase()
    const d = x.includes(g) || g.includes(x) ? 0 : distance(g, x)
    return { a, d }
  }).filter(({ a, d }) => d <= Math.max(2, Math.floor(a.length / 3)))
  return scored.sort((x, y) => x.d - y.d || x.a.localeCompare(y.a)).slice(0, n).map(x => x.a)
}

/** " Nearest: a, b." or '' (for the end of a refusal). */
export const nearText = (near: string[]) => (near.length === 0 ? '' : ` Nearest: ${near.join(', ')}.`)

/**
 * "." is the repository's top (no path) and "./x" is x. A code path that differs from a plain relative one only by leading slashes ("/server/relay/src")
 * is read as that relative path, unless it starts at a system folder (/etc, /data, /home...); it still has to pass
 * CODE_PATH (no "..", plain characters), so nothing outside the repository becomes reachable.
 * Anything else is left as given (and refused when it is not plain).
 */
export function normalPath(path: unknown): unknown {
  if (typeof path !== 'string') return path
  // "." is the repository's top (13 Dec: refused twice in a row, then "src" worked): the same as no path.
  // "./x" is x. Only a leading "./"; any other "." segment is still refused.
  if (/^\.\/*$/.test(path)) return undefined
  if (path.startsWith('./')) { const rel = path.replace(/^(\.\/+)+/, ''); return CODE_PATH.test(rel) ? rel : path }
  if (!path.startsWith('/')) return path
  const rel = path.replace(/^\/+/, '')
  // "/etc/passwd" or "/data/dsh/..." is a path on the machine, not in the repository: not guessed at.
  if (SYSTEM_ROOTS.has(rel.split('/')[0]!.toLowerCase())) return path
  return CODE_PATH.test(rel) ? rel : path
}
const SYSTEM_ROOTS = new Set(['bin', 'boot', 'data', 'dev', 'etc', 'home', 'lib', 'lib64', 'media', 'mnt', 'opt', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var', 'workspace', 'users', 'volumes'])

/** A path inside the repository: relative, no "..", plain characters (the gate checks again). */
export const CODE_PATH = /^(?!\/)(?!-)(?!.*(^|\/)\.{1,2}(\/|$))(?!.*\/\/)[A-Za-z0-9._\-/@+ ]{1,200}$/
const SESSION_ID = /^sg_\d{8}-\d{4}_[0-9a-f]{6}$/
const ITEM = /^[A-Za-z0-9._:-]{1,80}$/
export const READ_LINES = 50

export function checkMore(kind: MoreKind, p: Record<string, unknown>): Checked {
  const refuse = (refusal: string): Checked => ({ ok: false, refusal: `Refused: ${refusal}` })
  switch (kind) {
    case 'now': case 'resources': case 'secrets': return { ok: true, params: {} }
    case 'code': {
      // Anything but a read is refused in one line, whatever else was asked.
      if (!(CODE_OPS as readonly string[]).includes(String(p.op ?? ''))) return refuse('the board only reads code (op files, grep or read); it never writes or runs anything.')
      const op = String(p.op)
      const path = given(p.path) ? normalPath(p.path) : undefined
      if (path !== undefined && (typeof path !== 'string' || !CODE_PATH.test(path))) {
        return refuse('"code" path must be a plain relative path inside the repository, like server/relay/src (no "..", no drive or home folder).')
      }
      if (op === 'files') {
        if (given(p.text) || given(p.from) || given(p.to)) return refuse('"code" files takes only path (a folder to list, optional).')
        return { ok: true, params: { op, ...(path ? { path } : {}) } }
      }
      if (op === 'grep') {
        const text = typeof p.text === 'string' ? p.text : ''
        if ([...text].length < 2 || [...text].length > 100 || /[\u0000-\u001f\u007f]/.test(text)) return refuse('"code" grep needs text: 2 to 100 characters on one line (matched as written, any case).')
        if (given(p.from) || given(p.to)) return refuse('"code" grep takes only text and path.')
        return { ok: true, params: { op, text, ...(path ? { path } : {}) } }
      }
      if (path === undefined) return refuse('"code" read needs path: a file in the repository.')
      if (given(p.text)) return refuse('"code" read takes only path, from and to.')
      const from = given(p.from) ? intIn(p.from, 1, 1_000_000) : 1
      if (from === undefined) return refuse('"code" from must be a whole line number, 1 or more.')
      const to = given(p.to) ? intIn(p.to, from, 1_000_000) : from + READ_LINES - 1
      if (to === undefined) return refuse('"code" to must be a whole line number, not before from.')
      return { ok: true, params: { op, path, from, to: Math.min(to, from + READ_LINES - 1) } }
    }
    case 'changes': {
      const hours = given(p.hours) ? intIn(p.hours, 1, 168) : 24
      if (hours === undefined) return refuse('"changes" hours must be a whole number from 1 to 168.')
      return { ok: true, params: { hours } }
    }
    case 'sessions': {
      if (given(p.session)) {
        if (given(p.text) || given(p.limit)) return refuse('"sessions" takes session alone, or limit and text.')
        if (typeof p.session !== 'string' || !SESSION_ID.test(p.session)) return refuse('"sessions" session must be a board session id, like sg_20261210-0834_ab12cd.')
        return { ok: true, params: { session: p.session } }
      }
      const limit = given(p.limit) ? intIn(p.limit, 1, 10) : 5
      if (limit === undefined) return refuse('"sessions" limit must be a whole number from 1 to 10.')
      if (given(p.text)) {
        if (typeof p.text !== 'string' || [...p.text].length < 2 || [...p.text].length > 60 || /[\u0000-\u001f\u007f]/.test(p.text)) return refuse('"sessions" text must be 2 to 60 characters on one line.')
        return { ok: true, params: { limit, text: p.text } }
      }
      return { ok: true, params: { limit } }
    }
    case 'trace': {
      if (typeof p.item !== 'string' || !ITEM.test(p.item)) return refuse('"trace" needs item: a health check id (room.player), a window kind (morning, work), or an error kind (alfred.job.failed); 1 to 80 letters, digits, dots, colons, dashes.')
      return { ok: true, params: { item: p.item } }
    }
  }
}

export function moreQuestion(kind: MoreKind, params: Record<string, unknown>): string {
  switch (kind) {
    case 'now': return "Now: what is happening, what waits for the user, what is broken"
    case 'resources': return 'Resources: cores, each service\'s limits and use, the last build and test times'
    case 'code': return params.op === 'files' ? `Code: the files${params.path ? ` under ${String(params.path)}` : ''}`
      : params.op === 'grep' ? `Code: where "${String(params.text)}" appears${params.path ? ` under ${String(params.path)}` : ''}`
        : `Code: ${String(params.path)} lines ${String(params.from)} to ${String(params.to)}`
    case 'changes': return `Changes: what altered in the last ${String(params.hours)} h`
    case 'secrets': return 'Secrets: which keys are set and when they expire (never their values)'
    case 'sessions': return params.session ? `Sessions: board session ${String(params.session)}` : params.text ? `Sessions: the last ${String(params.limit)} that mention "${String(params.text)}"` : `Sessions: the last ${String(params.limit)} board sessions`
    case 'trace': return `Trace: why "${String(params.item)}" is as it is`
  }
}

// ── rendering helpers ─────────────────────────────────────────────────────────────────────────

const MAX_RENDER_LINES = 60
const fit = (lines: string[]) => (lines.length > MAX_RENDER_LINES ? [...lines.slice(0, MAX_RENDER_LINES - 1), `… ${lines.length - MAX_RENDER_LINES + 1} more lines not shown`] : lines).join('\n')
const clip = (s: string, n: number) => { const flat = s.replace(/\s+/g, ' ').trim(); return flat.length > n ? `${flat.slice(0, n - 1).trimEnd()}…` : flat }
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
/** "10 Dec 08:34 UTC": an all-digit date would read as a phone number to the redactor. */
export const dayTime = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })} ${d.toISOString().slice(11, 16)} UTC` }
const day = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })} ${d.getUTCFullYear()}` }
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ${s % 60} s`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}
const ago = (now: number, at: number) => `${span(now - at)} ago`
const gb = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ── now ───────────────────────────────────────────────────────────────────────────────────────

export interface NowFacts {
  now: number
  live?: NowLive
  proposals: Array<{ id: string; title: string; risk: string }>
  health?: CheckOutcome[]
  fatal?: { at: number; kind: string; message: string; source: string } | null
  slowChecks: CheckOutcome[]
}

/** One section of the "now" view: its count ("not known" when the source is off), its lines, and notes. */
export interface NowSection { key: 'happening' | 'waiting' | 'broken'; title: string; count: number | null; countText: string; items: string[]; notes: string[] }
export interface NowView { at: number; sections: NowSection[]; footer: string }

/** The three sections, as data: the page draws them, and renderNow writes them as plain text. */
export function nowSections(f: NowFacts): NowView {
  const live = f.live
  // 1. what is happening
  const happening: string[] = []
  const happeningNotes: string[] = []
  if (live === undefined) happeningNotes.push('not known: the live state is not available')
  else {
    for (const j of live.jobs) {
      const step = j.step ? ` · step: ${clip(j.step, 90)}` : ''
      const act = j.action ? ` · last: ${clip(j.action, 70)} (${ago(f.now, j.updatedAt)})` : ''
      happening.push(j.ended
        ? `Alfred ${j.id}: ${j.state} at ${dayTime(j.updatedAt)} (started ${dayTime(j.createdAt)})`
        : `Alfred ${j.id}: ${j.state}${step}${act} · started ${dayTime(j.createdAt)}`)
    }
    for (const h of live.helpers) {
      happening.push(h.endedAt !== undefined
        ? `helper ${h.id} (${h.role}): ${h.state} at ${dayTime(h.endedAt)}`
        : `helper ${h.id} (${h.role}): ${h.state}, ${span(h.elapsedS * 1000)}`)
    }
  }
  // 2. what is waiting for the user
  const waiting: string[] = []
  const waitNotes: string[] = []
  if (live !== undefined) {
    for (const c of live.cards) waiting.push(`card on ${c.device}${c.kept ? ' (kept for later)' : ''}: ${clip(c.reason, 120)} [${c.tool}]`)
    for (const p of live.plans) waiting.push(`Alfred's plan v${p.version} for ${p.id} waits for your OK on the orb`)
    const gone = live.merges.filter(m => m.github !== undefined && !('error' in m.github) && (m.github.merged || m.github.state === 'closed'))
    for (const m of live.merges) {
      if (gone.includes(m)) continue
      const unchecked = m.github === undefined ? ' (not checked on GitHub)' : 'error' in m.github ? ` (not checked on GitHub: ${clip(m.github.error, 80)})` : ''
      waiting.push(`Alfred's pull request #${m.pr} (${m.id}) waits for your yes to merge${unchecked}`)
    }
    if (gone.length) waitNotes.push(`not waiting: ${gone.map(m => `#${m.pr} (${m.id}) ${m.github && !('error' in m.github) && m.github.merged ? 'was merged' : 'was closed'} on GitHub directly`).join(', ')}; Alfred's own record still says it waits`)
    for (const q of live.questions) waiting.push(`Alfred asks (${q.id}): ${clip(q.text, 140)}`)
  }
  for (const p of f.proposals) waiting.push(`board proposal ${p.id} (risk ${p.risk}): ${clip(p.title, 100)}`)
  // 3. what is broken
  const broken: string[] = []
  const bad = f.health?.filter(o => o.status === 'fail' || o.status === 'warn') ?? []
  for (const o of bad) broken.push(`${pad(o.status, 4)}  ${o.id}: ${clip(o.detail, 130)}`)
  if (f.fatal) broken.push(`newest fatal error: ${dayTime(f.fatal.at)} ${f.fatal.kind}: ${clip(f.fatal.message, 120)} [${f.fatal.source}]`)
  for (const o of f.slowChecks) broken.push(`slow  ${o.id}: answered in ${span(o.ms)}, at its time limit`)
  const fw = live?.firstWord
  if (fw !== undefined && fw.p95 !== null && fw.p95 > fw.budgetMs) broken.push(`slow  Dan's first word: p95 ${(fw.p95 / 1000).toFixed(1)} s over ${plural(fw.replies, 'reply', 'replies')} this hour, over the ${(fw.budgetMs / 1000).toFixed(0)} s budget`)
  const notes: string[] = []
  if (f.fatal === undefined) notes.push('the error book is off, so fatal errors are not known')
  else if (f.fatal === null) notes.push('no fatal error in 7 days')
  if (fw === undefined) notes.push("Dan's reply speed is not known")
  else if (fw.p95 === null) notes.push('no reply this hour to time')
  const brokenCount = f.health === undefined ? null : broken.length
  return {
    at: f.now,
    sections: [
      { key: 'happening', title: 'WHAT IS HAPPENING', count: live === undefined ? null : happening.length, countText: live === undefined ? 'not known' : String(happening.length), items: happening, notes: happeningNotes },
      { key: 'waiting', title: 'WHAT IS WAITING FOR YOU', count: live === undefined ? null : waiting.length, countText: live === undefined ? `not known (board proposals: ${f.proposals.length})` : String(waiting.length), items: live === undefined ? [] : waiting, notes: waitNotes },
      { key: 'broken', title: 'WHAT IS BROKEN', count: brokenCount, countText: f.health === undefined ? `not known (the health checks are not available)${broken.length ? `; ${broken.length} other` : ''}` : String(broken.length), items: broken, notes: [] },
    ],
    footer: `(health: ${f.health === undefined ? 'not run' : `${f.health.length} checks run`}; budgets: Dan's first word 2 s, each check its own time limit${notes.length ? `; ${notes.join('; ')}` : ''})`,
  }
}

export function renderNow(f: NowFacts): string {
  const v = nowSections(f)
  const lines: string[] = []
  for (const sec of v.sections) {
    lines.push(`${sec.title}: ${sec.countText}`)
    if (sec.key === 'happening' && sec.count === null) lines.push(...sec.notes.map(n => `  ${n}`))
    else {
      // "nothing" when the source answered and the list is empty; nothing more when it is not known.
      lines.push(...(sec.items.length ? sec.items.map(i => `  ${i}`) : sec.count === null && sec.key === 'broken' ? [] : ['  nothing']))
      lines.push(...sec.notes.map(n => `  (${n})`))
    }
  }
  lines.push(v.footer)
  return fit(lines)
}

/** Gathers the facts for "now" (the ask and the page's Now screen share it). Reads only. */
export async function gatherNow(deps: MoreDeps): Promise<NowFacts> {
  const now = deps.now()
  const live = deps.live?.()
  if (live !== undefined && live.merges.length > 0 && deps.prs !== undefined) {
    const states = await deps.prs(live.merges.map(m => m.pr)).catch((): Map<number, PrState> => new Map())
    live.merges = live.merges.map(m => (states.has(m.pr) ? { ...m, github: states.get(m.pr)! } : m))
  }
  const health = deps.health === undefined ? undefined : await runChecks(deps.health(), { scope: 'all', now: deps.now })
  const book = deps.book?.()
  const fatal = book === undefined ? undefined : (book.find({ days: 7, severity: 'fatal', limit: 1 })[0] ?? null)
  // A check that ran to its own time limit is slow by its own budget (it also shows as failed).
  const slowChecks = (health ?? []).filter(o => o.status !== 'ok' && /timed out|time limit|did not answer in/i.test(o.detail))
  return { now, ...(live ? { live } : {}), proposals: deps.proposals?.() ?? [], ...(health ? { health } : {}), ...(fatal === undefined ? {} : { fatal }), slowChecks }
}

// ── resources ─────────────────────────────────────────────────────────────────────────────────

/** The services the board reports, with the deployment file's name for each. */
export const SERVICES: Array<{ name: string; compose: string; label: string }> = [
  { name: 'relay', compose: 'jarvis', label: 'relay (Dan: DSH, relay, gate)' },
  { name: 'voice', compose: 'voice', label: 'voice' },
  { name: 'browser', compose: 'browser', label: 'browser' },
  { name: 'search', compose: 'search', label: 'search' },
  { name: 'memory', compose: 'memory', label: 'memory' },
  { name: 'alfred', compose: 'alfred', label: 'alfred' },
  { name: 'alfred-gate', compose: 'alfred-gate', label: 'alfred-gate' },
  { name: 'morning', compose: 'morning', label: 'morning' },
]

export interface Declared { cpus?: number; shares?: number; mem?: string }

/**
 * The limits each service declares in the deployment file (cpus, cpu_shares, mem_limit), read
 * line by line: services are the two-space keys under "services:", their settings four spaces in.
 */
export function declaredLimits(yaml: string): Record<string, Declared> {
  const out: Record<string, Declared> = {}
  let inServices = false
  let current: string | undefined
  for (const raw of yaml.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '')
    if (/^\S/.test(line)) { inServices = /^services:\s*$/.test(line); current = undefined; continue }
    if (!inServices) continue
    const svc = /^ {2}([A-Za-z0-9._-]+):/.exec(line)
    if (svc) { current = svc[1]!; out[current] ??= {}; continue }
    if (current === undefined) continue
    const kv = /^ {4}(cpus|cpu_shares|mem_limit):\s*["']?([^"'\s]+)["']?\s*$/.exec(line)
    if (!kv) continue
    const d = out[current]!
    if (kv[1] === 'cpus' && Number.isFinite(Number(kv[2]))) d.cpus = Number(kv[2])
    if (kv[1] === 'cpu_shares' && Number.isFinite(Number(kv[2]))) d.shares = Number(kv[2])
    if (kv[1] === 'mem_limit') d.mem = kv[2]!.slice(0, 12)
  }
  return out
}

export function renderResources(f: ResourceFacts & { declared?: Record<string, Declared>; now: number }): string {
  const lines = [`Box: ${plural(f.cores, 'CPU core')}, ${gb(f.memTotal)} memory (as the relay's container sees the host).`]
  lines.push(f.declared === undefined
    ? 'Declared limits: not known (no deployment file in this image).'
    : `Declared limits, from the deployment file in this image${f.commit ? ` (commit ${f.commit.slice(0, 7)})` : ''}; cpu_shares is the share under contention (default 1024):`)
  for (const s of SERVICES) {
    const d = f.declared?.[s.compose]
    const lim = d === undefined ? (f.declared === undefined ? '' : 'not in the file') : [
      d.cpus !== undefined ? `${d.cpus} of ${f.cores} CPUs` : 'no CPU cap',
      ...(d.shares !== undefined ? [`share ${d.shares}`] : []),
      d.mem !== undefined ? `memory ${d.mem}` : 'no memory cap',
    ].join(', ')
    const u = f.use.find(x => x.service === s.name)
    const now = u?.use === undefined
      ? `use not known${u?.why ? ` (${u.why})` : ' (it does not report its use; the relay has no Docker access, by design)'}`
      : `using ${u.use.cpuUsed === undefined ? '? ' : `${u.use.cpuUsed}`} CPU${u.use.memUsed === undefined ? '' : `, ${gb(u.use.memUsed)}`} (its cgroup: ${u.use.cpuLimit === null ? 'no CPU cap' : `${u.use.cpuLimit} CPUs`}${u.use.cpuWeight !== undefined ? `, weight ${u.use.cpuWeight}` : ''}${u.use.memLimit === null ? '' : `, memory ${gb(u.use.memLimit)}`})`
    lines.push(`  ${pad(s.label, 30)} ${lim ? `${lim} · ` : ''}${now}`)
  }
  lines.push('')
  if (f.ci === undefined) lines.push('Last build and test runs on GitHub: not known (Alfred\'s gate is off).')
  else if ('error' in f.ci) lines.push(`Last build and test runs on GitHub: not known (${clip(f.ci.error, 120)}).`)
  else {
    // The newest finished run of each workflow: its time from start to last update.
    const seen = new Set<string>()
    const rows: string[] = []
    for (const r of f.ci.runs) {
      if (seen.has(r.name) || r.status !== 'completed') continue
      seen.add(r.name)
      const a = r.started ? Date.parse(r.started) : NaN
      const b = r.updated ? Date.parse(r.updated) : NaN
      const took = Number.isFinite(a) && Number.isFinite(b) ? span(b - a) : 'time not known'
      rows.push(`  ${pad(clip(r.name, 34), 34)} ${pad(took, 14)} ${r.conclusion ?? '?'}${r.number ? `, run ${r.number}` : ''}${r.sha ? `, ${r.sha}` : ''}${Number.isFinite(b) ? `, ended ${dayTime(b)}` : ''}`)
    }
    lines.push(rows.length === 0 ? 'Last finished run of each GitHub workflow on main: none in the latest 40 runs.' : 'Last finished run of each GitHub workflow on main:')
    lines.push(...rows)
  }
  const runs = f.alfredRuns ?? []
  if (runs.length === 0) lines.push("Alfred's test runs: none on record.")
  else {
    lines.push("Alfred's latest test runs (in his box):")
    for (const r of runs.slice(0, 4)) lines.push(`  ${r.job} ${pad(clip(r.cmd, 50), 50)} ${r.ms === undefined ? 'time not recorded' : span(r.ms)}, ${r.pass ? 'passed' : 'failed'} (${r.by})${r.at ? `, ${dayTime(Date.parse(r.at))}` : ''}`)
  }
  return fit(lines)
}

// ── code ──────────────────────────────────────────────────────────────────────────────────────

export function renderCode(q: Record<string, unknown>, r: Extract<CodeReply, { ok: true }>): string {
  const where = `${r.branch} @ ${r.commit}${r.stale ? ' (the gate could not refresh it just now: possibly behind GitHub)' : ''}`
  const lines: string[] = []
  if (q.op === 'files') {
    const files = r.files ?? []
    lines.push(`${plural(r.total ?? files.length, 'file')}${q.path ? ` under ${String(q.path)}` : ''} on ${where}${(r.total ?? 0) > files.length ? `; the first ${files.length} shown` : ''}:`)
    for (const f of files) lines.push(`  ${f}`)
  } else if (q.op === 'grep') {
    const hits = r.hits ?? []
    lines.push(`${plural(r.total ?? hits.length, 'line')} contain "${String(q.text)}"${q.path ? ` under ${String(q.path)}` : ''} on ${where}${(r.total ?? 0) > hits.length ? `; the first ${hits.length} shown` : ''}:`)
    for (const h of hits) lines.push(`  ${h.path}:${h.line} │ ${clip(h.text, 160)}`)
  } else {
    const shown = r.lines ?? []
    const from = r.from ?? 1
    lines.push(shown.length === 0
      ? `${String(q.path)} has ${plural(r.total ?? 0, 'line')} on ${where}; nothing at line ${from}.`
      : `${String(q.path)} lines ${from} to ${from + shown.length - 1} of ${r.total ?? '?'}, on ${where}:`)
    shown.forEach((l, i) => lines.push(`  ${pad(String(from + i), 5)}│ ${l.length > 200 ? `${l.slice(0, 199)}…` : l}`))
  }
  return fit(lines)
}

// ── changes ───────────────────────────────────────────────────────────────────────────────────

export function renderChanges(f: { hours: number; rows: ChangeRow[]; since?: number; now: number }): string {
  const head = f.since === undefined ? 'the journal has not taken a look yet' : `the journal has looked every 5 min since ${dayTime(f.since)}`
  if (f.rows.length === 0) return `No changes in the last ${f.hours} h (${head}).`
  const rows = f.rows.slice(-50)
  const lines = [`${plural(f.rows.length, 'change')} in the last ${f.hours} h, oldest first${f.rows.length > rows.length ? `; the newest ${rows.length} shown` : ''} (${head}):`]
  for (const r of rows) {
    const when = r.since !== undefined ? `found at the ${dayTime(r.t)} start; changed after ${dayTime(r.since)}` : dayTime(r.t)
    lines.push(`  ${pad(r.what, 7)} ${clip(r.name, 44)}: ${clip(r.change, 90)} · ${when}`)
  }
  if (f.since !== undefined && f.since > f.now - f.hours * 3_600_000) lines.push(`(nothing before ${dayTime(f.since)} is known: the journal began then)`)
  return fit(lines)
}

// ── secrets ───────────────────────────────────────────────────────────────────────────────────

export function renderSecrets(f: { rows: SecretRow[]; gate: 'ok' | 'off' | string; now: number }): string {
  const lines = ['Keys and tokens: whether each is set and when it expires; values are never read out.']
  const w = Math.min(28, Math.max(10, ...f.rows.map(r => r.name.length)))
  for (const r of f.rows) {
    const e = r.expires
    const exp = !r.set ? '' : e.kind === 'never' ? ' · does not expire'
      : e.kind === 'date' ? (e.at <= f.now ? ` · EXPIRED on ${day(e.at)}` : ` · expires ${day(e.at)}${e.note ? ` (${e.note})` : ''}`)
        : ` · expiry not known (${e.why})`
    lines.push(`  ${pad(r.name, w)} ${r.set ? 'set' : 'not set'} · ${r.provider} · in ${r.where}${exp}`)
  }
  if (f.gate !== 'ok') lines.push(`Alfred's gate: ${f.gate === 'off' ? 'off, so its keys are not listed' : `not known (${clip(f.gate, 100)})`}.`)
  lines.push("Keys held only by other services (voice, morning, memory) are not visible to the relay.")
  return fit(lines)
}

// ── sessions ──────────────────────────────────────────────────────────────────────────────────

const firstLine = (t: string | undefined) => clip((t ?? '').split('\n')[0] ?? '', 110)

export function renderSessions(f: { sessions: PastSession[]; params: Record<string, unknown> }): string {
  if (f.params.session !== undefined) {
    const s = f.sessions[0]
    if (s === undefined) return `Not known: no board session ${String(f.params.session)} is on record (sessions are kept 30 days).`
    const lines = [`${s.id}: opened ${dayTime(s.openedAt)} on ${s.device}${s.closedAt ? `, closed ${dayTime(s.closedAt)} (${s.reason ?? 'closed'})` : ', still open'}; ${plural(s.asks.length, 'question')}, ${plural(s.proposals.length, 'proposal')}.`]
    for (const a of s.asks) {
      lines.push(`- ${dayTime(a.at).slice(-9)} ${a.question} → ${a.status ?? 'no answer'}${a.why ? ` (why: ${clip(a.why, 80)})` : ''}`)
      for (const l of (a.text ?? '').split('\n').slice(0, 8)) lines.push(`    ${l.length > 180 ? `${l.slice(0, 179)}…` : l}`)
      if ((a.text ?? '').split('\n').length > 8) lines.push('    …')
    }
    for (const p of s.proposals) lines.push(`- proposal ${p.id} (risk ${p.risk}): ${clip(p.title, 90)} → ${p.status}${p.note ? ` (reason: ${clip(p.note, 80)})` : ''}`)
    return fit(lines)
  }
  if (f.sessions.length === 0) return f.params.text ? `No board session on record mentions "${String(f.params.text)}" (sessions are kept 30 days).` : 'No board session is on record (sessions are kept 30 days).'
  const lines = [`The last ${plural(f.sessions.length, 'board session')}${f.params.text ? ` that mention "${String(f.params.text)}"` : ''}, newest first (ask with session for one in full):`]
  for (const s of f.sessions) {
    lines.push(`${s.id} · ${dayTime(s.openedAt)} on ${s.device} · ${s.closedAt ? `closed (${s.reason ?? '?'})` : 'open'} · ${plural(s.asks.length, 'question')}`)
    for (const a of s.asks.slice(0, 6)) lines.push(`  ${a.kind} → ${a.status ?? '?'}: ${firstLine(a.text)}`)
    if (s.asks.length > 6) lines.push(`  … ${s.asks.length - 6} more`)
    for (const p of s.proposals) lines.push(`  proposal ${p.id}: ${clip(p.title, 70)} → ${p.status}`)
  }
  return fit(lines)
}

/** Read the board's own session logs (newest first). Lines that do not parse are skipped. */
export function readSessions(dir: string, max = 200): PastSession[] {
  let names: string[]
  try { names = readdirSync(dir).filter(n => /^sg_[\w-]+\.jsonl$/.test(n)).sort().reverse().slice(0, max) } catch { return [] }
  const out: PastSession[] = []
  for (const name of names) {
    let text: string
    try { text = readFileSync(join(dir, name), 'utf8') } catch { continue }
    const s: PastSession = { id: name.replace(/\.jsonl$/, ''), openedAt: 0, device: 'unknown', asks: [], proposals: [] }
    for (const line of text.split('\n')) {
      let e: Record<string, unknown>
      try { e = JSON.parse(line) as Record<string, unknown> } catch { continue }
      const t = typeof e.t === 'number' ? e.t : 0
      const str = (k: string, n = 4000) => (typeof e[k] === 'string' ? (e[k] as string).slice(0, n) : undefined)
      switch (e.type) {
        case 'open': s.openedAt = t; s.device = str('device', 64) ?? 'unknown'; break
        case 'ask': s.asks.push({ at: t, kind: str('kind', 20) ?? '?', question: str('question', 300) ?? '', ...(str('why', 200) ? { why: str('why', 200)! } : {}) }); break
        case 'answer': { const a = [...s.asks].reverse().find(x => x.status === undefined); if (a) { a.status = str('status', 20); a.text = str('text') } break }
        case 'propose': s.proposals.push({ id: str('id', 20) ?? '?', title: str('title', 200) ?? '', risk: str('risk', 10) ?? '?', status: 'pending' }); break
        case 'decide': { const p = s.proposals.find(x => x.id === e.id); if (p) { p.status = str('status', 20) ?? p.status; const note = str('note', 300); if (note) p.note = note } break }
        case 'close': s.closedAt = t; s.reason = str('reason', 20); break
      }
    }
    if (s.openedAt > 0) out.push(s)
  }
  return out.sort((a, b) => b.openedAt - a.openedAt)
}

// ── trace ─────────────────────────────────────────────────────────────────────────────────────

export interface TraceFacts {
  item: string
  check?: CheckOutcome
  windowKind?: string
  /** Newest last. */
  events: WindowEvent[]
  /** Apps that reported themselves and do not list the window kind. */
  oldApps: Array<{ device: string; build: string }>
  related: Array<{ at: number; severity: string; kind: string; message: string; source: string }>
  verdict: { state: 'fine' | 'cause' | 'unknown'; text: string }
}

const ROOM_ITEM = /^room(\.|$)/
/** The window kind an item is about: room.* is the Morning Room (kind morning). */
export function windowKindOf(item: string, kinds: readonly string[]): string | undefined {
  const bare = item.startsWith('window:') ? item.slice(7) : item
  if (ROOM_ITEM.test(bare)) return 'morning'
  return kinds.includes(bare) ? bare : undefined
}

export async function traceFacts(item: string, src: TraceSources, now: number): Promise<TraceFacts> {
  const kinds = src.windowKinds ?? []
  const checks = src.health?.() ?? []
  const check = checks.find(c => c.id === item)
  const outcome = check === undefined ? undefined : (await runChecks([check], { scope: 'all', now: () => now }))[0]
  const windowKind = windowKindOf(item, kinds)
  const events = windowKind === undefined ? [] : (src.windows?.() ?? []).filter(e => e.kind === windowKind)
  const oldApps = windowKind === undefined ? [] : (src.clients?.() ?? []).flatMap(c => c.hello !== undefined && !c.hello.windowKinds.includes(windowKind) && !(c.phone && windowKind === 'work') ? [{ device: c.device, build: c.hello.build }] : [])
  const book = src.book?.()
  const words = item.replace(/^window:/, '')
  const related = book === undefined ? [] : book.find({ hours: 24, limit: 5, text: words }).slice(0, 5)
  const facts: TraceFacts = { item, ...(outcome ? { check: outcome } : {}), ...(windowKind ? { windowKind } : {}), events, oldApps, related, verdict: { state: 'unknown', text: '' } }
  facts.verdict = verdictOf(facts)
  return facts
}

/** The cause, from the records only, by fixed rules; "not known" when no record explains it. */
export function verdictOf(f: Omit<TraceFacts, 'verdict'>): TraceFacts['verdict'] {
  const c = f.check
  const last = f.events.at(-1)
  const isOpen = last?.event === 'opened'
  if (c !== undefined && c.status === 'ok' && (f.windowKind === undefined || isOpen || f.events.length === 0)) return { state: 'fine', text: `${c.id} is fine: ${c.detail}` }
  if (f.windowKind !== undefined) {
    if (isOpen && (c === undefined || c.status === 'ok')) return { state: 'fine', text: `the ${f.windowKind} window is open on ${last!.device} since ${dayTime(last!.at)}` }
    if (last !== undefined) {
      const when = dayTime(last.at)
      switch (last.event) {
        case 'refused': {
          const tooOld = /unknown window kind|unknown kind|not supported/i.test(last.detail ?? '') || f.oldApps.some(a => a.device === last.device)
          const app = f.oldApps.find(a => a.device === last.device)
          return tooOld
            ? { state: 'cause', text: `${last.device}'s app refused the ${f.windowKind} window at ${when}${last.detail ? ` ("${clip(last.detail, 80)}")` : ''}: its build${app ? ` ${app.build}` : ''} predates that window kind. A newer app build fixes it.` }
            : { state: 'cause', text: `${last.device}'s app refused the ${f.windowKind} window at ${when}${last.detail ? `: "${clip(last.detail, 100)}"` : ' (no reason given)'}.` }
        }
        case 'lost': return { state: 'cause', text: `the link to ${last.device} dropped at ${when} (${last.detail ?? 'how not recorded'}) while the ${f.windowKind} window was open, and it has not been opened again since.` }
        case 'closed-app': return { state: 'cause', text: `the ${f.windowKind} window was closed from the app on ${last.device} at ${when} (the window's own close: the user, or the app shutting it).` }
        case 'closed-dan': return { state: 'cause', text: `Dan closed the ${f.windowKind} window on ${last.device} at ${when}.` }
        case 'opened': break
      }
    }
    if (f.oldApps.length > 0) return { state: 'cause', text: `the ${f.windowKind} window cannot open on ${f.oldApps.map(a => `${a.device} (build ${a.build})`).join(', ')}: those builds do not list that window kind.` }
  }
  if (c !== undefined && c.status === 'ok') return { state: 'fine', text: `${c.id} is fine: ${c.detail}` }
  const why = f.windowKind !== undefined && f.events.length === 0 ? 'the board has no record of this window (records began with this relay build)' : c === undefined ? 'the board knows no check, window or record that explains it' : `${c.id} is ${c.status} and no record says why`
  return { state: 'unknown', text: why }
}

export function renderTrace(f: TraceFacts): string {
  const lines = [f.verdict.state === 'fine' ? `Fine: ${f.verdict.text}.` : f.verdict.state === 'cause' ? `Cause: ${f.verdict.text}` : `Not known: ${f.verdict.text}.`]
  lines.push('The chain, from the records:')
  if (f.check) lines.push(`  check ${f.check.id}: ${f.check.status}: ${clip(f.check.detail, 140)}`)
  for (const e of f.events.slice(-6)) lines.push(`  ${dayTime(e.at)} ${f.windowKind} window ${e.event} on ${e.device}${e.detail ? `: ${clip(e.detail, 100)}` : ''}`)
  for (const a of f.oldApps) lines.push(`  ${a.device}'s app, build ${a.build}, does not list window kind ${f.windowKind}`)
  for (const r of f.related) lines.push(`  ${dayTime(r.at)} error book ${r.severity} ${r.kind}: ${clip(r.message, 110)} [${r.source}]`)
  if (lines.length === 2) lines.push('  nothing on record')
  return fit(lines)
}

// ── the adapter ───────────────────────────────────────────────────────────────────────────────

export type MoreRaw = { status: 'ok' | 'unknown'; text: string; facts: Record<string, unknown>; findings?: string[] }
const unknown = (reason: string): MoreRaw => ({ status: 'unknown', text: `Not known: ${reason}.`, facts: { reason } })

export async function answerMore(kind: MoreKind, params: Record<string, unknown>, deps: MoreDeps, opts: { composeYaml?(): string | undefined } = {}): Promise<MoreRaw> {
  const now = deps.now()
  switch (kind) {
    case 'now': {
      const f = await gatherNow(deps)
      const health = f.health
      const findings = (health ?? []).filter(o => o.status === 'fail').map(o => `now: ${o.id} failing`)
      return { status: 'ok', text: renderNow(f), facts: { ...f, health: health?.map(o => ({ id: o.id, status: o.status, detail: o.detail, ms: o.ms })) }, findings }
    }
    case 'resources': {
      if (deps.resources === undefined) return unknown('the resource sources are not available')
      const r = await deps.resources()
      const yaml = opts.composeYaml?.()
      const declared = yaml === undefined ? undefined : declaredLimits(yaml)
      const f = { ...r, ...(declared ? { declared } : {}), now }
      return { status: 'ok', text: renderResources(f), facts: f }
    }
    case 'code': {
      if (deps.code === undefined) return unknown("the code is read through Alfred's gate, and it is off")
      const r = await deps.code({ op: String(params.op), ...(params.path ? { path: String(params.path) } : {}), ...(params.text ? { text: String(params.text) } : {}), ...(params.from ? { from: Number(params.from) } : {}), ...(params.to ? { to: Number(params.to) } : {}) })
      if (!r.ok) return unknown(`the gate could not ${params.op === 'read' ? 'read that' : params.op === 'grep' ? 'search' : 'list the files'}: ${clip(r.error, 140)}`)
      return { status: 'ok', text: renderCode(params, r), facts: { op: params.op, commit: r.commit, total: r.total ?? null } }
    }
    case 'changes': {
      if (deps.changes === undefined) return unknown('the change journal is off')
      const { rows, since } = deps.changes(Number(params.hours))
      const f = { hours: Number(params.hours), rows, ...(since !== undefined ? { since } : {}), now }
      return { status: 'ok', text: renderChanges(f), facts: f }
    }
    case 'secrets': {
      if (deps.secrets === undefined) return unknown('the key list is not available')
      const { rows, gate } = await deps.secrets()
      // Names, providers, set or not, expiry: the facts carry nothing more than the text.
      return { status: 'ok', text: renderSecrets({ rows, gate, now }), facts: { rows: rows.map(r => ({ name: r.name, provider: r.provider, where: r.where, set: r.set, expires: r.expires })), gate } }
    }
    case 'sessions': {
      if (deps.sessions === undefined) return unknown('the board keeps no session logs here')
      const all = deps.sessions()
      let sessions: PastSession[]
      if (params.session !== undefined) sessions = all.filter(s => s.id === params.session).slice(0, 1)
      else if (params.text !== undefined) {
        const t = String(params.text).toLowerCase()
        sessions = all.filter(s => s.asks.some(a => `${a.question}\n${a.why ?? ''}\n${a.text ?? ''}`.toLowerCase().includes(t)) || s.proposals.some(p => p.title.toLowerCase().includes(t))).slice(0, Number(params.limit))
      } else sessions = all.slice(0, Number(params.limit))
      const f = { sessions, params }
      return { status: params.session !== undefined && sessions.length === 0 ? 'unknown' : 'ok', text: renderSessions(f), facts: { ids: sessions.map(s => s.id) } }
    }
    case 'trace': {
      if (deps.trace === undefined) return unknown('the trace sources are not available')
      const f = await traceFacts(String(params.item), deps.trace, now)
      return { status: f.verdict.state === 'unknown' ? 'unknown' : 'ok', text: renderTrace(f), facts: { item: f.item, verdict: f.verdict, check: f.check?.status ?? null, events: f.events.length } }
    }
  }
}
