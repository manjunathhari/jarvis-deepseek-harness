/**
 * Dan's performance numbers: "am I slower than last week?" answered from the relay's own
 * activity log (activity.ts), which holds turns and tool calls but never message text.
 * Taken from the jarvis-performance plugin Dan wrote for himself on 8 Dec, now part of the
 * relay so it survives a restart. Reads only; keeps nothing.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { legStats, legsLine, roundStats, roundsLine, type ActivityEvent, type LegStats, type LoggedEvent, type RoundStats } from './activity.ts'

const DAY = 86_400_000
/** Dan's first-word budget (docs/architecture-proposal.md). */
export const FIRST_WORD_BUDGET_MS = 2_000

type Turn = Extract<ActivityEvent, { kind: 'turn' }>
type Tool = Extract<ActivityEvent, { kind: 'tool' }>

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))))]!
}

export interface Period {
  turns: number
  completed: number
  failedTurns: number
  cancelled: number
  toolCalls: number
  toolFailures: number
  firstP50: number
  firstP95: number
  totalP50: number
  totalP95: number
  /** Where the first word went (turns that logged its legs). */
  legs?: LegStats[]
  /** Tool rounds per turn (turns logged since rounds were added). */
  rounds?: RoundStats
  byDevice: Array<{ device: string; turns: number; failed: number; firstP50: number; firstP95: number }>
  tools: Array<{ name: string; calls: number; failures: number; p95: number; average: number }>
}

/**
 * The numbers for [from, to). Only the user's own requests count as turns: Jeeves's and
 * other background turns (those with an origin) are left out, as health_check does.
 */
export function summarise(events: readonly ActivityEvent[], from: number, to: number): Period {
  const turns = events.filter((e): e is Turn => e.kind === 'turn' && e.origin === undefined && e.t >= from && e.t < to)
  const tools = events.filter((e): e is Tool => e.kind === 'tool' && e.t >= from && e.t < to)
  const firsts = (list: Turn[]) => list.flatMap(t => (typeof t.firstTextMs === 'number' && t.firstTextMs > 0 ? [t.firstTextMs] : []))
  const devices = new Map<string, Turn[]>()
  for (const t of turns) devices.set(t.device || '?', [...(devices.get(t.device || '?') ?? []), t])
  const perTool = new Map<string, Tool[]>()
  for (const c of tools) perTool.set(c.name || '?', [...(perTool.get(c.name || '?') ?? []), c])
  const totals = turns.flatMap(t => (typeof t.totalMs === 'number' && t.totalMs > 0 ? [t.totalMs] : []))
  return {
    turns: turns.length,
    completed: turns.filter(t => t.status === 'completed').length,
    failedTurns: turns.filter(t => t.status === 'failed').length,
    cancelled: turns.filter(t => t.status === 'cancelled').length,
    toolCalls: tools.length,
    toolFailures: tools.filter(c => !c.ok).length,
    firstP50: pct(firsts(turns), 50),
    firstP95: pct(firsts(turns), 95),
    totalP50: pct(totals, 50),
    totalP95: pct(totals, 95),
    legs: legStats(turns),
    ...(roundStats(turns) === undefined ? {} : { rounds: roundStats(turns) }),
    byDevice: [...devices].map(([device, list]) => ({
      device, turns: list.length, failed: list.filter(t => t.status === 'failed').length, firstP50: pct(firsts(list), 50), firstP95: pct(firsts(list), 95),
    })).sort((a, b) => b.turns - a.turns),
    tools: [...perTool].map(([name, list]) => ({
      name,
      calls: list.length,
      failures: list.filter(c => !c.ok).length,
      p95: pct(timesOf(list), 95),
      average: timesOf(list).length === 0 ? 0 : Math.round(timesOf(list).reduce((a, n) => a + n, 0) / timesOf(list).length),
    })).sort((a, b) => b.p95 - a.p95),
  }
}

/** Tool times, skipping a line without one (a NaN would spoil every number). */
const timesOf = (list: Tool[]) => list.flatMap(c => (typeof c.ms === 'number' && Number.isFinite(c.ms) ? [c.ms] : []))

const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`)

/** "up 12%", "down 3%", "the same", "new". */
export function change(now: number, before: number): string {
  if (before <= 0) return now > 0 ? 'new' : 'none before'
  const d = (now - before) / before
  if (Math.abs(d) < 0.05) return 'the same'
  return `${d > 0 ? 'up' : 'down'} ${Math.abs(Math.round(d * 100))}%`
}

export function report(now: Period, before: Period, days: number, by?: 'device' | 'tool'): string {
  const lines: string[] = []
  const span = `${days} day${days === 1 ? '' : 's'}`
  lines.push(`Performance, last ${span} (against the ${span} before; your own requests only, not Jeeves's or helpers' background turns):`)
  lines.push(`Turns: ${now.turns} (${now.completed} completed, ${now.failedTurns} failed, ${now.cancelled} cancelled), ${change(now.turns, before.turns)}`)
  lines.push(`First word: p50 ${ms(now.firstP50)}, p95 ${ms(now.firstP95)}, p95 ${change(now.firstP95, before.firstP95)}`
    + `${now.firstP95 > FIRST_WORD_BUDGET_MS ? ` (over the ${ms(FIRST_WORD_BUDGET_MS)} budget)` : ''}`)
  const legs = now.legs === undefined ? undefined : legsLine(now.legs)
  if (legs !== undefined) lines.push(legs)
  const rounds = roundsLine(now.rounds)
  if (rounds !== undefined) lines.push(`${rounds}${before.rounds === undefined ? '' : ` Before the first word p95 ${change(now.rounds!.preP95, before.rounds.preP95)}.`}`)
  lines.push(`Whole turn: p50 ${ms(now.totalP50)}, p95 ${ms(now.totalP95)}, p95 ${change(now.totalP95, before.totalP95)}`)
  lines.push(`Tool calls: ${now.toolCalls}, ${now.toolFailures} failed, failures ${change(now.toolFailures, before.toolFailures)}`)
  const many = by === undefined ? 5 : 12
  if (by !== 'tool' && now.byDevice.length > 0) {
    lines.push(`By device: ${now.byDevice.slice(0, many).map(d => `${d.device}: ${d.turns} turns, ${d.failed} failed, first word p50 ${ms(d.firstP50)} / p95 ${ms(d.firstP95)}`).join('; ')}`)
  }
  if (by !== 'device') {
    const slow = now.tools.filter(t => t.calls >= 2).slice(0, many)
    if (slow.length > 0) lines.push(`Slowest tools (p95): ${slow.map(t => `${t.name} ${ms(t.p95)} (${t.calls} calls)`).join('; ')}`)
    const bad = now.tools.filter(t => t.failures > 0).sort((a, b) => b.failures - a.failures).slice(0, many)
    if (bad.length > 0) lines.push(`Tools that failed: ${bad.map(t => `${t.name} ${t.failures}/${t.calls}`).join(', ')}`)
  }
  lines.push(before.turns === 0 && before.toolCalls === 0
    ? 'Nothing to compare with before this period.'
    : `Before: ${before.turns} turns, first word p50 ${ms(before.firstP50)} / p95 ${ms(before.firstP95)}, ${before.toolCalls} tool calls, ${before.toolFailures} failed.`)
  return lines.join('\n')
}

/** Dan's conversation right now, as the relay knows it (index.ts). */
export interface ConversationNow {
  /** The conversation's name (jarvis-main-N). */
  session: string
  /** Its size in tokens now, by DSH's token meter; undefined when not measured. */
  tokens?: number
  /** Where the summariser starts (25% of the model's window), when known. */
  summaryAt?: number
  /** Where the relay starts a fresh conversation instead (JARVIS_CONTEXT_RESET_TOKENS; 0 = off). */
  resetAt?: number
  /** Whether Dan's summariser is on (JARVIS_DAN_COMPACTION). */
  summariserOn: boolean
  /** The last summary since the relay started: when, how long, whether it worked, how much it folded. */
  lastSummary?: { at: number; ms: number; ok: boolean; tokens?: number }
}

const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

/**
 * "How big is my conversation, and when was it last summarised?": the live size from the relay,
 * the last summary it saw, and from the activity log the turns' sizes and any turn that waited on
 * a summary (compactMs), so the answer survives a restart.
 */
export function conversationReport(live: ConversationNow | undefined, events: readonly ActivityEvent[], zone: string): string {
  const when = (t: number) => new Date(t).toLocaleString('en-GB', { timeZone: zone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const lines: string[] = []
  if (live !== undefined) {
    const size = live.tokens === undefined ? 'size not measured' : `~${k(live.tokens)} tokens now`
    const marks = [
      live.summariserOn ? (live.summaryAt === undefined ? 'summariser on' : `summary at ~${k(live.summaryAt)}`) : 'summariser OFF',
      live.resetAt === undefined || live.resetAt <= 0 ? 'fresh-conversation reset off' : `fresh conversation at ${k(live.resetAt)}`,
    ]
    lines.push(`Conversation ${live.session}: ${size} (${marks.join(', ')}).`)
    const s = live.lastSummary
    lines.push(s === undefined
      ? 'No summary since the relay started.'
      : `Last summary since the relay started: ${when(s.at)}, ${s.ok ? 'done' : 'FAILED'} in ${(s.ms / 1000).toFixed(1)} s${s.tokens === undefined ? '' : `, folded ~${k(s.tokens)} tokens`}.`)
  }
  const turns = events.filter((e): e is Turn => e.kind === 'turn')
  const sized = turns.filter(t => typeof t.ctxTokens === 'number')
  if (sized.length > 0) {
    const last = sized.slice(-5).map(t => `${when(t.t)} ~${k(t.ctxTokens!)}`)
    lines.push(`Size at the start of the last ${last.length} turn${last.length === 1 ? '' : 's'} (activity log): ${last.join(', ')}.`)
  }
  const waited = turns.filter(t => typeof t.compactMs === 'number' && t.compactMs > 0)
  if (waited.length > 0) {
    const w = waited.at(-1)!
    lines.push(`Turns that waited on a summary in this period: ${waited.length}; the last at ${when(w.t)} (${(w.compactMs! / 1000).toFixed(1)} s${typeof w.ctxTokens === 'number' ? `, from ~${k(w.ctxTokens)} tokens` : ''}).`)
  } else if (sized.length > 0) {
    lines.push('No turn in this period waited on a summary.')
  }
  if (lines.length === 0) lines.push('No conversation size on record yet.')
  lines.push(`Times in ${zone}.`)
  return lines.join('\n')
}

export const PERFORMANCE_RULES = 'When the user asks whether you got slower or worse, call performance for numbers rather than guessing. '
  + 'When asked how big your conversation is, or when it was last summarised, call performance with about: "conversation".'

export interface PerformanceExtras {
  /** Dan's conversation now (size, summariser, last summary). */
  conversation?: () => ConversationNow | undefined | Promise<ConversationNow | undefined>
  /** The user's time zone for times. */
  zone?: () => string
}

export function registerPerformanceTool(ctx: Context, read: (hours: number) => LoggedEvent[], now: () => number = Date.now, extras: PerformanceExtras = {}): void {
  ctx.tools.register(defineTool({
    name: 'performance',
    description: 'How you are doing, in numbers: turns, time to first word (p50/p95), whole-turn time, tool calls and failures, by device, '
      + 'compared with the period before. Reads your own activity log (no message text). Use it when the user asks whether you got slower or worse. '
      + 'With about: "conversation" it says instead how big your conversation is now, where it gets summarised, when it was last summarised and how long that took.',
    parameters: {
      days: { type: 'integer', description: 'How many days back (default 7, at most 30; the log keeps 60).' },
      by: { type: 'string', enum: ['device', 'tool'], description: 'Show more of one breakdown (default a little of both).' },
      about: { type: 'string', enum: ['conversation'], description: 'conversation: your conversation\'s size and its summaries, instead of the speed numbers.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    async execute(args) {
      const days = Math.max(1, Math.min(30, Math.round(args.days ?? 7)))
      const t = now()
      const from = t - days * DAY
      let events: ActivityEvent[]
      try {
        events = read(2 * days * 24).map(e => e.event)
      } catch (error) {
        return { ok: false, message: `Could not read the activity log: ${error instanceof Error ? error.message : String(error)}` }
      }
      if (args.about === 'conversation') {
        const zone = extras.zone?.() ?? 'UTC'
        let live: ConversationNow | undefined
        try { live = await extras.conversation?.() } catch { live = undefined }
        return { ok: true, message: conversationReport(live, events.filter(e => e.t >= from), zone) }
      }
      const current = summarise(events, from, t + 1)
      const previous = summarise(events, from - days * DAY, from)
      if (current.turns === 0 && current.toolCalls === 0) {
        return { ok: true, message: `Nothing in the last ${days} day${days === 1 ? '' : 's'}.${previous.turns > 0 ? ` The ${days} before had ${previous.turns} turns.` : ''}` }
      }
      return { ok: true, message: report(current, previous, days, args.by as 'device' | 'tool' | undefined) }
    },
  }))
}
