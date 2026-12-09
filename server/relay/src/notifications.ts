/**
 * Phone notifications (docs/notifications.md): the short list of things worth a buzz on the
 * phone — an approval card waiting, Alfred needing the user, Jeeves's brief, a helper with a
 * result, a new fatal error class. One short Android notification each, never the same thing
 * twice.
 *
 * - One JSON file on the server: the keys already told (so a reconnect, a restart or a repeated
 *   event does not say it again) and what is still waiting for a phone.
 * - Quiet hours are the reminder settings' own (Settings > Reminders). A notification waits for
 *   the end of them unless it is urgent. Nothing here is urgent by design: an approval that
 *   expires unanswered is reported as "nobody said yes" in the morning, not buzzed at 3am.
 * - The relay sends a `notify` frame to connected phones; with none connected the record stays
 *   queued and goes out at the next connection.
 * - Kept free of DSH imports (it borrows the reminder module's quiet-hours rule) so the tests
 *   run it directly.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { inQuiet, quietEnd } from './reminders.ts'

export const NOTIFY_KINDS = ['approval', 'alfred', 'jeeves', 'helper', 'error'] as const
export type NotifyKind = typeof NOTIFY_KINDS[number]

/** At most ten short lines, as Android shows them in one expanded notification. */
export const MAX_LINES = 10
export const MAX_LINE = 300
export const MAX_TITLE = 60
/** A key already told is not told again for this long. */
export const SENT_KEEP_MS = 7 * 86_400_000
/** Waiting notifications older than this are dropped rather than delivered as a stale burst. */
export const KEEP_QUEUE_MS = 3 * 86_400_000
export const MAX_QUEUE = 50

export interface NotifyInput {
  kind: NotifyKind
  /** The notification's bold line, e.g. "Dan is waiting for your yes". */
  title: string
  /** One to ten plain lines; the first is what Android shows closed. */
  lines: string[]
  /**
   * What this is, in a form that repeats exactly: "approval:<id>", "alfred:j12:question".
   * The same key is only ever sent once, however often the event fires.
   */
  key: string
  /** Go through quiet hours. Nothing uses it today; an approval is not urgent enough to wake anyone. */
  urgent?: boolean
  /** When it happened (epoch ms); defaults to the clock. */
  at?: number
}

export interface NotifyRecord {
  id: string
  kind: NotifyKind
  title: string
  lines: string[]
  at: number
  urgent: boolean
  key: string
}

interface NotifyFile {
  version: 1
  /** key → the time it was told, so the same thing is not told twice. */
  sent: Record<string, number>
  /** Waiting for a phone: held by quiet hours, or no phone was connected. */
  queue: NotifyRecord[]
}

export interface NotifyHost {
  /** notifications.json in the relay's own directory. */
  file: string
  /** The user's IANA time zone, for quiet hours. */
  zone: () => string
  /** The reminder settings' quiet hours (start inclusive, end exclusive; equal means off). */
  quiet: () => { quietStart: string; quietEnd: string }
  /** JARVIS_NOTIFICATIONS=0 turns the whole thing off; nothing is chosen or kept. */
  off?: boolean
  now?: () => number
  log?: (message: string) => void
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Plain one-line text: no newlines, no runs of spaces, at most `max` characters. */
export function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

/** A title and its lines as Android will show them, or undefined when there is nothing to say. */
export function clean(input: NotifyInput): { title: string; lines: string[] } | undefined {
  const title = cleanLine(input.title, MAX_TITLE)
  const lines = (Array.isArray(input.lines) ? input.lines : [])
    .map(line => cleanLine(line, MAX_LINE))
    .filter(line => line !== '')
    .slice(0, MAX_LINES)
  if (title === '' || lines.length === 0) return undefined
  return { title, lines }
}

/**
 * The queue of phone notifications: dedupe by key, hold in quiet hours, keep until a phone takes
 * it. No timers of its own; the relay calls `flush` when a phone connects and on its clock.
 */
export class NotificationCenter {
  private data: NotifyFile
  private readonly host: NotifyHost

  constructor(host: NotifyHost) {
    this.host = host
    this.data = this.read()
  }

  private now(): number {
    return this.host.now?.() ?? Date.now()
  }

  private read(): NotifyFile {
    const empty: NotifyFile = { version: 1, sent: {}, queue: [] }
    let raw: string
    try {
      raw = readFileSync(this.host.file, 'utf8')
    } catch {
      return empty
    }
    try {
      const parsed = JSON.parse(raw) as Partial<NotifyFile>
      const sent: Record<string, number> = {}
      for (const [key, at] of Object.entries(parsed.sent ?? {})) {
        if (typeof at === 'number' && Number.isFinite(at)) sent[key] = at
      }
      const queue = (Array.isArray(parsed.queue) ? parsed.queue : []).filter((r): r is NotifyRecord => (
        typeof r === 'object' && r !== null
        && typeof r.id === 'string' && typeof r.key === 'string' && typeof r.title === 'string'
        && Array.isArray(r.lines) && r.lines.every(l => typeof l === 'string')
        && typeof r.at === 'number' && typeof r.urgent === 'boolean'
        && (NOTIFY_KINDS as readonly string[]).includes(r.kind)
      ))
      return { version: 1, sent, queue }
    } catch (error) {
      this.host.log?.(`notifications: ${this.host.file} is not JSON (${errorText(error)}); starting again`)
      return empty
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.host.file), { recursive: true })
      const temp = `${this.host.file}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8')
      renameSync(temp, this.host.file)
    } catch (error) {
      this.host.log?.(`notifications: cannot save ${this.host.file}: ${errorText(error)}`)
    }
  }

  /** Forget old keys and stale waiting notifications. */
  private trim(now: number): void {
    for (const [key, at] of Object.entries(this.data.sent)) {
      if (now - at > SENT_KEEP_MS) delete this.data.sent[key]
    }
    this.data.queue = this.data.queue.filter(r => now - r.at <= KEEP_QUEUE_MS)
    if (this.data.queue.length > MAX_QUEUE) this.data.queue = this.data.queue.slice(-MAX_QUEUE)
  }

  /**
   * A thing worth telling the phone about. Returns the record when it is new (it may be held),
   * or undefined when the same key was already told or the text is empty.
   */
  post(input: NotifyInput): NotifyRecord | undefined {
    if (this.host.off === true) return undefined
    const body = clean(input)
    if (body === undefined) return undefined
    const key = cleanLine(input.key, 200)
    if (key === '') return undefined
    const now = this.now()
    this.trim(now)
    if (this.data.sent[key] !== undefined) return undefined
    const record: NotifyRecord = {
      id: randomUUID(),
      kind: input.kind,
      title: body.title,
      lines: body.lines,
      at: input.at ?? now,
      urgent: input.urgent === true,
      key,
    }
    this.data.sent[key] = now
    this.data.queue.push(record)
    this.save()
    this.host.log?.(`notifications: ${record.kind} queued (${key})`)
    return record
  }

  /** Records that may go now: quiet hours are over, or it is urgent. Oldest first. */
  due(now = this.now()): NotifyRecord[] {
    const quiet = this.host.quiet()
    const zone = this.host.zone()
    let held = false
    try {
      held = inQuiet(quiet, zone, now)
    } catch {
      held = false
    }
    return this.data.queue
      .filter(r => r.urgent || !held)
      .sort((a, b) => a.at - b.at)
  }

  /** Waiting records that quiet hours are holding, for a status line. */
  held(now = this.now()): number {
    try {
      if (!inQuiet(this.host.quiet(), this.host.zone(), now)) return 0
    } catch {
      return 0
    }
    return this.data.queue.length
  }

  /** When quiet hours end (epoch ms), for the log line; `now` itself when they are off. */
  quietEndsAt(now = this.now()): number {
    try {
      return quietEnd(this.host.quiet(), this.host.zone(), now)
    } catch {
      return now
    }
  }

  /**
   * Hand every record that may go now to `send` (true when a phone took it). Delivered records
   * leave the queue; the rest stay for the next phone connection or clock tick.
   */
  flush(send: (record: NotifyRecord) => boolean, now = this.now()): number {
    let sent = 0
    for (const record of this.due(now)) {
      let took = false
      try {
        took = send(record)
      } catch (error) {
        this.host.log?.(`notifications: send failed: ${errorText(error)}`)
        took = false
      }
      if (!took) continue
      this.data.queue = this.data.queue.filter(r => r.id !== record.id)
      sent += 1
    }
    if (sent > 0) this.save()
    return sent
  }

  /** Everything still waiting, oldest first (for tests and the health line). */
  pending(): NotifyRecord[] {
    return [...this.data.queue].sort((a, b) => a.at - b.at)
  }

  /** Whether this key was ever told (for tests). */
  wasTold(key: string): boolean {
    return this.data.sent[key] !== undefined
  }
}
