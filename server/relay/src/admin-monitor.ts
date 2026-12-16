/**
 * The admin monitor (docs/admin-monitor.md): what happened to the admin's run after the Admin
 * Queue wake (admin-wake.ts) woke it. Four steps for one job:
 *
 *   woken     the wake task's Run now was admitted for newly approved requests
 *   working   the admin worker session started a turn (tool calls counted live)
 *   answered  that turn ended and a new file is in Admin writes
 *   failed    the turn ended in an error, ended with no answer file, or never started
 *
 * Read-only: it listens to the worker session's events (turn/start, tool/call, turn/end) and
 * lists the Admin writes folder (names and times only). It never sends the session anything
 * and never reads a request or an answer. Ended jobs are kept by admin-jobs.ts (the Jobs tab).
 */
import { watch, type FSWatcher } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export type AdminJobState = 'woken' | 'working' | 'answered' | 'failed'

export interface AdminJob {
  /** Changes with every new job: the apps keep "seen" by it. */
  id: string
  state: AdminJobState
  /** A short name from the request file names (never their contents). */
  title: string
  files: string[]
  wokenAt: number
  startedAt?: number
  endedAt?: number
  /** Tool calls the admin made in this run. */
  steps: number
  lastTool?: string
  /** The newest file the run wrote in Admin writes (a name only). */
  answer?: string
  /** Why it failed, in a short plain line. */
  reason?: string
}

export interface AdminMonitorOptions {
  /** The Admin writes folder, where the admin leaves its answers. */
  answersDir: string
  /** Something about the job changed (the apps get a new rail frame). */
  onChange: () => void
  /** The job ended (answered or failed): one quiet chat line, a buzz on failure. */
  onEnd?: (job: AdminJob) => void
  log: (line: string) => void
  now?: () => number
  /** Woken, not started within this long while the admin was idle: failed (default 3 min). */
  startWithinMs?: number
  /** ...and while it was busy with another run (default 20 min). */
  busyStartWithinMs?: number
  /** After a turn ends, how long an answer file may still take to land (default 30 s). */
  answerGraceMs?: number
  /** For tests: the folder's files with their change times. */
  listFiles?: (dir: string) => Promise<Array<{ name: string; mtimeMs: number }>>
  /** For tests: no folder watch. */
  watch?: boolean
}

const MAX_TITLE = 80
const MAX_REASON = 200
const MAX_NAME = 160

/** "2026-12-15-wake-test.md" -> "Wake test": the date and the extension go, dashes become spaces. */
export function titleOf(files: readonly string[]): string {
  if (files.length === 0) return 'Admin request'
  const one = (f: string) => {
    const base = f.replace(/\.md$/i, '').replace(/^\d{4}-\d{2}-\d{2}[-_ ]*/, '').replace(/^\d{2}[-:]?\d{2}[-_ ]+/, '')
    const words = base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
    return words === '' ? 'Admin request' : words[0]!.toUpperCase() + words.slice(1)
  }
  const first = one(files[0]!)
  const t = files.length > 1 ? `${first} +${files.length - 1}` : first
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE - 1)}…` : t
}

/** A tool name as the apps may show it, or undefined. */
export function toolName(name: unknown): string | undefined {
  return typeof name === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? name : undefined
}

/** A file in Admin writes that counts as an answer: no dotfiles, editor leftovers or folders' indexes. */
export function isAnswerFile(name: string): boolean {
  return name.length <= MAX_NAME && !name.startsWith('.') && !name.endsWith('~') && !name.endsWith('.tmp')
    && !name.startsWith('admin-queue-answered-requests-')
}

/** One short plain line from a turn's end reason. */
export function failureOf(reason: unknown): string | undefined {
  const r = reason as { kind?: unknown; error?: { message?: unknown } } | undefined
  if (r === undefined || r === null || r.kind === 'completed' || r.kind === 'max-tokens' || r.kind === 'blocked') return undefined
  if (r.kind === 'aborted') return 'the run was stopped before it finished'
  if (r.kind === 'error') {
    const m = typeof r.error?.message === 'string' ? r.error.message.replace(/\s+/g, ' ').trim() : ''
    const line = m === '' ? 'the run ended in an error' : `the run ended in an error: ${m}`
    return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line
  }
  return undefined
}

async function listFolder(dir: string): Promise<Array<{ name: string; mtimeMs: number }>> {
  const out: Array<{ name: string; mtimeMs: number }> = []
  let names: string[]
  try { names = await readdir(dir) } catch { return out }
  for (const name of names) {
    if (!isAnswerFile(name)) continue
    try {
      const s = await stat(join(dir, name))
      if (s.isFile()) out.push({ name, mtimeMs: s.mtimeMs })
    } catch { /* gone meanwhile */ }
  }
  return out
}

export class AdminMonitor {
  private readonly o: Required<Omit<AdminMonitorOptions, 'onEnd' | 'listFiles' | 'watch'>> & Pick<AdminMonitorOptions, 'onEnd'>
  private readonly list: (dir: string) => Promise<Array<{ name: string; mtimeMs: number }>>
  private readonly watching: boolean
  /** The admin worker session (the wake task's target), once known. */
  private session: string | undefined
  /** The worker's turn in progress, if any. */
  private inTurn: number | undefined
  /** When that turn started, and its tool calls so far (a job can take over a turn already going). */
  private turnStartedAt: number | undefined
  private turnSteps = 0
  private turnLastTool: string | undefined
  private current: AdminJob | undefined
  /** The job's own turn, and a turn it must wait out (the admin was busy when woken). */
  private jobTurn: number | undefined
  private after: number | undefined
  /** Files in Admin writes when the job was woken, with their times. */
  private baseline = new Map<string, number>()
  private baselineReady: Promise<void> = Promise.resolve()
  private waitingFiles: string[] = []
  /** Woken again while the job's run was still going: the next job's files. */
  private queued: string[] | undefined
  private startTimer: NodeJS.Timeout | undefined
  private graceTimer: NodeJS.Timeout | undefined
  private scanTimer: NodeJS.Timeout | undefined
  private watcher: FSWatcher | undefined
  private seq = 0
  private stopped = false

  constructor(options: AdminMonitorOptions) {
    this.o = {
      answersDir: options.answersDir,
      onChange: options.onChange,
      onEnd: options.onEnd,
      log: options.log,
      now: options.now ?? Date.now,
      startWithinMs: options.startWithinMs ?? 3 * 60_000,
      busyStartWithinMs: options.busyStartWithinMs ?? 20 * 60_000,
      answerGraceMs: options.answerGraceMs ?? 30_000,
    }
    this.list = options.listFiles ?? listFolder
    this.watching = options.watch !== false
  }

  /** The wake task's target session: the one whose events count. */
  setSession(id: string | undefined): void {
    if (id === this.session) return
    this.session = id
    this.inTurn = undefined
    this.turnStartedAt = undefined
    if (id !== undefined) this.o.log(`admin-monitor: following the admin session ${id}`)
  }

  get sessionId(): string | undefined { return this.session }

  /** The job now, or the last one (undefined until the first wake since start). */
  get job(): AdminJob | undefined { return this.current === undefined ? undefined : { ...this.current, files: [...this.current.files] } }

  /** Approved requests still waiting for their wake (the admin is busy). */
  get waiting(): number { return this.waitingFiles.length }

  /**
   * A wake was admitted for these files. askedAt = when the wake was asked for: DSH can start the
   * admin's run before its run() call answers, so a turn that began at or after askedAt is this
   * wake's own run, not a busy one to wait out (15 Dec: the shield stayed on "woken" for a run
   * that was already working).
   */
  woke(files: readonly string[], askedAt?: number): void {
    if (this.stopped) return
    const now = this.o.now()
    const j = this.current
    // Not started yet: the new files join it (one wake, one run).
    if (j !== undefined && j.state === 'woken') {
      j.files = [...new Set([...j.files, ...files])]
      j.title = titleOf(j.files)
      this.waitingFiles = this.waitingFiles.filter(f => !files.includes(f))
      this.o.onChange()
      return
    }
    // Still running: these wait for it to end, then start as the next job (DSH runs them next).
    if (j !== undefined && j.state === 'working' && j.endedAt === undefined) {
      this.queued = [...new Set([...(this.queued ?? []), ...files])]
      this.held(files)
      return
    }
    // A run still settling (its answer grace): it ends now, with what is there.
    if (j !== undefined && j.state === 'working') this.finishNow(false)
    this.clearTimers()
    this.current = { id: `aj-${now.toString(36)}-${++this.seq}`, state: 'woken', title: titleOf(files), files: [...files], wokenAt: now, steps: 0 }
    this.jobTurn = undefined
    const ours = askedAt !== undefined && this.inTurn !== undefined && this.turnStartedAt !== undefined && this.turnStartedAt >= askedAt
    this.after = ours ? undefined : this.inTurn
    this.waitingFiles = this.waitingFiles.filter(f => !files.includes(f))
    this.baselineReady = this.list(this.o.answersDir).then(
      (all) => { this.baseline = new Map(all.map(f => [f.name, f.mtimeMs])) },
      () => { this.baseline = new Map() },
    )
    const within = this.after === undefined ? this.o.startWithinMs : this.o.busyStartWithinMs
    const id = this.current.id
    this.startTimer = setTimeout(() => {
      if (this.current?.id !== id || this.current.state !== 'woken') return
      this.end('failed', 'the admin did not start a run (look in the admin chat)')
    }, within)
    this.startTimer.unref?.()
    this.o.log(`admin-monitor: woken for ${files.length} request${files.length === 1 ? '' : 's'}${ours ? ' (its run has already started)' : this.after === undefined ? '' : ' (the admin is busy; it runs next)'}`)
    if (ours) {
      const j = this.current
      this.startJob(j, this.inTurn, this.turnStartedAt)
      j.steps = this.turnSteps
      if (this.turnLastTool !== undefined) j.lastTool = this.turnLastTool
      if (j.steps > 0) this.scanSoon()
    }
    this.o.onChange()
  }

  /** Approved files whose wake DSH holds back for now (the admin is busy). */
  held(files: readonly string[]): void {
    const before = this.waitingFiles.length
    this.waitingFiles = [...new Set([...this.waitingFiles, ...files])]
    if (this.waitingFiles.length !== before) this.o.onChange()
  }

  /** One event of any session; only the admin worker's count. */
  sessionEvent(sessionId: string, event: { type: string; data?: unknown }): void {
    if (this.stopped || this.session === undefined || sessionId !== this.session) return
    const data = (event.data ?? {}) as { turn?: unknown; name?: unknown; reason?: unknown }
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    const j = this.current
    switch (event.type) {
      case 'turn/start': {
        // The next run began while the last one still waited for its answer file: it ends with
        // what is there, and the queued wake's job takes this turn.
        if (j !== undefined && j.state === 'working' && j.endedAt !== undefined) this.finishNow()
        this.inTurn = turn ?? -1
        this.turnStartedAt = this.o.now()
        this.turnSteps = 0
        this.turnLastTool = undefined
        const k = this.current
        if (k === undefined || k.state !== 'woken') return
        this.startJob(k, turn)
        return
      }
      case 'tool/call': {
        if (this.inTurn !== undefined && (turn === undefined || turn === this.inTurn)) {
          this.turnSteps++
          this.turnLastTool = toolName(data.name) ?? this.turnLastTool
        }
        if (j === undefined || j.state !== 'working' || (turn !== undefined && this.jobTurn !== undefined && turn !== this.jobTurn)) return
        j.steps++
        const name = toolName(data.name)
        if (name !== undefined) j.lastTool = name
        this.scanSoon()
        this.o.onChange()
        return
      }
      case 'turn/end': {
        this.inTurn = undefined
        this.turnStartedAt = undefined
        // The busy run the job waited out ended: the next turn is the job's.
        if (j !== undefined && j.state === 'woken' && this.after !== undefined && (turn === undefined || turn <= this.after)) { this.after = undefined; return }
        if (j === undefined || j.state !== 'working' || (turn !== undefined && this.jobTurn !== undefined && turn !== this.jobTurn)) return
        j.endedAt = this.o.now()
        const failed = failureOf(data.reason)
        if (failed !== undefined) { this.end('failed', failed); return }
        void this.settle()
        return
      }
      default:
    }
  }

  /** What Dan's admin_status tool says. */
  status(): { following: boolean; job?: AdminJob; waiting: number } {
    return { following: this.session !== undefined, ...(this.current === undefined ? {} : { job: this.job }), waiting: this.waiting }
  }

  stop(): void {
    this.stopped = true
    this.clearTimers()
    this.stopWatch()
  }

  private startJob(j: AdminJob, turn: number | undefined, startedAt?: number): void {
    if (this.after !== undefined && turn !== undefined && turn <= this.after) return
    clearTimeout(this.startTimer)
    this.startTimer = undefined
    j.state = 'working'
    j.startedAt = startedAt ?? this.o.now()
    this.jobTurn = turn
    this.after = undefined
    this.startWatch()
    this.o.onChange()
  }

  /** A run whose turn already ended stops waiting for its answer file: it ends with what it has. */
  private finishNow(next = true): void {
    const j = this.current
    if (j === undefined || j.state !== 'working') return
    if (j.answer !== undefined) this.end('answered', undefined, next)
    else this.end('failed', 'the run finished with no answer file in Admin writes', next)
  }

  /** The newest file the run made or changed in Admin writes, if any. */
  private async findAnswer(): Promise<string | undefined> {
    const j = this.current
    if (j === undefined) return undefined
    await this.baselineReady
    const all = await this.list(this.o.answersDir).catch(() => [])
    const fresh = all.filter(f => f.mtimeMs >= j.wokenAt - 2_000 && this.baseline.get(f.name) !== f.mtimeMs)
    fresh.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return fresh[0]?.name
  }

  /** While working: look for the answer after a burst of activity (the card shows it early). */
  private scanSoon(): void {
    if (this.scanTimer !== undefined) return
    this.scanTimer = setTimeout(() => {
      this.scanTimer = undefined
      const j = this.current
      if (j === undefined || j.state !== 'working') return
      void this.findAnswer().then((name) => {
        if (name !== undefined && this.current === j && j.state === 'working' && j.answer !== name) { j.answer = name; this.o.onChange() }
      })
    }, 1_000)
    this.scanTimer.unref?.()
  }

  /** The turn ended well: answered once a file is there, failed if none comes within the grace. */
  private async settle(): Promise<void> {
    const j = this.current
    if (j === undefined) return
    const name = await this.findAnswer()
    if (this.current !== j || (j.state !== 'working')) return
    if (name !== undefined) { j.answer = name; this.end('answered'); return }
    clearTimeout(this.graceTimer)
    const deadline = this.o.now() + this.o.answerGraceMs
    const again = (): void => {
      this.graceTimer = setTimeout(() => {
        void this.findAnswer().then((found) => {
          if (this.current !== j || j.state !== 'working') return
          if (found !== undefined) { j.answer = found; this.end('answered'); return }
          if (this.o.now() >= deadline) { this.end('failed', 'the run finished with no answer file in Admin writes'); return }
          again()
        })
      }, Math.min(5_000, this.o.answerGraceMs))
      this.graceTimer.unref?.()
    }
    again()
  }

  private end(state: 'answered' | 'failed', reason?: string, next = true): void {
    const j = this.current
    if (j === undefined) return
    j.state = state
    j.endedAt ??= this.o.now()
    if (reason !== undefined) j.reason = reason
    this.clearTimers()
    this.stopWatch()
    const took = Math.round((j.endedAt - (j.startedAt ?? j.wokenAt)) / 1000)
    this.o.log(`admin-monitor: ${state} after ${took} s, ${j.steps} tool call${j.steps === 1 ? '' : 's'}${state === 'failed' && reason ? ` (${reason})` : ''}`)
    this.o.onChange()
    try { this.o.onEnd?.({ ...j, files: [...j.files] }) } catch (error) { this.o.log(`admin-monitor: end note failed (${String(error)})`) }
    // Woken again during the run: that wake's run is next.
    const q = this.queued
    this.queued = undefined
    if (next && q !== undefined && q.length > 0 && !this.stopped) this.woke(q)
  }

  private startWatch(): void {
    if (!this.watching || this.watcher !== undefined) return
    try {
      this.watcher = watch(this.o.answersDir, () => this.scanSoon())
      this.watcher.on('error', () => this.stopWatch())
    } catch { /* no folder yet: the scan at the end still looks */ }
  }

  private stopWatch(): void {
    try { this.watcher?.close() } catch { /* closed */ }
    this.watcher = undefined
  }

  private clearTimers(): void {
    clearTimeout(this.startTimer); this.startTimer = undefined
    clearTimeout(this.graceTimer); this.graceTimer = undefined
    clearTimeout(this.scanTimer); this.scanTimer = undefined
  }
}

/** The job as the apps' rail carries it (rail.ts): names, times and counts only. */
export interface AdminRail {
  id: string
  state: AdminJobState
  title: string
  wokenAt: number
  startedAt?: number
  endedAt?: number
  steps: number
  lastTool?: string
  answer?: string
  reason?: string
  /** Approved requests waiting for the admin to be free. */
  waiting: number
  /** Past jobs kept on the server (admin-jobs.ts), for the Jobs tab's count. */
  kept?: number
}

export function adminRail(job: AdminJob | undefined, waiting: number, kept?: number): AdminRail | undefined {
  if (job === undefined) return undefined
  return {
    id: job.id, state: job.state, title: job.title, wokenAt: job.wokenAt,
    ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
    ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
    steps: Math.min(job.steps, 9999),
    ...(job.lastTool === undefined ? {} : { lastTool: job.lastTool }),
    ...(job.answer === undefined ? {} : { answer: job.answer }),
    ...(job.reason === undefined ? {} : { reason: job.reason }),
    waiting: Math.min(waiting, 99),
    ...(kept === undefined ? {} : { kept: Math.max(0, Math.min(kept, 999)) }),
  }
}

/** "1:40" from milliseconds. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** What admin_status tells Dan: one short paragraph of facts. */
export function adminStatusText(s: { following: boolean; job?: AdminJob; waiting: number }, now: number, timeOf: (ms: number) => string): string {
  const waiting = s.waiting > 0 ? ` ${s.waiting} more approved request${s.waiting === 1 ? '' : 's'} wait${s.waiting === 1 ? 's' : ''} for the admin to be free.` : ''
  const j = s.job
  if (j === undefined) {
    return `${s.following ? 'No admin job since the server last restarted.' : 'The admin monitor does not know the admin session yet.'}${waiting}`
  }
  const files = `Request${j.files.length === 1 ? '' : 's'}: ${j.files.join(', ')}.`
  const steps = `${j.steps} tool call${j.steps === 1 ? '' : 's'}${j.lastTool ? ` (last: ${j.lastTool})` : ''}`
  switch (j.state) {
    case 'woken':
      return `The admin was woken at ${timeOf(j.wokenAt)} for "${j.title}" and has not started yet (${clock(now - j.wokenAt)} ago). ${files}${waiting}`
    case 'working':
      return `The admin is working on "${j.title}": started ${timeOf(j.startedAt ?? j.wokenAt)}, running ${clock(now - (j.startedAt ?? j.wokenAt))}, ${steps}.${j.answer ? ` It has written ${j.answer} in Admin writes so far.` : ''} ${files}${waiting}`
    case 'answered':
      return `The admin answered "${j.title}" at ${timeOf(j.endedAt ?? now)} after ${clock((j.endedAt ?? now) - (j.startedAt ?? j.wokenAt))}, ${steps}. The answer is ${j.answer} in Admin writes; read it with the documents tools before telling the user what it says. ${files}${waiting}`
    case 'failed':
      return `The admin's run for "${j.title}" failed at ${timeOf(j.endedAt ?? now)}: ${j.reason ?? 'no reason given'}. ${steps}. ${files}${waiting}`
  }
}
