/**
 * Admin Queue wake (docs/admin-wake.md): when a request in the library's Admin Queue folder
 * becomes approved, wake the DSH admin session at once instead of waiting for its 30-minute
 * schedule. The wake goes through DSH's own schedule service ("Run now" on a task the admin
 * side keeps), so DSH decides the target session, queues the message after any running turn,
 * loads the session if it is not loaded, and refuses a second wake while one is outstanding.
 *
 * What this module does, and nothing more:
 * - watches the Admin Queue folder only (never Admin writes or Admin Replies), by event (fs.watch),
 *   never by a timer loop;
 * - after a burst of changes settles, reads only the `State:` line of each request file;
 * - wakes once when some file is approved now and was not approved before;
 * - keeps what it has seen in a small JSON file, so an approval made while the relay was down
 *   still wakes the admin once at the next start.
 * It never reads past the State line, acts on a request, or writes in any library folder.
 *
 * No DSH imports: the wake is a function given by index.ts, so this is unit-tested on a temp folder.
 */

import { watch, type FSWatcher } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** What one wake attempt came to. */
export type WakeResult = 'admitted' | 'pending' | 'missing' | 'failed'

/** Why the last wake gave up or failed (what health_check warns about). */
export type WakeProblemKind = 'gave-up-busy' | 'task-not-found' | 'failed'

export interface AdminWakeStatus {
  /** Whether the wake is running (its instance exists only while it is on). */
  on: boolean
  taskId: string
  wakes: number
  lastWake?: { at: number; source: string }
  lastProblem?: { kind: WakeProblemKind; at: number; source: string }
}

export interface AdminWakeOptions {
  /** The Admin Queue folder. */
  queueDir: string
  /** Where the seen-states snapshot is kept. */
  stateFile: string
  /** Ask DSH to wake the admin. */
  wake: () => Promise<WakeResult>
  log: (line: string) => void
  /** Quiet time after the last change before the folder is read (default 2 s). */
  quietMs?: number
  /** A long burst is read anyway after this long (default 10 s). */
  maxWaitMs?: number
  /** While DSH says a wake is still outstanding, try again this often (default 30 s)... */
  retryMs?: number
  /** ...for this long, then leave it to the timer fallback (default 20 min). */
  retryForMs?: number
  /** The schedule task id the wake runs, for the status line (default ''). */
  taskId?: string
}

interface Snapshot {
  /** Request file name -> approved at the last read. */
  seen: Record<string, boolean>
  /** A wake was due but not yet admitted (survives a restart). */
  pending?: string[]
}

/** Dan's answered-index files: changes to them alone never wake the admin. */
const ANSWERED_INDEX = /^admin-queue-answered-requests-/i

/** Is this a request file worth reading? Markdown only; no index, dotfile or editor/temp file. */
export function isRequestFile(name: string): boolean {
  if (name.startsWith('.') || name.startsWith('~')) return false
  if (!/\.md$/i.test(name)) return false
  return !ANSWERED_INDEX.test(name)
}

/**
 * Does this text's State line say approved? Only the first State line counts, with any markdown
 * emphasis, list or quote marks around it ("**State:** approved by the user on ...").
 */
export function stateApproved(text: string): boolean {
  const m = /^[\s>*_-]*State[*_`]*\s*:[*_`\s]*(.*)$/im.exec(text)
  if (m === null) return false
  return /^["'“`]?approved\b/i.test(m[1]!.trim())
}

/** The first part of a file, enough for its header and State line. */
async function head(path: string, bytes = 16_384): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

export class AdminQueueWake {
  private readonly o: Required<AdminWakeOptions>
  private snapshot: Snapshot = { seen: {} }
  private watcher: FSWatcher | undefined
  private quietTimer: ReturnType<typeof setTimeout> | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private burstStart: number | undefined
  private reading: Promise<void> | undefined
  private rereadAfter = false
  private waking = false
  private pendingSince: number | undefined
  private stopped = false
  /** Wakes admitted since start, for tests and the status line. */
  wakes = 0
  private lastWake?: { at: number; source: string }
  private lastProblem?: { kind: WakeProblemKind; at: number; source: string }

  constructor(options: AdminWakeOptions) {
    this.o = { quietMs: 2_000, maxWaitMs: 10_000, retryMs: 30_000, retryForMs: 20 * 60_000, taskId: '', ...options }
  }

  /** Read the saved snapshot, compare with the folder now (one wake if approvals arrived while down), then watch. */
  async start(): Promise<void> {
    let first = false
    try {
      const raw = JSON.parse(await readFile(this.o.stateFile, 'utf8')) as Snapshot
      this.snapshot = { seen: raw.seen ?? {}, ...(raw.pending ? { pending: raw.pending } : {}) }
    } catch {
      first = true
    }
    // The very first start only records what is there: old approvals are the timer's to find.
    // Otherwise approvals made while the relay was down, and a wake left unadmitted, give one wake.
    const newly = await this.read('start', false)
    if (first) {
      const { pending: _, ...rest } = this.snapshot
      this.snapshot = rest
      await this.save()
    } else if ((this.snapshot.pending ?? []).length > 0 || newly.length > 0) {
      this.requestWake('approved while the relay was down', newly)
    }
    this.watchQueue()
  }

  stop(): void {
    this.stopped = true
    this.watcher?.close()
    this.watcher = undefined
    clearTimeout(this.quietTimer)
    clearTimeout(this.retryTimer)
  }

  /** What health_check reports: on/off, the schedule task, and the last wake and problem. */
  status(): AdminWakeStatus {
    return {
      on: !this.stopped,
      taskId: this.o.taskId,
      wakes: this.wakes,
      ...(this.lastWake === undefined ? {} : { lastWake: { ...this.lastWake } }),
      ...(this.lastProblem === undefined ? {} : { lastProblem: { ...this.lastProblem } }),
    }
  }

  /** Watch the queue folder; if it is missing, watch its parent until it appears. */
  private watchQueue(): void {
    if (this.stopped) return
    this.watcher?.close()
    this.watcher = undefined
    const dir = this.o.queueDir
    try {
      this.watcher = watch(dir, { persistent: false }, (_event, name) => {
        const file = name === null ? undefined : String(name)
        if (file !== undefined && !isRequestFile(basename(file))) return
        this.changed()
      })
      this.watcher.on('error', () => { this.o.log('admin-wake: the Admin Queue folder went away; waiting for it'); this.watchParent() })
    } catch {
      this.watchParent()
    }
  }

  private watchParent(): void {
    if (this.stopped) return
    this.watcher?.close()
    this.watcher = undefined
    const parent = dirname(this.o.queueDir)
    const want = basename(this.o.queueDir)
    try {
      this.watcher = watch(parent, { persistent: false }, (_event, name) => {
        if (name !== null && String(name) !== want) return
        void stat(this.o.queueDir).then(s => {
          if (!s.isDirectory() || this.stopped) return
          this.watchQueue()
          this.changed()
        }, () => undefined)
      })
      this.watcher.on('error', () => this.o.log('admin-wake: cannot watch the library folder; the timer fallback stays'))
    } catch {
      this.o.log(`admin-wake: cannot watch ${parent}; the timer fallback stays`)
    }
  }

  /** A change in the folder: read it once things go quiet (or a long burst runs past maxWait). */
  private changed(): void {
    if (this.stopped) return
    const now = Date.now()
    this.burstStart ??= now
    clearTimeout(this.quietTimer)
    const wait = Math.max(0, Math.min(this.o.quietMs, this.burstStart + this.o.maxWaitMs - now))
    this.quietTimer = setTimeout(() => {
      this.burstStart = undefined
      void this.read('an Admin Queue change')
    }, wait)
  }

  /** Read every request's State line; wake if something is newly approved. One read at a time. */
  private async read(source: string, wake = true): Promise<string[]> {
    if (this.reading !== undefined) { this.rereadAfter = true; await this.reading; return [] }
    let newly: string[] = []
    this.reading = (async () => {
      let names: string[] = []
      try {
        names = (await readdir(this.o.queueDir, { withFileTypes: true })).filter(e => e.isFile() && isRequestFile(e.name)).map(e => e.name)
      } catch {
        return // no folder yet: nothing to compare
      }
      const seen: Record<string, boolean> = {}
      for (const name of names) {
        let approved: boolean
        try { approved = stateApproved(await head(join(this.o.queueDir, name))) } catch { continue }
        seen[name] = approved
        if (approved && this.snapshot.seen[name] !== true) newly.push(name)
      }
      this.snapshot = { ...this.snapshot, seen }
      await this.save()
      if (wake && newly.length > 0) this.requestWake(source, newly)
    })().finally(() => { this.reading = undefined })
    await this.reading
    if (this.rereadAfter && !this.stopped) { this.rereadAfter = false; await this.read(source) }
    return newly
  }

  private async save(): Promise<void> {
    try {
      await mkdir(dirname(this.o.stateFile), { recursive: true })
      const tmp = `${this.o.stateFile}.tmp`
      await writeFile(tmp, JSON.stringify(this.snapshot))
      await rename(tmp, this.o.stateFile)
    } catch (error) {
      this.o.log(`admin-wake: could not save what it has seen (${String(error)})`)
    }
  }

  /** Ask for one wake. While one is being asked for, later ones fold into a single follow-up. */
  private requestWake(source: string, files: readonly string[]): void {
    const pending = [...new Set([...(this.snapshot.pending ?? []), ...files])]
    this.snapshot = { ...this.snapshot, pending }
    void this.save()
    // Being asked for now: what is left after it is admitted gets one more wake.
    // Waiting to retry: the retry carries these files too.
    if (this.waking || this.retryTimer !== undefined) return
    void this.attempt(source)
  }

  private async attempt(source: string): Promise<void> {
    if (this.stopped) return
    this.retryTimer = undefined
    this.waking = true
    const files = [...(this.snapshot.pending ?? [])]
    let result: WakeResult
    try { result = await this.o.wake() } catch { result = 'failed' }
    this.waking = false
    if (this.stopped) return
    if (result === 'admitted') {
      this.wakes++
      this.lastWake = { at: Date.now(), source }
      this.lastProblem = undefined
      this.pendingSince = undefined
      this.o.log(`admin-wake: woke the admin (${source}; ${files.length} newly approved: ${files.join(', ')})`)
      const left = (this.snapshot.pending ?? []).filter(f => !files.includes(f))
      const { pending: _, ...rest } = this.snapshot
      this.snapshot = left.length > 0 ? { ...rest, pending: left } : rest
      await this.save()
      // Approved while that wake was being asked for: one more, which DSH holds until the admin is idle.
      if (left.length > 0) this.requestWake(source, [])
      return
    }
    if (result === 'pending') {
      this.pendingSince ??= Date.now()
      if (Date.now() - this.pendingSince >= this.o.retryForMs) {
        this.o.log('admin-wake: the admin stayed busy too long; leaving it to the timer fallback')
        this.pendingSince = undefined
        this.lastProblem = { kind: 'gave-up-busy', at: Date.now(), source }
        return
      }
      this.retryTimer = setTimeout(() => void this.attempt(source), this.o.retryMs)
      return
    }
    this.pendingSince = undefined
    this.lastProblem = { kind: result === 'missing' ? 'task-not-found' : 'failed', at: Date.now(), source }
    this.o.log(result === 'missing'
      ? 'admin-wake: the wake task was not found (JARVIS_ADMIN_WAKE_SCHEDULE); the timer fallback stays'
      : 'admin-wake: the wake failed; the timer fallback stays')
  }
}

/** DSH's schedule run() answer, read loosely (the relay does not depend on dsh-schedule's types). */
export function wakeResultOf(answer: unknown): WakeResult {
  const code = (answer as { code?: unknown } | undefined)?.code
  if (code === 'schedule_execution_pending') return 'pending'
  if (code === 'schedule_not_found') return 'missing'
  if (typeof code === 'string') return 'failed'
  return answer === undefined || answer === null ? 'failed' : 'admitted'
}
