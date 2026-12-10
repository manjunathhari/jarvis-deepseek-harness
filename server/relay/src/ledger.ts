/**
 * The Ledger (docs/ledger.md): what Dan did, one line per tool call, read from the activity
 * log (activity.ts). Each line says when, which tool, what it touched (a short, redacted
 * target), whether a card asked first and who answered, and whether the call worked.
 *
 * Step 1 of the guard rails plan (idea borrowed from OpenBot's audit trail). Read-only: this
 * module keeps nothing of its own; the activity log already writes, redacts and prunes.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SHOWN_OUTCOMES, type ActivityEvent, type ApprovalOutcome, type LoggedEvent } from './activity.ts'

type Tool = Extract<ActivityEvent, { kind: 'tool' }>
type Approval = Extract<ActivityEvent, { kind: 'approval' }>

export interface LedgerRow {
  t: number
  ref: string
  tool: string
  target?: string
  /** The card for this call, when one was shown or refused. */
  asked?: { outcome: ApprovalOutcome; on?: string; by?: string }
  /** Undefined for a card whose tool never ran (a no, or a card asked outside a tool call). */
  ok?: boolean
  /**
   * Logged before the Ledger existed (10 Dec 2026): the line has no call id, so whether a card
   * was shown for it is not known. Never read "no card" into such a row.
   */
  unrecorded?: true
  error?: string
  ms?: number
}

export interface LedgerFilter {
  hours: number
  /** Only calls whose tool name contains this. */
  tool?: string
  /** Only calls that met a card (shown to a person or refused without asking). */
  asked?: boolean
  /** Only calls that failed. */
  failed?: boolean
}

/**
 * Tool calls joined to their cards by call id. A card with no matching call (a no stops the
 * tool before it runs, or the call came from a helper) is a row of its own.
 */
export function ledgerRows(events: LoggedEvent[], f: LedgerFilter): LedgerRow[] {
  const cards = new Map<string, { ref: string; e: Approval }>()
  const loose: Array<{ ref: string; e: Approval }> = []
  for (const { ref, event } of events) {
    if (event.kind !== 'approval') continue
    if (event.call !== undefined) cards.set(event.call, { ref, e: event })
    else loose.push({ ref, e: event })
  }
  const used = new Set<string>()
  const rows: LedgerRow[] = []
  for (const { ref, event } of events) {
    if (event.kind !== 'tool') continue
    const e = event as Tool
    const card = e.call === undefined ? undefined : cards.get(e.call)
    if (card !== undefined) used.add(e.call!)
    rows.push({
      t: e.t, ref, tool: e.name, ok: e.ok, ms: e.ms,
      ...(e.call === undefined ? { unrecorded: true as const } : {}),
      ...(e.target === undefined ? {} : { target: e.target }),
      ...(e.error === undefined ? {} : { error: e.error }),
      ...(card === undefined ? {} : { asked: askedOf(card.e) }),
    })
  }
  for (const [call, card] of cards) if (!used.has(call)) loose.push(card)
  for (const { ref, e } of loose) rows.push({ t: e.t, ref, tool: e.tool, asked: askedOf(e) })
  const needle = f.tool?.trim().toLowerCase()
  return rows
    .filter(r => (needle ? r.tool.toLowerCase().includes(needle) : true))
    .filter(r => (f.asked ? r.asked !== undefined : true))
    .filter(r => (f.failed ? r.ok === false : true))
    .sort((a, b) => a.t - b.t)
}

const askedOf = (e: Approval): NonNullable<LedgerRow['asked']> => ({
  outcome: e.outcome,
  ...(e.on === undefined ? {} : { on: e.on }),
  ...(e.by === undefined ? {} : { by: e.by }),
})

const OUTCOME_WORDS: Record<ApprovalOutcome, string> = {
  allowed: 'asked, you said yes',
  denied: 'asked, you said no',
  expired: 'asked, nobody answered in time',
  stopped: 'asked, the turn was stopped',
  'auto-denied': 'refused without asking',
  'not-shown': 'not asked: withdrawn before the card was shown',
  'no-device': 'not asked: no device connected, the server\'s rule said no',
  'rule-allowed': 'not asked: no device connected, the server\'s rule allowed it',
}

function hhmm(t: number, zone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t)
  } catch {
    return new Date(t).toISOString().slice(5, 16).replace('T', ' ')
  }
}

/** One plain line per row, newest last. */
export function ledgerLine(r: LedgerRow, zone: string): string {
  const parts = [`${hhmm(r.t, zone)}  ${r.tool}`]
  if (r.target) parts.push(r.target)
  if (r.unrecorded) parts.push('card not recorded (before the Ledger)')
  if (r.asked) parts.push(`${OUTCOME_WORDS[r.asked.outcome]}${r.asked.on && (r.asked.outcome === 'allowed' || r.asked.outcome === 'denied') ? ` (${r.asked.on})` : ''}${r.asked.by ? ` [${r.asked.by}]` : ''}`)
  if (r.ok === true) parts.push('ok')
  else if (r.ok === false) parts.push(`failed: ${r.error ?? 'no detail'}`)
  else parts.push('did not run')
  return `${parts.join(' · ')}  [${r.ref}]`
}

export const LEDGER_MAX_LINES = 60

/** The whole answer: a count line, then the newest rows (at most `limit`). */
export function ledgerReport(rows: LedgerRow[], f: LedgerFilter, zone: string, limit = 30): string {
  const n = Math.max(1, Math.min(LEDGER_MAX_LINES, Math.round(limit)))
  const span = f.hours % 24 === 0 ? `${f.hours / 24} day${f.hours === 24 ? '' : 's'}` : `${f.hours} hour${f.hours === 1 ? '' : 's'}`
  const which = [f.tool ? `tool "${f.tool}"` : '', f.asked ? 'with a card' : '', f.failed ? 'failed' : ''].filter(Boolean).join(', ')
  if (rows.length === 0) return `Ledger, last ${span}${which ? ` (${which})` : ''}: nothing.`
  const asked = rows.filter(r => r.asked !== undefined && SHOWN_OUTCOMES.includes(r.asked.outcome)).length
  const failed = rows.filter(r => r.ok === false).length
  const unrecorded = rows.filter(r => r.unrecorded).length
  const head = `Ledger, last ${span}${which ? ` (${which})` : ''}: ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}, ${asked} asked you, ${failed} failed. Times in ${zone}.`
    + (unrecorded === 0 ? ''
      : ` ${unrecorded === rows.length ? (unrecorded === 1 ? 'It is' : 'All of them are') : `${unrecorded} of these ${unrecorded === 1 ? 'is' : 'are'}`} from before the Ledger started, so whether a card was shown for ${unrecorded === 1 ? 'it' : 'them'} is not recorded: do not count ${unrecorded === 1 ? 'it' : 'them'} as "no card".`)
  const shown = rows.slice(-n)
  const more = rows.length > shown.length ? [`(${rows.length - shown.length} earlier not shown; narrow it with tool, asked or failed.)`] : []
  return [head, ...more, ...shown.map(r => ledgerLine(r, zone))].join('\n')
}

export const LEDGER_RULES = 'When the user asks what you did, touched or were allowed to do (today, this week, with a site, file or tool), '
  + 'call ledger_read and answer from it rather than from memory. Say plainly when the Ledger shows nothing. '
  + 'A line marked "card not recorded" says nothing about approvals: never count it as a call made without a card.'

export function registerLedgerTool(ctx: Context, read: (hours: number) => LoggedEvent[], zone: () => string): void {
  ctx.tools.register(defineTool({
    name: 'ledger_read',
    description: 'Your Ledger: what you did, one line per tool call, with what it touched (a site\'s host, a path, a window, an id), '
      + 'whether a card asked first and who answered, and whether it worked. No message text, file contents or search words are kept. '
      + 'Use it for "what did you do today?", "did you touch that file?", "what did I approve?".',
    parameters: {
      hours: { type: 'integer', description: 'How far back, in hours (default 24, at most 1440 = 60 days).' },
      tool: { type: 'string', description: 'Only tools whose name contains this, e.g. "browse" or "fs_".' },
      asked: { type: 'boolean', description: 'Only calls that met a yes/no card (shown to the user, or refused without asking).' },
      failed: { type: 'boolean', description: 'Only calls that failed.' },
      limit: { type: 'integer', description: `How many lines at most (default 30, at most ${LEDGER_MAX_LINES}); the newest are shown.` },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    async execute(args) {
      const hours = Math.max(1, Math.min(1440, Math.round(args.hours ?? 24)))
      const f: LedgerFilter = {
        hours,
        ...(typeof args.tool === 'string' && args.tool.trim() !== '' ? { tool: args.tool.trim().slice(0, 60) } : {}),
        ...(args.asked === true ? { asked: true } : {}),
        ...(args.failed === true ? { failed: true } : {}),
      }
      let events: LoggedEvent[]
      try {
        events = read(hours)
      } catch (error) {
        return { ok: false, message: `Could not read the Ledger: ${error instanceof Error ? error.message : String(error)}` }
      }
      return { ok: true, message: ledgerReport(ledgerRows(events, f), f, zone(), args.limit ?? 30) }
    },
  }))
}
