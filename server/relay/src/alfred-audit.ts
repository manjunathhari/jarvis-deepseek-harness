/**
 * alfred_audit (docs/alfred.md): Dan reads Alfred's own audit logs, read-only, so he can say
 * what Alfred really did (ran the tests, read a file, pushed a branch) from the record rather
 * than from the receipt.
 *
 * Two logs, both tagged with the job id:
 *   job   $DSH_HOME/jarvis-alfred/jobs/<job>/audit.log, written by the relay: its own lines
 *         and, once a job's watch ends, Alfred's tool log copied from his box. While a job
 *         runs, Alfred's lines come live from his box (the worker's /jobs/<id>/audit?bytes=).
 *   gate  alfred-gate's audit.log, on the gate's own volume: model calls, pushes, pull
 *         requests, GitHub reads. The relay cannot see that file, so the gate serves it
 *         read-only at GET /board/audit (relay secret only).
 *
 * Reads logs, not paths: a job id is checked against the jobs directory (no slash, no dot-dot,
 * an existing job directory, not a link), the log is opened read-only without following a
 * link, and at most its last 8 MB are read. Nothing here writes, moves or truncates a file.
 * Kept free of DSH imports so the tests drive it directly.
 */

import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { redact } from './activity.ts'

/** The most of one log a read takes, from its end. */
export const MAX_READ_BYTES = 8 * 1024 * 1024
export const MAX_HOURS = 240
export const MAX_LIMIT = 200
/** Characters of an entry's arguments shown. */
export const ARG_CHARS = 120
/** The whole answer stays under this, so it can be read aloud in pieces. */
export const MAX_ANSWER_CHARS = 4000
/** Without a job: at most this many job logs (the most recently written) are read. */
export const MAX_JOB_LOGS = 12

export interface AuditArgs {
  job?: string
  /** Hours back from now (default 24, at most 240). */
  last?: number
  /** A tool name or part of one ("write", "code_map", "push"). */
  tool?: string
  /** Lines (default 40, at most 200). */
  limit?: number
  /** Newest first (default true); false lists oldest first from the start of the window. */
  tail?: boolean
}

export interface GateQuery { job?: string; since: string; tool?: string; limit: number }
export interface GateEntry { time: string; job: string; action: string; ok?: boolean; detail?: string }
export type GateAnswer =
  | { ok: true; exists: boolean; entries: GateEntry[]; matched: number; truncated: boolean }
  | { ok: false; error: string }

export interface AuditDeps {
  /** $DSH_HOME/jarvis-alfred/jobs. */
  jobsDir: string
  now(): number
  /** The gate's log (GET /board/audit). Absent: the gate is not part of this setup. */
  gate?(q: GateQuery): Promise<GateAnswer>
  /** True while a job runs, so its tool calls are still only in Alfred's box. */
  running?(job: string): boolean
  /** The tail of a running job's log in Alfred's box; undefined when he cannot be reached. */
  live?(job: string, bytes: number): Promise<{ text: string; size: number } | undefined>
}

export interface Entry {
  t: number
  src: 'job' | 'gate'
  job: string
  tool: string
  /** Who acted, when not Alfred himself: "Dan's relay", "helper h1", "worker". */
  by?: string
  failed?: boolean
  args: string
  /** For telling a copied line from the same line read live. */
  key: string
}

export interface AuditAnswer { ok: boolean; message: string }

// ── checks ───────────────────────────────────────────────────────────────

const JOB_ID = /^[jq]\d{1,6}$/

/**
 * A job id resolved strictly against the jobs directory, or a refusal in one sentence.
 * A refusal is an answer: it never throws.
 */
export async function checkJob(jobsDir: string, raw: string): Promise<{ id: string } | { refused: string }> {
  const s = raw.trim()
  if (s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0') || isAbsolute(s)) {
    return { refused: `alfred_audit reads logs by job id (such as j19), never by path, so "${shown(s)}" was refused.` }
  }
  const id = s.toLowerCase()
  if (!JOB_ID.test(id)) return { refused: `"${shown(s)}" is not an Alfred job id (they look like j19).` }
  try {
    const st = await lstat(join(jobsDir, id))
    if (st.isDirectory() && !st.isSymbolicLink()) return { id }
  } catch { /* not there */ }
  return { refused: `There is no Alfred job ${id} on record.` }
}

const shown = (s: string) => (s.length > 40 ? `${s.slice(0, 39)}…` : s).replace(/[\u0000-\u001f]/g, ' ')

export function clampArgs(a: AuditArgs): { hours: number; limit: number; tail: boolean; tool: string } {
  const num = (v: unknown, dflt: number, max: number) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1, Math.round(n))) : dflt
  }
  return {
    hours: num(a.last, 24, MAX_HOURS),
    limit: num(a.limit, 40, MAX_LIMIT),
    tail: a.tail !== false,
    tool: typeof a.tool === 'string' ? a.tool.trim().toLowerCase().slice(0, 40) : '',
  }
}

// ── reading ──────────────────────────────────────────────────────────────

/**
 * The last `max` bytes of a log as whole lines, opened read-only without following a link.
 * 'missing' and 'unreadable' are answers, not exceptions.
 */
export async function readTail(file: string, max = MAX_READ_BYTES): Promise<{ lines: string[]; truncated: boolean } | 'missing' | 'unreadable'> {
  try {
    const st = await lstat(file)
    if (!st.isFile()) return 'unreadable'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
  }
  let fh
  try {
    fh = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const size = (await fh.stat()).size
    const n = Math.min(size, max)
    const buf = Buffer.alloc(n)
    if (n > 0) await fh.read(buf, 0, n, size - n)
    return { lines: wholeLines(buf.toString('utf8'), size > n), truncated: size > n }
  } catch {
    return 'unreadable'
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

/** Lines of a read; when it began inside a line, that cut line is dropped. */
export function wholeLines(text: string, cutAtStart: boolean): string[] {
  const body = cutAtStart ? text.slice(text.indexOf('\n') + 1 || text.length) : text
  return body.split('\n').filter(l => l.trim() !== '')
}

// ── entries ──────────────────────────────────────────────────────────────

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|AUTH|ENV)/i

/** Arguments as one short line: newlines flattened, secret-looking fields and values hidden, at most 120 characters. */
export function argLine(value: unknown): string {
  let text: string
  if (value === undefined || value === null) text = ''
  else if (typeof value === 'string') text = value
  else {
    try {
      text = JSON.stringify(value, (k, v) => (k !== '' && SECRET_NAME.test(k) ? '[not shown]' : v)) ?? ''
    } catch { text = '' }
    if (text === '{}') text = ''
  }
  // A commit or a plan hash is not a secret: shorten it the way git does, so the redactor leaves it.
  const flat = text.replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b([A-Fa-f0-9]{10})[A-Fa-f0-9]{30,}\b/g, '$1…')
  const clean = redact(flat)
  return clean.length > ARG_CHARS ? `${clean.slice(0, ARG_CHARS)}…` : clean
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const without = (o: Obj, keys: string[]): Obj => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))

/** One line of Alfred's tool log (as his box writes it): a tool call, or one of the worker's events. */
function alfredEntry(o: Obj, fallbackTime: unknown, job: string): Entry | undefined {
  const t = Date.parse(String(o.time ?? fallbackTime ?? ''))
  if (!Number.isFinite(t)) return undefined
  const by = typeof o.by === 'string' && o.by !== 'alfred' ? o.by : undefined
  const key = `job:${JSON.stringify(o)}`
  if (typeof o.tool === 'string') {
    const a = argLine(o.args)
    const joined = o.refused !== undefined ? `${a}${a ? ' ' : ''}refused: ${argLine(o.refused)}` : a
    const args = joined.length > ARG_CHARS + 1 ? `${joined.slice(0, ARG_CHARS)}…` : joined
    return { t, src: 'job', job: String(o.job ?? job), tool: o.tool, ...(by ? { by } : {}), ...(o.refused !== undefined ? { failed: true } : {}), args, key }
  }
  const tool = typeof o.event === 'string' ? o.event : 'entry'
  const failed = o.ok === false || o.pass === false
  return { t, src: 'job', job: String(o.job ?? job), tool, ...(by ? { by } : {}), ...(failed ? { failed } : {}), args: argLine(without(o, ['time', 'job', 'by', 'event'])), key }
}

/** One line of a job's audit.log: the relay's own, or Alfred's copied in ({alfred: ...}), or one read live from his box. */
export function jobEntry(raw: string, job: string): Entry | undefined {
  let o: unknown
  try { o = JSON.parse(raw) } catch { return undefined }
  if (!isObj(o)) return undefined
  if (isObj(o.alfred)) return alfredEntry(o.alfred, o.time, job)
  if (o.by !== 'dan-relay') return alfredEntry(o, undefined, job)
  const t = Date.parse(String(o.time ?? ''))
  if (!Number.isFinite(t)) return undefined
  return {
    t, src: 'job', job: String(o.job ?? job), tool: typeof o.event === 'string' ? o.event : 'entry', by: "Dan's relay",
    args: argLine(without(o, ['time', 'job', 'by', 'event'])), key: `relay:${raw}`,
  }
}

export function gateEntry(g: GateEntry): Entry | undefined {
  const t = Date.parse(g.time)
  if (!Number.isFinite(t)) return undefined
  let detail: unknown = g.detail ?? ''
  try { detail = JSON.parse(String(g.detail ?? '')) } catch { /* a cut detail stays text */ }
  return { t, src: 'gate', job: g.job, tool: g.action, ...(g.ok === false ? { failed: true } : {}), args: argLine(detail), key: `gate:${g.time}|${g.action}|${g.detail}` }
}

// ── the answer ───────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function when(t: number): string {
  const d = new Date(t)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

export function entryLine(e: Entry): string {
  const who = e.by ? ` (${e.by})` : ''
  const failed = e.failed ? ' [failed]' : ''
  return `${when(e.t)} ${e.src} ${e.job} ${e.tool}${who}${failed}${e.args ? `: ${e.args}` : ''}`
}

/** The job logs to read without a job: those written within the window, most recent first. */
async function recentJobs(jobsDir: string, since: number): Promise<{ ids: string[]; more: number }> {
  let names: string[] = []
  try { names = (await readdir(jobsDir)).filter(n => JOB_ID.test(n)) } catch { return { ids: [], more: 0 } }
  const seen: Array<{ id: string; m: number }> = []
  for (const id of names) {
    try {
      const dir = await lstat(join(jobsDir, id))
      if (!dir.isDirectory()) continue
      const st = await lstat(join(jobsDir, id, 'audit.log'))
      if (st.isFile() && st.mtimeMs >= since) seen.push({ id, m: st.mtimeMs })
    } catch { /* no log */ }
  }
  seen.sort((a, b) => b.m - a.m)
  return { ids: seen.slice(0, MAX_JOB_LOGS).map(x => x.id), more: Math.max(0, seen.length - MAX_JOB_LOGS) }
}

const isoSecond = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')

export async function auditAnswer(args: AuditArgs, deps: AuditDeps): Promise<AuditAnswer> {
  const { hours, limit, tail, tool } = clampArgs(args)
  const now = deps.now()
  const since = now - hours * 3_600_000
  let job: string | undefined
  if (typeof args.job === 'string' && args.job.trim() !== '') {
    const c = await checkJob(deps.jobsDir, args.job)
    if ('refused' in c) return { ok: false, message: c.refused }
    job = c.id
  }

  const notes: string[] = []
  const entries: Entry[] = []
  const keys = new Set<string>()
  const add = (e: Entry | undefined) => {
    if (e === undefined || keys.has(e.key)) return
    keys.add(e.key)
    entries.push(e)
  }

  // The job logs (the relay's copy, and for a running job the live tail from Alfred's box).
  const jobs = job !== undefined ? { ids: [job], more: 0 } : await recentJobs(deps.jobsDir, since)
  if (jobs.more > 0) notes.push(`Only the ${MAX_JOB_LOGS} most recently written job logs were read (${jobs.more} more): name a job to see another.`)
  let jobLog: 'missing' | 'unreadable' | 'read' = 'missing'
  for (const id of jobs.ids) {
    const r = await readTail(join(deps.jobsDir, id, 'audit.log'))
    if (r === 'unreadable') { notes.push(`The job log of ${id} could not be read.`); if (jobLog === 'missing') jobLog = 'unreadable'; continue }
    if (r !== 'missing') {
      jobLog = 'read'
      if (r.truncated) notes.push(`The job log of ${id} is longer than 8 MB: only its last 8 MB were read.`)
      for (const l of r.lines) add(jobEntry(l, id))
    }
    if (deps.running?.(id) && deps.live) {
      const live = await deps.live(id, MAX_READ_BYTES).catch(() => undefined)
      if (live === undefined) notes.push(`${id} is still running and Alfred's box could not be reached, so his latest tool calls are missing.`)
      else {
        if (live.text.trim() !== '') jobLog = 'read'
        if (live.size > MAX_READ_BYTES) notes.push(`${id}'s live log in Alfred's box is longer than 8 MB: only its last 8 MB were read.`)
        for (const l of wholeLines(live.text, live.size > Buffer.byteLength(live.text))) add(jobEntry(l, id))
      }
    }
  }

  // The gate's log, through the gate.
  let gateLog: 'none' | 'empty' | 'read' | 'failed' = 'none'
  if (deps.gate) {
    const g = await deps.gate({ ...(job ? { job } : {}), since: isoSecond(since), ...(tool ? { tool } : {}), limit: MAX_LIMIT })
      .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
    if (!g.ok) { gateLog = 'failed'; notes.push(`The gate's log could not be read (${argLine(g.error).slice(0, 80)}).`) }
    else {
      gateLog = g.exists ? 'read' : 'empty'
      if (g.truncated) notes.push("The gate's log is longer than 8 MB: only its last 8 MB were read.")
      if (g.matched > g.entries.length) notes.push(`The gate returned its newest ${g.entries.length} of ${g.matched} matching entries.`)
      for (const e of g.entries) add(gateEntry(e))
    }
  }

  const matching = entries
    .filter(e => e.t >= since && e.t <= now + 60_000)
    .filter(e => tool === '' || e.tool.toLowerCase().includes(tool))
    .sort((a, b) => (tail ? b.t - a.t : a.t - b.t))
  const what = `${job ?? 'any job'}${tool ? `, tool "${tool}"` : ''}, last ${hours} h`

  if (matching.length === 0) {
    const note = notes.length > 0 ? ` ${notes.join(' ')}` : ''
    if (job !== undefined && jobLog === 'missing' && gateLog !== 'read') return { ok: true, message: `There is no audit log for ${job} yet.${note}` }
    if (job !== undefined && jobLog === 'unreadable' && gateLog !== 'read') return { ok: true, message: `Alfred's audit log for ${job} could not be read.${note}` }
    if (job === undefined && jobs.ids.length === 0 && gateLog !== 'read') return { ok: true, message: `No Alfred job wrote to its audit log in the last ${hours} h.${note}` }
    return { ok: true, message: `No audit entries match (${what}).${note}` }
  }

  const picked = matching.slice(0, limit)
  const head = `${picked.length} of ${matching.length} matching entries (${what}), ${tail ? 'newest' : 'oldest'} first. Times UTC; "job" lines are Alfred's own tool log (and Dan's relay), "gate" lines are alfred-gate's model calls, pushes and pull requests.`
  const lines: string[] = []
  let size = head.length + notes.reduce((n, x) => n + x.length + 1, 0) + 200
  for (const e of picked) {
    const l = entryLine(e)
    if (size + l.length + 1 > MAX_ANSWER_CHARS) break
    lines.push(l)
    size += l.length + 1
  }
  const left = picked.length - lines.length
  const tailNote = left > 0 ? [`${left} more of the ${picked.length} asked for were left out to keep this short: call again with limit ${lines.length}, a tool, or fewer hours to see the rest.`] : []
  return { ok: true, message: [head, ...lines, ...notes, ...tailNote].join('\n') }
}

