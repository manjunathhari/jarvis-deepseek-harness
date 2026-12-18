/**
 * Dream Stage 1 wiring: the nightly report at 03:00, and the two read-only tools
 * that let Dan show it or run it now. The pass itself lives in `dream-run.ts`.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'
import { Scheduler, parseTime, validTimeZone } from './scheduler.js'
import { latestReport, reportMarkdown } from './dream-report.js'
import { runDreamReport, type DreamHost } from './dream-run.js'
import { BACKFILL_DEFAULT_SAMPLE, BACKFILL_MAX_SAMPLE, backfillSummary, runBackfillDryRun } from './dream-backfill.js'

const DEFAULT_TIME_ZONE = 'Asia/Kolkata'
const DEFAULT_TIME = '03:00'
const MAX_SHOWN = 5_000

export interface DreamHandle { scheduler: Scheduler }

const outputSchema = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      message: { type: 'string', required: true },
    },
  },
  render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

function dreamClock(): { time: string; timeZone: string } {
  const zone = (process.env.JARVIS_DREAM_TIME_ZONE ?? '').trim()
  const timeZone = zone !== '' && validTimeZone(zone) ? zone : DEFAULT_TIME_ZONE
  const wanted = (process.env.JARVIS_DREAM_TIME ?? '').trim()
  const parsed = wanted === '' ? undefined : parseTime(wanted)
  const time = parsed === undefined ? DEFAULT_TIME : `${String(parsed.hour).padStart(2, '0')}:${String(parsed.minute).padStart(2, '0')}`
  return { time, timeZone }
}

export function registerDream(ctx: Context, host: DreamHost): DreamHandle {
  const { time, timeZone } = dreamClock()
  const scheduler = new Scheduler(join(host.dir, 'schedule.json'), Date.now, message => ctx.logger.warn(`jarvis-relay: ${message}`))
  scheduler.add({
    id: 'dream-report',
    spec: () => ({ kind: 'daily', time, timeZone }),
    run: async (slot) => { await runDreamReport(host, { now: slot, timeZone }) },
  })
  scheduler.start(30_000)

  ctx.tools.register(defineTool({
    name: 'dream_report',
    description: 'Show the latest nightly dream report: what the 03:00 tidy-up would suggest, without changing anything.',
    parameters: {},
    output: outputSchema,
    async execute() {
      const latest = latestReport(host.dir)
      if (latest === null) {
        return { ok: true, message: `No dream report yet. The first runs at ${time} (${timeZone}); say "dream now" to make one immediately.` }
      }
      const markdown = reportMarkdown(latest.report)
      const shown = markdown.length > MAX_SHOWN ? `${markdown.slice(0, MAX_SHOWN - 1)}…` : markdown
      return { ok: true, message: `${latest.report.note}\n\n${shown}\n\nReport file: ${latest.path}` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'dream_now',
    description: 'Run the nightly dream report now, in report-only mode. It reads memory and writes a report; it changes no memory. '
      + 'Only when the user asks to run the dream now.',
    parameters: {},
    output: outputSchema,
    async execute() {
      if (scheduler.isRunning('dream-report')) return { ok: false, message: 'A dream report is already running; give it a moment.' }
      try {
        await scheduler.runNow('dream-report')
      } catch (error) {
        return { ok: false, message: `The dream report could not run (${String(error).slice(0, 160)}).` }
      }
      const latest = latestReport(host.dir)
      if (latest === null) return { ok: false, message: 'The dream report ran but left no report behind.' }
      return { ok: true, message: `${latest.report.note}\n\nReport file: ${latest.path}` }
    },
  }))

  let backfillRunning = false
  ctx.tools.register(defineTool({
    name: 'dream_backfill_preview',
    description: 'Dry run over the older conversations the nightly dream never reads: one-line headlines, detail records, promotion suggestions '
      + 'and a gate/loss report (what the one-line headline would not keep, and whether the detail record meets the gate). '
      + 'Reads only; changes no memory and does not move the nightly window. '
      + 'Only when the user asks for the back-fill dry run or loss report.',
    parameters: {
      count: { type: 'integer', description: `How many of the oldest unread conversations to read, 1 to ${BACKFILL_MAX_SAMPLE} (default ${BACKFILL_DEFAULT_SAMPLE}).` },
      from: { type: 'string', description: 'Optional date (YYYY-MM-DD) to start from instead of the very first conversation.' },
    },
    output: outputSchema,
    async execute(args) {
      if (backfillRunning) return { ok: false, message: 'A back-fill dry run is already running; give it a moment.' }
      let from: number | undefined
      if (typeof args.from === 'string' && args.from.trim() !== '') {
        from = Date.parse(args.from.trim())
        if (!Number.isFinite(from)) return { ok: false, message: `"${args.from}" is not a date; use YYYY-MM-DD.` }
      }
      backfillRunning = true
      try {
        const result = await runBackfillDryRun(host, {
          timeZone,
          ...(typeof args.count === 'number' ? { sample: args.count } : {}),
          ...(from === undefined ? {} : { from }),
        })
        return { ok: true, message: `${backfillSummary(result.report)}\n\nLoss report: ${result.markdown}` }
      } catch (error) {
        return { ok: false, message: `The back-fill dry run could not run (${String(error).slice(0, 160)}).` }
      } finally {
        backfillRunning = false
      }
    },
  }))

  const next = scheduler.status('dream-report')?.next
  ctx.logger.info(`jarvis-relay: dream reports at ${time} ${timeZone}${next === undefined ? '' : ` (next ${new Date(next).toISOString()})`}; report only`)
  return { scheduler }
}
