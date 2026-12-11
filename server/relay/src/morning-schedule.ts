/**
 * When the morning review runs on its own: a time, the days, the length, how it starts
 * (Dan asks and begins after 10 s, or only the room opens with a Start button), and on
 * which device. Kept in a small JSON file; run by the harness scheduler (scheduler.ts),
 * which survives restarts and never runs a morning twice.
 *
 * A stale briefing is worse than none: after downtime the scheduler offers the missed
 * morning once, and this skips it if it is more than 150 minutes late (07:30 -> until 10:00).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Scheduler, WEEKDAYS, localParts, nextSlot, parseTime, type Weekday } from './scheduler.ts'
import type { MorningChange } from './protocol.js'

export interface MorningSettings {
  time: string
  days: number[]
  length: number
  mode: 'speak' | 'quiet' | 'off'
  device: 'auto' | 'pc' | 'phone'
  /** Local LLM help: the review reads headline lines written ahead by the server's small model (local-help.ts). */
  localHelp: boolean
}

export const MORNING_DEFAULTS: MorningSettings = { time: '07:30', days: [1, 2, 3, 4, 5], length: 10, mode: 'speak', device: 'auto', localHelp: true }

/** How late a missed morning may still run. */
export const LATE_LIMIT_MS = 150 * 60_000
/** Talking to Dan this recently means the review is offered quietly instead of spoken. */
export const RECENT_MS = 5 * 60_000

export function checkChange(change: MorningChange): MorningChange {
  const out: MorningChange = {}
  if (change.time !== undefined) {
    if (parseTime(change.time) === undefined) throw new Error('The time must be HH:MM, e.g. 07:30.')
    const t = parseTime(change.time)!
    out.time = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`
  }
  if (change.days !== undefined) {
    if (!Array.isArray(change.days) || !change.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error('Days are 0 (Sunday) to 6 (Saturday).')
    out.days = [...new Set(change.days)].sort((a, b) => a - b)
  }
  if (change.length !== undefined) {
    if (![3, 5, 10].includes(change.length)) throw new Error('The length is 3, 5 or 10 minutes.')
    out.length = change.length
  }
  if (change.mode !== undefined) {
    if (!['speak', 'quiet', 'off'].includes(change.mode)) throw new Error('The mode is speak, quiet or off.')
    out.mode = change.mode
  }
  if (change.device !== undefined) {
    if (!['auto', 'pc', 'phone'].includes(change.device)) throw new Error('The device is auto, pc or phone.')
    out.device = change.device
  }
  if (change.localHelp !== undefined) {
    if (typeof change.localHelp !== 'boolean') throw new Error('Local LLM help is on or off.')
    out.localHelp = change.localHelp
  }
  return out
}

export class MorningSettingsStore {
  private value: MorningSettings
  private readonly file: string
  constructor(file: string) {
    this.file = file
    let saved: Partial<MorningSettings> = {}
    try { saved = JSON.parse(readFileSync(file, 'utf8')) as Partial<MorningSettings> } catch { /* first start */ }
    let clean: MorningChange = {}
    try { clean = checkChange(saved as MorningChange) } catch { clean = {} }
    this.value = { ...MORNING_DEFAULTS, ...clean } as MorningSettings
  }
  get(): MorningSettings { return { ...this.value, days: [...this.value.days] } }
  update(change: MorningChange): MorningSettings {
    this.value = { ...this.value, ...checkChange(change) } as MorningSettings
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.value, null, 2))
    renameSync(`${this.file}.tmp`, this.file)
    return this.get()
  }
}

/** "weekdays", "every day", "Mon, Wed, Sat". */
export function daysText(days: number[]): string {
  const d = [...days].sort((a, b) => a - b).join(',')
  if (d === '0,1,2,3,4,5,6') return 'every day'
  if (d === '1,2,3,4,5') return 'weekdays'
  if (d === '0,6') return 'weekends'
  if (d === '') return 'no days'
  return days.map(n => WEEKDAYS[n]!.slice(0, 3).replace(/^./, c => c.toUpperCase())).join(', ')
}

export function nextRun(settings: MorningSettings, zone: string, now: number): number | undefined {
  if (settings.mode === 'off' || settings.days.length === 0) return undefined
  let t = now
  for (let i = 0; i < 8; i++) {
    const at = nextSlot({ kind: 'daily', time: settings.time, timeZone: zone }, t)
    if (settings.days.includes(localParts(zone, at).weekday)) return at
    t = at
  }
  return undefined
}

export function scheduleText(settings: MorningSettings, zone: string, now: number): string {
  if (settings.mode === 'off') return 'The morning review is switched off.'
  const next = nextRun(settings, zone, now)
  const how = settings.mode === 'speak' ? 'Dan asks and begins after 10 seconds' : 'the room opens with the review ready, without speaking'
  const where = settings.device === 'auto' ? 'the PC, or the phone when the PC is off' : `the ${settings.device}`
  const when = next === undefined ? '' : ` Next: ${new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(next)}.`
  return `Morning review at ${settings.time} (${zone}), ${daysText(settings.days)}, ${settings.length} minutes; ${how}, on ${where}.${when}`
}

export interface MorningRunHost {
  /** Devices connected now. */
  connected(): Array<'pc' | 'phone'>
  /** When the user last spoke to Dan (ms), or 0. */
  lastUserTurn(): number
  /** Dan is in the middle of a turn. */
  busy(): boolean
  start(device: 'pc' | 'phone', length: number, opts: { ask?: boolean; quiet?: boolean }): Promise<{ ok: boolean; message: string }>
  log(message: string): void
}

/** What happens at the set time. Exported for tests. */
export async function runMorning(settings: MorningSettings, host: MorningRunHost, slot: number, now: number): Promise<string> {
  if (settings.mode === 'off') return 'off'
  if (now - slot > LATE_LIMIT_MS) { host.log('morning review: missed by more than 150 minutes; skipped'); return 'late' }
  const online = host.connected()
  const device = settings.device === 'auto' ? (online.includes('pc') ? 'pc' : online.includes('phone') ? 'phone' : undefined)
    : online.includes(settings.device) ? settings.device : undefined
  if (!device) { host.log('morning review: no device connected; skipped'); return 'no device' }
  // In the middle of something with Dan: offer it quietly instead of talking over it.
  const quiet = settings.mode === 'quiet' || host.busy() || now - host.lastUserTurn() < RECENT_MS
  const r = await host.start(device, settings.length, quiet ? { quiet: true } : { ask: true })
  if (!r.ok) throw new Error(r.message)
  host.log(`morning review: ${quiet ? 'offered' : 'started'} on the ${device}`)
  return quiet ? 'offered' : 'started'
}

export function registerMorningSchedule(
  ctx: Context, store: MorningSettingsStore, file: string, zone: () => string, host: MorningRunHost,
  changed: () => void, tickMs = 30_000,
): Scheduler {
  const scheduler = new Scheduler(file, Date.now, m => host.log(m))
  scheduler.add({
    id: 'morning-review',
    spec: () => ({ kind: 'daily', time: store.get().time, timeZone: zone() }),
    paused: () => store.get().mode === 'off',
    skipped: (date) => !store.get().days.includes(new Date(`${date}T12:00:00Z`).getUTCDay() as Weekday),
    run: async (slot) => { await runMorning(store.get(), host, slot, Date.now()) },
  })
  if (process.env.JARVIS_MORNING_SCHEDULE !== 'off') scheduler.start(tickMs)

  const result = {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  } as const
  ctx.tools.register(defineTool({
    name: 'morning_schedule',
    description: 'Show or change when the morning review runs on its own: time (HH:MM, the user\'s local time), days, length, '
      + 'mode (speak: Dan asks and begins; quiet: the room opens with the review ready; off), device (auto, pc, phone).',
    parameters: {
      time: { type: 'string', description: 'HH:MM, 24 h.' },
      days: { type: 'array', items: { type: 'integer' }, description: '0 = Sunday ... 6 = Saturday, e.g. [1,2,3,4,5] for weekdays.' },
      length: { type: 'integer', enum: [3, 5, 10], description: 'Minutes: 3, 5 or 10.' },
      mode: { type: 'string', enum: ['speak', 'quiet', 'off'] },
      device: { type: 'string', enum: ['auto', 'pc', 'phone'] },
    },
    output: { schema: result, render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }] },
    async execute(args) {
      const change: MorningChange = {}
      for (const k of ['time', 'days', 'length', 'mode', 'device'] as const) if (args[k] !== undefined) (change as Record<string, unknown>)[k] = args[k]
      try {
        if (Object.keys(change).length > 0) { store.update(change); changed() }
        return { ok: true, message: scheduleText(store.get(), zone(), Date.now()) }
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) }
      }
    },
  }))
  return scheduler
}
