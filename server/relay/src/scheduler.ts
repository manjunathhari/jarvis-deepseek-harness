/**
 * A small scheduler for the harness: run a task at a set local time every day or
 * every week, in the user's time zone, and survive restarts.
 *
 * - The last occurrence each task ran for is kept in a JSON file, written BEFORE the
 *   task starts, so a crash or restart in the middle never runs it twice.
 * - After downtime (the server was off or restarting at the set time), a task runs
 *   once at the next start for its latest missed occurrence only, never a backlog.
 * - A paused task, or a skipped day, uses up its occurrence without running, so
 *   resuming does not fire a stale run.
 * - Changing a task's time starts afresh from now (it does not fire at once just
 *   because the new time is earlier today).
 *
 * Why not DSH's own schedule service (dsh-schedule): it delivers a saved prompt into
 * a conversation, so every run would start an unprompted model turn in some session
 * (Dan's, or a new one) just to begin. Jeeves's run is code, not a prompt.
 *
 * No DSH imports, so it is unit-tested with a fake clock.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6 // 0 = Sunday
export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

export interface ScheduleSpec {
  kind: 'daily' | 'weekly'
  /** Local time, "HH:MM" (24 h). */
  time: string
  /** For weekly tasks. */
  weekday?: Weekday
  /** IANA time zone, e.g. Asia/Kolkata. */
  timeZone: string
}

export interface LocalParts { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: Weekday }

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
    })
    formatters.set(timeZone, f)
  }
  return f
}

export function validTimeZone(tz: string): boolean {
  try { formatter(tz); return true } catch { return false }
}

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** The wall-clock reading in a time zone at an instant. */
export function localParts(timeZone: string, ms: number): LocalParts {
  const parts: Record<string, string> = {}
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) parts[p.type] = p.value
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second),
    weekday: SHORT_DAYS.indexOf(parts.weekday ?? 'Sun') as Weekday,
  }
}

/** The instant a wall-clock time happens in a time zone (DST gaps resolve forwards). */
export function zonedTime(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const wanted = Date.UTC(year, month - 1, day, hour, minute)
  let guess = wanted
  for (let i = 0; i < 3; i++) {
    const p = localParts(timeZone, guess)
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
    if (seen === wanted) return guess
    guess += wanted - seen
  }
  return guess
}

/** "2026-12-06": the local date of an instant. */
export function localDate(timeZone: string, ms: number): string {
  const p = localParts(timeZone, ms)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

export function parseTime(time: string): { hour: number; minute: number } | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim())
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : undefined
}

/** "11:50" for "12:00" minus 10 minutes (wrapping past midnight). */
export function shiftTime(time: string, minutes: number): string {
  const t = parseTime(time)
  if (t === undefined) throw new Error(`bad time ${time}`)
  const total = ((t.hour * 60 + t.minute + minutes) % 1440 + 1440) % 1440
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** The latest occurrence of a schedule at or before `now` (searching back up to 8 days). */
export function latestSlot(spec: ScheduleSpec, now: number): number {
  const t = parseTime(spec.time)
  if (t === undefined) throw new Error(`bad time ${spec.time}`)
  const today = localParts(spec.timeZone, now)
  // Walk back day by day in local dates (noon UTC of each date avoids DST edges).
  const base = Date.UTC(today.year, today.month - 1, today.day, 12)
  for (let back = 0; back <= 8; back++) {
    const d = new Date(base - back * 86_400_000)
    const weekday = d.getUTCDay() as Weekday
    if (spec.kind === 'weekly' && weekday !== (spec.weekday ?? 0)) continue
    const at = zonedTime(spec.timeZone, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), t.hour, t.minute)
    if (at <= now) return at
  }
  throw new Error('no occurrence in the last 8 days')
}

/** The next occurrence strictly after `now`. */
export function nextSlot(spec: ScheduleSpec, now: number): number {
  const t = parseTime(spec.time)
  if (t === undefined) throw new Error(`bad time ${spec.time}`)
  const today = localParts(spec.timeZone, now)
  const base = Date.UTC(today.year, today.month - 1, today.day, 12)
  for (let ahead = 0; ahead <= 8; ahead++) {
    const d = new Date(base + ahead * 86_400_000)
    const weekday = d.getUTCDay() as Weekday
    if (spec.kind === 'weekly' && weekday !== (spec.weekday ?? 0)) continue
    const at = zonedTime(spec.timeZone, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), t.hour, t.minute)
    if (at > now) return at
  }
  throw new Error('no occurrence in the next 8 days')
}

export type SlotOutcome = 'ran' | 'failed' | 'skipped' | 'paused'

interface TaskState {
  /** Occurrence (epoch ms) last claimed: run, skipped or paused through. */
  slot?: number
  /** The spec the slot was computed with; a different spec starts afresh. */
  specKey?: string
  outcome?: SlotOutcome | 'running'
  at?: number
  note?: string
}

export interface Task {
  id: string
  spec: () => ScheduleSpec
  /** Runs for one occurrence. Errors are recorded, never retried for that occurrence. */
  run: (slot: number) => Promise<void>
  /** Paused: occurrences pass without running. */
  paused?: () => boolean
  /** A local date ("2026-12-07") to pass over without running. */
  skipped?: (date: string) => boolean
}

export interface TaskStatus { id: string; next: number; last?: { slot: number; outcome: string; at: number; note?: string } }

const specKey = (s: ScheduleSpec) => `${s.kind} ${s.time} ${s.weekday ?? ''} ${s.timeZone}`

export class Scheduler {
  private readonly tasks = new Map<string, Task>()
  private state: Record<string, TaskState> = {}
  private timer: NodeJS.Timeout | undefined
  private readonly running = new Set<string>()

  private readonly file: string
  private readonly now: () => number
  private readonly onError: (message: string) => void

  constructor(file: string, now: () => number = Date.now, onError: (message: string) => void = () => {}) {
    this.file = file
    this.now = now
    this.onError = onError
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, TaskState>
      if (raw && typeof raw === 'object') this.state = raw
    } catch { /* first start */ }
  }

  add(task: Task): void { this.tasks.set(task.id, task) }

  /** Check every task now, then every `everyMs`. */
  start(everyMs = 30_000): void {
    void this.tick()
    this.timer = setInterval(() => { void this.tick() }, everyMs)
    this.timer.unref()
  }

  stop(): void { if (this.timer !== undefined) clearInterval(this.timer) }

  isRunning(id: string): boolean { return this.running.has(id) }

  status(id: string): TaskStatus | undefined {
    const task = this.tasks.get(id)
    if (task === undefined) return undefined
    const s = this.state[id]
    return {
      id, next: nextSlot(task.spec(), this.now()),
      ...(s?.slot !== undefined && s.outcome !== undefined ? { last: { slot: s.slot, outcome: s.outcome, at: s.at ?? s.slot, ...(s.note ? { note: s.note } : {}) } } : {}),
    }
  }

  /**
   * Run whatever is due. Resolves when the runs it started have finished (tests await it;
   * the timer does not). A task already running is not started again.
   */
  async tick(): Promise<void> {
    const runs: Promise<void>[] = []
    for (const task of this.tasks.values()) {
      if (this.running.has(task.id)) continue
      let spec: ScheduleSpec
      let slot: number
      try {
        spec = task.spec()
        slot = latestSlot(spec, this.now())
      } catch (error) {
        this.onError(`schedule ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const s = this.state[task.id] ?? {}
      const key = specKey(spec)
      if (s.specKey !== key) {
        // First start, or the time changed: begin from now; the next occurrence is the first.
        this.state[task.id] = { ...s, slot, specKey: key }
        this.save()
        continue
      }
      if (s.slot !== undefined && slot <= s.slot) continue
      const date = localDate(spec.timeZone, slot)
      if (task.paused?.()) { this.claim(task.id, slot, 'paused'); continue }
      if (task.skipped?.(date)) { this.claim(task.id, slot, 'skipped', `skipped ${date}`); continue }
      // Claimed before it runs: a restart part-way through never runs this occurrence again.
      this.claim(task.id, slot, 'running')
      this.running.add(task.id)
      runs.push(task.run(slot).then(
        () => this.finish(task.id, slot, 'ran'),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          this.onError(`schedule ${task.id}: ${message}`)
          this.finish(task.id, slot, 'failed', message.slice(0, 300))
        },
      ).finally(() => this.running.delete(task.id)))
    }
    await Promise.all(runs)
  }

  /** Run a task now, outside its schedule (it does not use up the next occurrence). */
  async runNow(id: string): Promise<void> {
    const task = this.tasks.get(id)
    if (task === undefined) throw new Error(`no task ${id}`)
    if (this.running.has(id)) throw new Error('it is already running')
    this.running.add(id)
    try { await task.run(this.now()) } finally { this.running.delete(id) }
  }

  private claim(id: string, slot: number, outcome: TaskState['outcome'], note?: string): void {
    const s = this.state[id] ?? {}
    this.state[id] = { ...s, slot, outcome, at: this.now(), ...(note ? { note } : { note: undefined }) }
    this.save()
  }

  private finish(id: string, slot: number, outcome: SlotOutcome, note?: string): void {
    const s = this.state[id]
    if (s?.slot !== slot) return
    this.state[id] = { ...s, outcome, at: this.now(), ...(note ? { note } : {}) }
    this.save()
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.state, null, 2))
      renameSync(tmp, this.file)
    } catch (error) {
      this.onError(`could not save the schedule: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
