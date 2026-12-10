/**
 * The link log: every time a device (the PC, the phone) connects to the brain and every time
 * its link ends, and how it ended. Kept beside the error book (same errors.db, table
 * book_links) for 14 days, so the Errors panel can show each device's day as a strip of
 * online time and gaps, and the book gets an entry for each drop (docs/errors.md).
 *
 * How a link ended is read from the WebSocket close the relay sees:
 * - the gate (since 9 Dec 2026) closes with 4002 + the reason when the device's side broke
 *   ("reset": the device vanished without saying goodbye, typical of a network change), and
 *   with 1000 "closed by the device" when the app closed it itself;
 * - the relay itself ends a link that sent nothing for 45 s ("silent"), or one replaced by a
 *   newer link from the same device ("replaced": the old one had gone quiet);
 * - anything else (an older gate, the gate stopping) is "lost".
 */

import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ErrorInput } from './errors.ts'

export type LinkEnd = 'closed' | 'reset' | 'silent' | 'replaced' | 'lost' | 'restart'

/** Plain words for each ending, as the book and the panel show it. */
export const END_TEXT: Record<LinkEnd, string> = {
  closed: 'closed by the app',
  reset: 'cut off without a goodbye (the network dropped or changed)',
  silent: 'nothing heard from it for 45 s',
  replaced: 'it came back on a new link before the old one was seen to die',
  lost: 'lost (no reason given)',
  restart: 'the server restarted',
}

/** What the relay knows when a link closes: the close code and reason, and its own part. */
export function endOf(code: number, reason: string, own?: 'silent' | 'replaced' | 'restart'): { end: LinkEnd; detail?: string } {
  if (own !== undefined) return { end: own }
  const why = reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160)
  if (code === 4002) return why === '' ? { end: 'reset' } : { end: 'reset', detail: why }
  // Only 1000 is a clean close; a 1001 ("going away") from anyone but the relay itself (that
  // one is ownEnd 'restart') would hide a drop.
  if (code === 1000) return { end: 'closed' }
  return why === '' ? { end: 'lost', detail: `close code ${code}` } : { end: 'lost', detail: `close code ${code}: ${why}` }
}

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
/** This many drops of one device in FLAP_WINDOW_MS is "flapping". */
export const FLAP_DROPS = 4
export const FLAP_WINDOW_MS = 10 * MINUTE_MS
/** One flapping entry per device in this long. */
const FLAP_QUIET_MS = 30 * MINUTE_MS
/** At most this many pieces in a device's strip; shorter gaps are merged. */
const MAX_SEGMENTS = 300

export interface DeviceDay {
  device: string
  phone: boolean
  online: boolean
  /** Since when it has been on its current link, or when it was last seen. */
  since: number
  links: number
  drops: number
  /** Drops while Dan was writing it a reply. */
  midReply: number
  /** Time on a link within the window. */
  onlineMs: number
  /** The longest gap between two links within the window (an ongoing gap counts to now). */
  longestGapMs: number
  /** How its drops ended, most first. */
  ends: Array<{ end: LinkEnd; text: string; count: number }>
  /** [start, end] of each stretch online, oldest first, clipped to the window. */
  segments: Array<[number, number]>
}

interface Row { [key: string]: unknown }

export class LinkLog {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly keepDays: number
  private lastFlap = new Map<string, number>()
  private lastTrim = 0

  /** `path` is the error book's file. Links left open by a previous run are closed as "restart". */
  constructor(path: string, opts: { now?: () => number; keepDays?: number } = {}) {
    this.now = opts.now ?? Date.now
    this.keepDays = opts.keepDays ?? 14
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 200;
      CREATE TABLE IF NOT EXISTS book_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, phone INTEGER NOT NULL,
        up_at INTEGER NOT NULL, down_at INTEGER, ended TEXT, detail TEXT, mid_reply INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS book_links_up ON book_links(up_at);
      CREATE INDEX IF NOT EXISTS book_links_down ON book_links(device, down_at);
    `)
    // The previous run's open links ended when it stopped; its last word is all we know.
    this.db.prepare("UPDATE book_links SET down_at = MAX(up_at, ?), ended = 'restart' WHERE down_at IS NULL").run(this.now())
    this.trim()
  }

  close(): void { this.db.close() }

  /** The log's clock (tests set it). */
  time(): number { return this.now() }

  /**
   * Whether an app's give-up at `at` (the app's clock) was this device's link being ended by a
   * server restart: a link of the device that was already up by then (so a drop the device had
   * already come back from does not count) and that ended with "restart" between 30 s before
   * `at` and 10 min after it. The 10 min covers a crash, whose open links are closed only at the
   * next boot, and an image pull; the 30 s on both sides allows for the app's and the server's
   * clocks differing.
   */
  restartNear(device: string, at: number): boolean {
    const r = this.db.prepare("SELECT 1 AS hit FROM book_links WHERE device = ? AND ended = 'restart' AND up_at <= ? AND down_at BETWEEN ? AND ? LIMIT 1")
      .get(clean(device), at + 30_000, at - 30_000, at + 600_000) as Row | undefined
    return r !== undefined
  }

  /** A device connected; returns the link's id for down(). */
  up(device: string, phone: boolean): number {
    const r = this.db.prepare('INSERT INTO book_links (device, phone, up_at) VALUES (?, ?, ?)').run(clean(device), phone ? 1 : 0, this.now())
    return Number(r.lastInsertRowid)
  }

  /**
   * The link ended. Returns what to keep in the error book: an info entry for every drop
   * (not for the app closing it), a warn when it dropped in the middle of a reply, and a
   * warn once in a while when the device keeps dropping.
   */
  down(id: number, how: { end: LinkEnd; detail?: string; midReply?: boolean }): ErrorInput[] {
    const at = this.now()
    const row = this.db.prepare('SELECT device, phone, up_at FROM book_links WHERE id = ? AND down_at IS NULL').get(id) as Row | undefined
    if (row === undefined) return []
    this.db.prepare('UPDATE book_links SET down_at = ?, ended = ?, detail = ?, mid_reply = ? WHERE id = ?')
      .run(at, how.end, how.detail ?? null, how.midReply ? 1 : 0, id)
    // Keep 14 days while the relay runs for months (not only at start).
    if (at - this.lastTrim > 3_600_000) this.trim()
    if (how.end === 'closed' || how.end === 'restart') return []
    const device = String(row.device)
    const source = Number(row.phone) === 1 ? 'phone' : 'pc'
    const lasted = duration(at - Number(row.up_at))
    const out: ErrorInput[] = [{
      source, device, at, severity: 'info', kind: `link.dropped.${how.end}`,
      message: `the ${device}'s link dropped after ${lasted}: ${END_TEXT[how.end]}`,
      ...(how.detail === undefined ? {} : { detail: how.detail }),
    }]
    if (how.midReply) {
      out.push({ source, device, at, severity: 'warn', kind: 'link.dropped.reply', message: `the ${device}'s link dropped while Dan was answering it: ${END_TEXT[how.end]}` })
    }
    // A replaced link is the device coming straight back: not counted towards flapping.
    const recent = this.db.prepare(`SELECT COUNT(*) AS n FROM book_links WHERE device = ? AND down_at >= ? AND ended NOT IN ('closed', 'restart', 'replaced')`)
      .get(device, at - FLAP_WINDOW_MS) as Row
    const n = Number(recent.n)
    if (n >= FLAP_DROPS && at - (this.lastFlap.get(device) ?? 0) >= FLAP_QUIET_MS) {
      this.lastFlap.set(device, at)
      out.push({ source, device, at, severity: 'warn', kind: 'link.flapping', message: `the ${device}'s link dropped ${n} times in 10 minutes` })
    }
    return out
  }

  /** Each device's links over the last `hours` hours (at most the 14 days kept). */
  days(hours: number): DeviceDay[] {
    const now = this.now()
    const from = now - Math.min(this.keepDays * 24, Math.max(1, hours)) * 3_600_000
    const rows = this.db.prepare('SELECT * FROM book_links WHERE down_at IS NULL OR down_at >= ? ORDER BY up_at, id').all(from) as Row[]
    const by = new Map<string, Row[]>()
    for (const r of rows) {
      const list = by.get(String(r.device)) ?? []
      list.push(r)
      by.set(String(r.device), list)
    }
    // Also devices last seen before the window: they are offline for all of it.
    const before = this.db.prepare('SELECT device, phone, MAX(down_at) AS last FROM book_links WHERE down_at < ? GROUP BY device').all(from) as Row[]
    const out: DeviceDay[] = []
    for (const [device, list] of by) out.push(dayOf(device, list, from, now))
    for (const r of before) {
      if (by.has(String(r.device))) continue
      out.push({ device: String(r.device), phone: Number(r.phone) === 1, online: false, since: Number(r.last), links: 0, drops: 0, midReply: 0, onlineMs: 0, longestGapMs: now - from, ends: [], segments: [] })
    }
    return out.sort((a, b) => Number(b.online) - Number(a.online) || a.device.localeCompare(b.device))
  }

  trim(): void {
    this.lastTrim = this.now()
    this.db.prepare('DELETE FROM book_links WHERE down_at IS NOT NULL AND down_at < ?').run(this.now() - this.keepDays * DAY_MS)
  }
}

function dayOf(device: string, list: Row[], from: number, now: number): DeviceDay {
  const segments: Array<[number, number]> = []
  const counts = new Map<LinkEnd, number>()
  let drops = 0
  let midReply = 0
  let onlineMs = 0
  let longestGapMs = 0
  let lastEnd = from
  for (const r of list) {
    const down = r.down_at === null ? now : Math.min(now, Number(r.down_at))
    // Clipped to the window, and never past its own end (a clock that stepped back).
    const up = Math.min(down, Math.max(from, Number(r.up_at)))
    // A gap before this link: from the last link's end, or from the window's start (no link
    // covered it, so the device was not connected).
    longestGapMs = Math.max(longestGapMs, up - lastEnd)
    // Two links of the same device can overlap for a moment (a new one before the old one closed).
    const prev = segments[segments.length - 1]
    if (prev !== undefined && up <= prev[1]) prev[1] = Math.max(prev[1], down)
    else segments.push([up, down])
    lastEnd = Math.max(lastEnd, down)
    const ended = r.ended === null ? undefined : String(r.ended) as LinkEnd
    if (ended !== undefined && ended !== 'closed' && ended !== 'restart') {
      drops++
      counts.set(ended, (counts.get(ended) ?? 0) + 1)
    }
    if (Number(r.mid_reply) === 1) midReply++
  }
  const last = list[list.length - 1]
  const online = list.some(r => r.down_at === null)
  if (!online) longestGapMs = Math.max(longestGapMs, now - lastEnd)
  for (const [a, b] of segments) onlineMs += b - a
  const open = list.filter(r => r.down_at === null)
  return {
    device,
    phone: Number(last.phone) === 1,
    online,
    since: online ? Math.min(...open.map(r => Number(r.up_at))) : Number(last.down_at),
    links: list.length,
    drops,
    midReply,
    onlineMs,
    longestGapMs,
    ends: [...counts].sort((a, b) => b[1] - a[1]).map(([end, count]) => ({ end, text: END_TEXT[end], count })),
    segments: squeeze(segments, MAX_SEGMENTS),
  }
}

/** At most `max` pieces: close the shortest gaps first. */
export function squeeze(segments: Array<[number, number]>, max: number): Array<[number, number]> {
  let out = segments.map(s => [s[0], s[1]] as [number, number])
  while (out.length > max) {
    let at = 1
    let best = Infinity
    for (let i = 1; i < out.length; i++) {
      const gap = out[i][0] - out[i - 1][1]
      if (gap < best) { best = gap; at = i }
    }
    out[at - 1][1] = out[at][1]
    out = out.slice(0, at).concat(out.slice(at + 1))
  }
  return out
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} min`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

function clean(device: string): string {
  return device.replace(/[^\w.:-]/g, '_').slice(0, 40) || 'device'
}

/** Plain text for Dan: each device's connection over the period. */
export function linksText(days: DeviceDay[], hours: number, now = Date.now()): string {
  if (days.length === 0) return `No device has connected in the last ${hours} h.`
  const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
  return days.map(d => {
    const share = Math.round(100 * d.onlineMs / (Math.min(hours, 14 * 24) * 3_600_000))
    const state = d.online ? `online since ${when(d.since)}` : `offline since ${when(d.since)} (${duration(now - d.since)} ago)`
    const ends = d.ends.map(e => `${e.count} ${e.text}`).join('; ')
    return `${d.device}: ${state}. Online ${share}% of the last ${hours} h, ${d.drops} drop${d.drops === 1 ? '' : 's'}`
      + (ends ? ` (${ends})` : '') + (d.midReply ? `, ${d.midReply} while you were answering it` : '')
      + (d.longestGapMs > 0 ? `, longest gap ${duration(d.longestGapMs)}` : '') + '.'
  }).join('\n')
}

export const LINK_RULES = 'Connections: the connections tool says how each device\'s link to you has been (online time, drops and why, gaps, drops in the middle of a reply). Use it when the user says the phone or PC keeps disconnecting, or a reply went missing. Drops are also in the error book as link.dropped.* (info), link.dropped.reply and link.flapping (warn); the apps add why they gave up (link.gave_up.*) and network switches (net.switch).'

/** Dan's connections tool. */
export function registerLinkTool(ctx: Context, host: { isDan(agent: unknown): boolean; log: LinkLog }): void {
  ctx.tools.register(defineTool({
    name: 'connections',
    description: 'How each device\'s link to Dan has been over the last N hours (default 24, up to 336): online now or since when, share of time online, drops and how they ended, drops during a reply, the longest gap.',
    parameters: { hours: { type: 'number', description: 'Hours to look back (default 24).' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } },
      render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
    },
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const hours = Math.max(1, Math.min(336, Math.round(Number(args.hours ?? 24)) || 24))
      try {
        return { ok: true, message: linksText(host.log.days(hours), hours) }
      } catch (e) {
        return { ok: false, message: `The link log could not be read: ${e instanceof Error ? e.message : String(e)}` }
      }
    },
  }))
}
