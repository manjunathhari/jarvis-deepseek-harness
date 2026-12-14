/**
 * voice_listen: Dan's spoken sleep and wake (docs/voice-sleep.md).
 *
 * Sleep lives in the app, never here: while a device is asleep its app sends no audio and opens
 * no turn, and the microphone button wakes it with no network at all. The app tells the relay
 * every change (`voice.state`), so health can say "phone asleep since 19:20", and Dan can ask a
 * device to sleep or wake (`voice.listen`) when Manj asks him in words (typed, or said before
 * the app caught the phrase itself).
 *
 * What the relay keeps is one record per device, in memory: a relay restart forgets it, and the
 * app sends it again when its link comes back. An app restart always comes back awake, and says so.
 *
 * Kept free of DSH imports (except defineTool/Context, inside registerVoiceListenTool) so the
 * tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Who put the device to sleep or woke it. */
export const LISTEN_BY = ['phrase', 'wake-phrase', 'button', 'dan', 'timer', 'start', 'voice-off'] as const
export type ListenBy = typeof LISTEN_BY[number]

/** The longest timed sleep (12 hours). A plain "sleep" has no end: until woken or the app restarts. */
export const MAX_SLEEP_MINUTES = 720

/** What a device last said about its listening (the voice.state frame, checked). */
export interface ListenReport {
  asleep: boolean
  /** Voice (hands-free listening) on this device at all. Off means not listening, but not asleep either. */
  voice: 'on' | 'off'
  since?: number
  until?: number
  by?: ListenBy
  requestId?: string
}

export interface ListenRecord extends ListenReport {
  device: string
  phone: boolean
  /** When the relay heard it. */
  at: number
  /** The device's link is up now. */
  online: boolean
}

function hhmm(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone }).format(ms)
  } catch {
    return new Date(ms).toISOString().slice(11, 16) + ' UTC'
  }
}

const BY_TEXT: Record<ListenBy, string> = {
  phrase: 'when Manj said so',
  'wake-phrase': 'when Manj said "wake up Dan"',
  button: 'by the microphone button',
  dan: 'by Dan',
  timer: 'when the timed sleep ended',
  start: 'when the app started',
  'voice-off': 'voice switched off',
}

/** One device's line, e.g. "phone: asleep since 19:20, until 19:30 (when Manj said so)". */
export function describeRecord(r: ListenRecord, timeZone: string): string {
  const name = r.phone ? 'phone' : r.device
  const off = r.online ? '' : ' (its link is down now; this is what it last said)'
  if (r.voice === 'off') return `${name}: voice off (not listening at all)${off}`
  if (r.asleep) {
    const since = r.since === undefined ? '' : ` since ${hhmm(r.since, timeZone)}`
    const until = r.until === undefined ? ', until woken' : `, until ${hhmm(r.until, timeZone)}`
    return `${name}: asleep${since}${until}${r.by ? ` (${BY_TEXT[r.by]})` : ''}${off}`
  }
  return `${name}: listening${r.by === 'start' ? '' : r.since === undefined ? '' : ` since ${hhmm(r.since, timeZone)}`}${off}`
}

/** The listening records of every device the relay has heard from since it started. */
export class ListenBook {
  private readonly records = new Map<string, ListenRecord>()
  private readonly timeZone: string

  constructor(timeZone = 'Asia/Kolkata') { this.timeZone = timeZone }

  take(device: string, phone: boolean, report: ListenReport, now: number): ListenRecord {
    const rec: ListenRecord = { ...report, device, phone, at: now, online: true }
    delete rec.requestId
    this.records.set(device, rec)
    return rec
  }

  /** The device's link went down: keep its last word, marked as such. */
  offline(device: string): void {
    const r = this.records.get(device)
    if (r !== undefined) r.online = false
  }

  get(device: string): ListenRecord | undefined { return this.records.get(device) }

  all(): ListenRecord[] {
    // The phone first: it is the device this was built for.
    return [...this.records.values()].sort((a, b) => Number(b.phone) - Number(a.phone) || a.device.localeCompare(b.device))
  }

  /** Health's line: "phone asleep since 19:20, until woken"; undefined when no device has said anything yet. */
  line(): string | undefined {
    const all = this.all()
    if (all.length === 0) return undefined
    return all.map(r => describeRecord(r, this.timeZone)).join('; ')
  }

  describe(r: ListenRecord): string { return describeRecord(r, this.timeZone) }
}

/** A voice.state frame's fields, checked. Throws a short reason on a bad shape. */
export function parseListenReport(f: Record<string, unknown>): ListenReport {
  if (typeof f.asleep !== 'boolean') throw new Error('voice.state needs asleep: true or false')
  if (f.voice !== 'on' && f.voice !== 'off') throw new Error('voice.state needs voice: on or off')
  const time = (v: unknown, name: string): number | undefined => {
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`voice.state ${name} must be a time in ms`)
    return v
  }
  const out: ListenReport = { asleep: f.asleep, voice: f.voice }
  const since = time(f.since, 'since')
  const until = time(f.until, 'until')
  if (since !== undefined) out.since = since
  if (until !== undefined) out.until = until
  if (f.by !== undefined) {
    if (typeof f.by !== 'string' || !(LISTEN_BY as readonly string[]).includes(f.by)) throw new Error(`voice.state by must be one of ${LISTEN_BY.join(', ')}`)
    out.by = f.by as ListenBy
  }
  if (f.requestId !== undefined) {
    if (typeof f.requestId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(f.requestId)) throw new Error('voice.state requestId is not an id')
    out.requestId = f.requestId
  }
  return out
}

export const VOICE_LISTEN_RULES = `Sleep and wake (voice_listen): when Manj asks you to sleep, go to sleep, mute, or stop listening (optionally for a time, e.g. "for ten minutes"), call voice_listen with action sleep (and minutes); when he asks you to wake up or listen again, call it with action wake; for "are you listening?" or "are you asleep?" use status. The phone usually catches the spoken words itself and goes to sleep at once without asking you; you are called for typed requests and for anything it missed. While asleep the device sends no sound at all, so you cannot hear Manj; he wakes you by tapping the microphone button, by typing, or on the phone by saying "wake up Dan" (a small detector on the phone itself hears only that phrase, when Manj has it on in Settings). After sleep or wake, reply with ONE short line only (e.g. "Very good. Tap the microphone when you need me." or "I'm listening."): the device does not add a line of its own when you did it. Never claim to be asleep or awake unless the tool said so.`

export interface ListenTarget {
  /** The device's name in the relay (mypc, phone...). */
  name: string
  phone: boolean
  /** Sends voice.listen; resolves with the device's voice.state answer, or undefined on no answer in time. */
  ask(action: 'sleep' | 'wake', minutes: number | undefined): Promise<ListenReport | undefined>
}

export interface VoiceListenHost {
  book: ListenBook
  /** The device to act on: the one named, else the one asking, else the phone, else the PC; undefined when none is connected. */
  target(device: 'phone' | 'pc' | undefined): ListenTarget | undefined
}

/** Minutes from the tool's argument: a whole number 1-720, or undefined for "until woken". */
export function sleepMinutes(v: unknown): number | undefined | 'bad' {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) return 'bad'
  const m = Math.round(v)
  if (m < 1 || m > MAX_SLEEP_MINUTES) return 'bad'
  return m
}

export async function runVoiceListen(host: VoiceListenHost, args: { action?: unknown; minutes?: unknown; device?: unknown }): Promise<{ ok: boolean; message: string }> {
  const action = args?.action
  if (action !== 'sleep' && action !== 'wake' && action !== 'status') return { ok: false, message: 'action must be sleep, wake or status.' }
  const device = args?.device === 'phone' || args?.device === 'pc' ? args.device : undefined
  if (action === 'status') {
    const all = host.book.all().filter(r => device === undefined || (device === 'phone') === r.phone)
    if (all.length === 0) return { ok: true, message: device ? `The ${device} has not reported its listening since the relay started (not connected, or an older app).` : 'No device has reported its listening since the relay started (none connected, or an older app).' }
    return { ok: true, message: all.map(r => host.book.describe(r)).join('\n') }
  }
  const minutes = action === 'sleep' ? sleepMinutes(args?.minutes) : undefined
  if (minutes === 'bad') return { ok: false, message: `minutes must be a whole number from 1 to ${MAX_SLEEP_MINUTES}, or left out for "until woken".` }
  const t = host.target(device)
  if (t === undefined) return { ok: false, message: device ? `The ${device} is not connected, so there is nothing to put to sleep or wake.` : 'No device is connected, so there is nothing to put to sleep or wake.' }
  const answer = await t.ask(action, minutes)
  const name = t.phone ? 'phone' : t.name
  if (answer === undefined) return { ok: false, message: `The ${name} did not answer in time (an older app, or its link is slow). Say you could not ${action === 'sleep' ? 'put it to sleep' : 'wake it'}; Manj can tap the microphone button.` }
  const rec = host.book.take(t.name, t.phone, answer, Date.now())
  if (answer.voice === 'off') return { ok: true, message: `${host.book.describe(rec)}. Voice is switched off on the ${name}, so it is not listening anyway; nothing changed.` }
  if (action === 'sleep' && !answer.asleep) return { ok: false, message: `The ${name} did not go to sleep: ${host.book.describe(rec)}.` }
  if (action === 'wake' && answer.asleep) return { ok: false, message: `The ${name} is still asleep: ${host.book.describe(rec)}.` }
  return { ok: true, message: `${host.book.describe(rec)}. Now reply with one short line only.` }
}

export function registerVoiceListenTool(ctx: Context, host: VoiceListenHost): void {
  ctx.tools.register(defineTool({
    name: 'voice_listen',
    description: 'Put a device\'s listening to sleep, wake it, or read its state. sleep: the device stops sending any sound and opens no turn until woken (microphone button, a typed "wake up", or this tool) or until minutes pass; wake: listen again; status: asleep or listening on each device, since when. Acts on the device asking unless device is given. No approval needed.',
    parameters: {
      action: { type: 'string', enum: ['sleep', 'wake', 'status'], description: 'sleep, wake or status.', required: true },
      minutes: { type: 'number', description: `sleep only: wake by itself after this many minutes (1-${MAX_SLEEP_MINUTES}); leave out for "until woken".` },
      device: { type: 'string', enum: ['phone', 'pc'], description: 'Which device; default the one asking (else the phone).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    execute: (args: { action?: string; minutes?: number; device?: string }) => runVoiceListen(host, args),
  }))
}
