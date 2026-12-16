/**
 * The admin's past jobs (docs/admin-monitor.md, "Jobs"): every run the admin monitor saw end,
 * kept in one small JSON file on /data so a restart no longer forgets them. The apps' Jobs tab
 * lists and searches them; Dan's admin_status reads them with `recent`.
 *
 * What is kept is what the rail already carries (names, times, counts, the answer's file name)
 * plus the request files' names: never a request's or an answer's words. Search looks in the
 * titles and file names here, and in the words of the answers and requests themselves
 * (answerHits reads those files only to match, and never sends their words anywhere).
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AdminJob } from './admin-monitor.ts'

/** The most jobs kept (the oldest go first). */
export const MAX_KEPT = 200
/** The most jobs one list sends. */
export const MAX_LIST = 200

export type JobFilter = 'answered' | 'failed' | 'week'
export const JOB_FILTERS: readonly JobFilter[] = ['answered', 'failed', 'week']

/** One finished job as kept and as listed. */
export interface KeptJob {
  id: string
  state: 'answered' | 'failed'
  title: string
  /** The request files' names in Admin Queue. */
  requests: string[]
  wokenAt: number
  startedAt?: number
  endedAt: number
  steps: number
  lastTool?: string
  answer?: string
  reason?: string
}

const ID = /^aj-[a-z0-9-]{1,60}$/
const NAME = (n: unknown): n is string => typeof n === 'string' && n.length > 0 && n.length <= 160 && !/[\\/]/.test(n) && !n.startsWith('.')
const TIME = (t: unknown): t is number => typeof t === 'number' && Number.isFinite(t) && t >= 0

/** A kept job from what the monitor ended with, or undefined (a job still going is never kept). */
export function keptOf(job: AdminJob): KeptJob | undefined {
  if (job.state !== 'answered' && job.state !== 'failed') return undefined
  return clean({
    id: job.id, state: job.state, title: job.title, requests: job.files, wokenAt: job.wokenAt,
    startedAt: job.startedAt, endedAt: job.endedAt ?? job.wokenAt, steps: job.steps,
    lastTool: job.lastTool, answer: job.answer, reason: job.reason,
  })
}

/** Only well-formed fields survive (the file is ours, but a hand edit must not reach the apps). */
function clean(j: Partial<KeptJob> | undefined): KeptJob | undefined {
  if (j === undefined || j === null || typeof j !== 'object') return undefined
  if (typeof j.id !== 'string' || !ID.test(j.id) || (j.state !== 'answered' && j.state !== 'failed')) return undefined
  if (!TIME(j.wokenAt) || !TIME(j.endedAt)) return undefined
  const title = typeof j.title === 'string' ? j.title.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 80) : ''
  return {
    id: j.id, state: j.state, title: title === '' ? 'Admin request' : title,
    requests: Array.isArray(j.requests) ? j.requests.filter(NAME).slice(0, 10) : [],
    wokenAt: j.wokenAt,
    ...(TIME(j.startedAt) ? { startedAt: j.startedAt } : {}),
    endedAt: j.endedAt,
    steps: Math.max(0, Math.min(9999, Math.floor(Number(j.steps) || 0))),
    ...(typeof j.lastTool === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(j.lastTool) ? { lastTool: j.lastTool } : {}),
    ...(NAME(j.answer) ? { answer: j.answer } : {}),
    ...(typeof j.reason === 'string' && j.reason.trim() !== '' ? { reason: j.reason.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 200) } : {}),
  }
}

export interface JobList {
  /** Jobs kept in all. */
  total: number
  /** Jobs that match the query and filter. */
  matched: number
  /** Newest first, at most `limit`. */
  jobs: KeptJob[]
}

export interface ListOptions {
  query?: string
  filter?: JobFilter
  limit?: number
  now?: number
  /** File names (answers or requests) whose words match the query, from the document library. */
  contentHits?: ReadonlySet<string>
}

export class AdminJobBook {
  private jobs: KeptJob[] = []
  private writing: Promise<void> = Promise.resolve()

  private readonly file: string
  private readonly log: (line: string) => void

  constructor(file: string, log: (line: string) => void = () => {}) {
    this.file = file
    this.log = log
  }

  /** Read the file (a missing or broken file is an empty book). */
  async load(): Promise<void> {
    let raw: string
    try { raw = await readFile(this.file, 'utf8') } catch { return }
    try {
      const data = JSON.parse(raw) as { jobs?: unknown[] }
      const seen = new Set<string>()
      this.jobs = (Array.isArray(data.jobs) ? data.jobs : [])
        .map(j => clean(j as Partial<KeptJob>))
        .filter((j): j is KeptJob => j !== undefined && !seen.has(j.id) && (seen.add(j.id), true))
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, MAX_KEPT)
    } catch (error) {
      this.log(`admin-jobs: ${this.file} could not be read (${String(error)}); starting an empty list`)
    }
  }

  get size(): number { return this.jobs.length }

  /** The newest kept job. */
  latest(): KeptJob | undefined { return this.jobs[0] }

  get(id: string): KeptJob | undefined { return this.jobs.find(j => j.id === id) }

  /** Every kept job, newest first (copies). */
  all(): KeptJob[] { return this.jobs.map(j => ({ ...j, requests: [...j.requests] })) }

  /** Keep a job that ended (the same id again replaces it). Saved at once. */
  add(job: AdminJob): Promise<void> {
    const k = keptOf(job)
    if (k === undefined) return this.writing
    this.jobs = [k, ...this.jobs.filter(j => j.id !== k.id)].sort((a, b) => b.endedAt - a.endedAt).slice(0, MAX_KEPT)
    return this.save()
  }

  private save(): Promise<void> {
    const body = JSON.stringify({ v: 1, jobs: this.jobs }, null, 1)
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`
      try {
        await mkdir(dirname(this.file), { recursive: true })
        await writeFile(tmp, body)
        await rename(tmp, this.file)
      } catch (error) {
        this.log(`admin-jobs: could not save ${this.file} (${String(error)})`)
      }
    })
    return this.writing
  }

  /** Newest first: the query's words all in the title or file names (or the answer's words), the filter, the limit. */
  list(o: ListOptions = {}): JobList {
    const now = o.now ?? Date.now()
    const words = (o.query ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 0)
    const hits = o.contentHits ?? new Set<string>()
    const out = this.jobs.filter(j => {
      if (o.filter === 'answered' && j.state !== 'answered') return false
      if (o.filter === 'failed' && j.state !== 'failed') return false
      if (o.filter === 'week' && j.endedAt < now - 7 * 86_400_000) return false
      if (words.length === 0) return true
      if ((j.answer !== undefined && hits.has(j.answer)) || j.requests.some(r => hits.has(r))) return true
      const hay = [j.title, j.answer ?? '', j.reason ?? '', ...j.requests].join('\n').toLowerCase()
      return words.every(w => hay.includes(w))
    })
    const limit = Math.max(1, Math.min(MAX_LIST, Math.floor(o.limit ?? 6) || 6))
    return { total: this.jobs.length, matched: out.length, jobs: out.slice(0, limit).map(j => ({ ...j, requests: [...j.requests] })) }
  }
}

/** One line per job for Dan (admin_status recent). */
export function jobLines(list: JobList, dateOf: (ms: number) => string): string {
  if (list.matched === 0) return list.total === 0 ? 'No admin jobs are kept yet.' : 'No kept admin job matches that.'
  const lines = list.jobs.map(j => {
    const ran = Math.max(0, Math.round((j.endedAt - (j.startedAt ?? j.wokenAt)) / 1000))
    const took = `${Math.floor(ran / 60)}:${String(ran % 60).padStart(2, '0')}`
    const end = j.state === 'answered' ? `answered in ${took}, ${j.steps} tool calls; answer: ${j.answer ?? 'a file in Admin writes'}` : `failed: ${j.reason ?? 'no reason given'}`
    return `- ${dateOf(j.endedAt)} "${j.title}" (${j.id}): ${end}. Request: ${j.requests.join(', ') || 'unknown'}.`
  })
  const more = list.matched > list.jobs.length ? `\n(${list.matched - list.jobs.length} older match${list.matched - list.jobs.length === 1 ? '' : 'es'} not shown.)` : ''
  return `${list.matched} of ${list.total} kept admin job${list.total === 1 ? '' : 's'}, newest first:\n${lines.join('\n')}${more}\nRead an answer with documents_find / documents_open (folder Admin writes) before telling the user what it says.`
}

/** The most bytes of one file that a search reads. */
const MAX_SEARCH_BYTES = 256 * 1024

/**
 * The answer and request files of these jobs whose words contain every word of the query.
 * Read only to match (a file's words never leave this function); a file too big or gone is skipped.
 */
export async function answerHits(
  query: string, jobs: readonly KeptJob[], dirs: { answers: string; queue: string },
  read: (path: string) => Promise<string | undefined> = readSmall,
): Promise<Set<string>> {
  const words = query.toLowerCase().split(/\s+/).filter(w => w.length > 0)
  const hits = new Set<string>()
  if (words.length === 0) return hits
  const files = new Map<string, string>()
  for (const j of jobs) {
    if (j.answer !== undefined) files.set(j.answer, join(dirs.answers, j.answer))
    for (const r of j.requests) files.set(r, join(dirs.queue, r))
  }
  for (const [name, path] of files) {
    const text = await read(path)
    if (text !== undefined && words.every(w => text.toLowerCase().includes(w))) hits.add(name)
  }
  return hits
}

async function readSmall(path: string): Promise<string | undefined> {
  try {
    const s = await stat(path)
    if (!s.isFile() || s.size > MAX_SEARCH_BYTES) return undefined
    return await readFile(path, 'utf8')
  } catch { return undefined }
}
