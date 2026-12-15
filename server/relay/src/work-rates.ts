/**
 * Work rates: how often Dan stops short, per 100 of the user's requests, for two periods side by
 * side (docs/work-rates.md). This is the real-use gate for the working rules (how-to-work.ts):
 * stage 2's eval could not tell them apart, so the rules are judged on what Dan does day to day.
 *
 * Measures, all counted per request (an activity `turn` line from the user, joined by `req` to its
 * tool lines and to Dan's reply in the chat):
 *   stoppedShort   a tool call failed and Dan called nothing after it in that request (R1)
 *   oneSearchNo    one search, then a reply that says it is not there (R1, R2)
 *   offerTail      the reply ends by offering more ("would you like me to...", "shall I...") (R6)
 *   retryTalk      the reply tells of retries ("timed out", "tried again") (R7)
 * The first is read from the activity log (60 days); the other three need the reply's words, so
 * they count only the requests whose reply is still in the chat, and say how many those were.
 *
 * Only defineTool from DSH (the tool at the end); the counting is unit-tested as is.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ActivityEvent, LoggedEvent } from './activity.ts'
import type { ChatLine } from './chat-log.ts'

/** Tools that look for something: one of these coming back empty is "one search". */
export const SEARCH_TOOLS = new Set(['fs_search', 'fs_list', 'documents_find', 'documents_scan', 'recall', 'history_search', 'tray_search', 'lookout_search', 'lookout_news', 'errors_find'])

const NOT_THERE = /\b(couldn'?t find|could not find|can'?t find|cannot find|didn'?t find|did not find|found nothing|no sign of|not anywhere|nowhere|there (?:is|are) no|there'?s no|no (?:notes?|files?|record|results?|matches|messages?|mention) (?:of|about|on|for|match))/i
const OFFER = /\b(would you like me to|shall i|do you want me to|want me to|should i|let me know if you(?:'d| would) like)\b[^.!?]*\?/i
const RETRY = /\b(timed out|first try|first attempt|retried|tried again|second attempt|on the second go|another go)\b/i
/** How much of the reply's end an offer must sit in (characters). */
const TAIL_CHARS = 240

export interface RequestFacts {
  req: string
  t: number
  stoppedShort: boolean
  searches: number
  /** Undefined when the reply is no longer in the chat. */
  reply?: string
}

export interface PeriodRates {
  label: string
  from: number
  to: number
  requests: number
  withText: number
  stoppedShort: number
  oneSearchNo: number
  offerTail: number
  retryTalk: number
}

/** One fact sheet per request from the user (turn lines without an origin). */
export function requestFacts(events: readonly LoggedEvent[], lines: readonly ChatLine[]): RequestFacts[] {
  const tools = new Map<string, Array<Extract<ActivityEvent, { kind: 'tool' }>>>()
  for (const { event } of events) {
    if (event.kind === 'tool' && event.req !== undefined) {
      const list = tools.get(event.req) ?? []
      list.push(event)
      tools.set(event.req, list)
    }
  }
  const replies = new Map<string, string>()
  for (const l of lines) if (l.who === 'dan' && l.id.endsWith(':dan') && l.origin === undefined) replies.set(l.id.slice(0, -4), l.text)
  const out: RequestFacts[] = []
  for (const { event } of events) {
    if (event.kind !== 'turn' || event.req === undefined || event.origin !== undefined) continue
    const calls = (tools.get(event.req) ?? []).filter(c => c.aborted !== true).sort((a, b) => a.t - b.t)
    const last = calls[calls.length - 1]
    const reply = replies.get(event.req)
    out.push({
      req: event.req,
      t: event.t,
      stoppedShort: last !== undefined && !last.ok,
      searches: calls.filter(c => SEARCH_TOOLS.has(c.name)).length,
      ...(reply === undefined ? {} : { reply }),
    })
  }
  return out
}

/** The four counts for the requests in [from, to). */
export function rates(facts: readonly RequestFacts[], label: string, from: number, to: number): PeriodRates {
  const inside = facts.filter(f => f.t >= from && f.t < to)
  const text = inside.filter(f => f.reply !== undefined)
  return {
    label, from, to,
    requests: inside.length,
    withText: text.length,
    stoppedShort: inside.filter(f => f.stoppedShort).length,
    oneSearchNo: text.filter(f => f.searches === 1 && NOT_THERE.test(f.reply!)).length,
    offerTail: text.filter(f => OFFER.test(f.reply!.slice(-TAIL_CHARS))).length,
    retryTalk: text.filter(f => RETRY.test(f.reply!)).length,
  }
}

const per100 = (n: number, of: number) => (of === 0 ? '-' : (Math.round((n / of) * 1000) / 10).toFixed(1))

/** The two periods as a short table, the earlier first. */
export function ratesReport(periods: readonly PeriodRates[], zone: string): string {
  const day = (ms: number) => new Date(ms).toLocaleString('en-GB', { timeZone: zone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const rows: Array<[string, (p: PeriodRates) => string]> = [
    ['Requests', p => String(p.requests)],
    ['Stopped short after a failed tool, per 100', p => `${per100(p.stoppedShort, p.requests)} (${p.stoppedShort})`],
    ['Replies still in the chat', p => `${p.withText} of ${p.requests}`],
    ['One search, then "not there", per 100', p => `${per100(p.oneSearchNo, p.withText)} (${p.oneSearchNo})`],
    ['Ended with an offer, per 100', p => `${per100(p.offerTail, p.withText)} (${p.offerTail})`],
    ['Told of retries, per 100', p => `${per100(p.retryTalk, p.withText)} (${p.retryTalk})`],
  ]
  const head = periods.map(p => `${p.label}: ${day(p.from)} to ${day(p.to)}`).join('; ')
  const lines = rows.map(([name, f]) => `${name}: ${periods.map(f).join(' | ')}`)
  const few = periods.some(p => p.requests < 30) ? '\nFewer than 30 requests in a period: read the rates as a hint, not a result.' : ''
  return `Work rates (${periods.map(p => p.label).join(' | ')}). ${head}. Times in ${zone}.\n${lines.join('\n')}${few}`
}

const DAY = 86_400_000

export interface WorkRatesHost {
  /** Activity lines of the last `hours`. */
  events(hours: number): LoggedEvent[]
  /** Chat lines (all conversations) from `since` on. */
  lines(since: number): ChatLine[]
  zone(): string
  now?(): number
}

/** Dan's work_rates tool: two periods side by side. */
export function registerWorkRatesTool(ctx: Context, host: WorkRatesHost): void {
  ctx.tools.register(defineTool({
    name: 'work_rates',
    description: 'How often you stopped short, per 100 of the user\'s requests, for two periods side by side: '
      + 'a failed tool call with nothing tried after it, one search then "it is not there", replies ending with an offer, and replies that tell of retries. '
      + 'Use it when the user asks whether the working rules help, or how often you give up. Counts only, from the activity log and the chat.',
    parameters: {
      days: { type: 'integer', description: 'Length of each period in days (default 7, at most 28). The later period ends now, the earlier one ends where it starts.' },
      split: { type: 'string', description: 'Instead of days: a date and time (ISO, e.g. "2026-12-13T12:20Z") where the earlier period ends and the later begins; each runs at most 28 days.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    async execute(args: { days?: number; split?: string }) {
      const now = host.now?.() ?? Date.now()
      let from: number, mid: number
      if (typeof args.split === 'string' && args.split.trim() !== '') {
        mid = Date.parse(args.split.trim())
        if (!Number.isFinite(mid) || mid >= now) return { ok: false, message: 'split must be a past date and time, e.g. "2026-12-13T12:20Z". Nothing was counted.' }
        const len = Math.min(28 * DAY, now - mid)
        from = mid - len
      } else {
        const days = Math.max(1, Math.min(28, Math.round(args.days ?? 7)))
        mid = now - days * DAY
        from = mid - days * DAY
      }
      try {
        const events = host.events(Math.ceil((now - from) / 3_600_000) + 1)
        const facts = requestFacts(events, host.lines(from))
        return { ok: true, message: ratesReport([rates(facts, 'before', from, mid), rates(facts, 'after', mid, now)], host.zone()) }
      } catch (error) {
        return { ok: false, message: `Could not count: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }))
}
