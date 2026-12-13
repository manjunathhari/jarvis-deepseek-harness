/**
 * memory_info: one read-only tool that answers "how much memory does the server have"
 * with real numbers — total and available RAM and swap used of total, read from
 * /proc/meminfo, as one short plain-English line.
 *
 * Kept free of DSH imports (except defineTool/Context, inside
 * registerMemoryInfoTool) so the tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync } from 'node:fs'

export interface MemoryReading {
  total: number | null
  available: number | null
  swapTotal: number | null
  swapFree: number | null
}

/** A "N kB" token to bytes; NaN or an empty token becomes null. */
const kb = (token: string): number | null => {
  const n = Number.parseInt(token, 10)
  return Number.isNaN(n) ? null : n * 1024
}

/** MemTotal/MemAvailable/SwapTotal/SwapFree from /proc/meminfo text, in bytes. Never throws. */
export function parseMeminfo(text: string): MemoryReading {
  let total: number | null = null
  let available: number | null = null
  let swapTotal: number | null = null
  let swapFree: number | null = null
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s*(\S+)/.exec(line)
    if (match === null) continue
    const value = kb(match[2])
    if (match[1] === 'MemTotal') total = value
    else if (match[1] === 'MemAvailable') available = value
    else if (match[1] === 'SwapTotal') swapTotal = value
    else if (match[1] === 'SwapFree') swapFree = value
  }
  return { total, available, swapTotal, swapFree }
}

/** The live reading from /proc/meminfo; all-null when the file cannot be read. Never throws. */
export function readMeminfo(path = '/proc/meminfo'): MemoryReading {
  try {
    return parseMeminfo(readFileSync(path, 'utf8'))
  } catch {
    return { total: null, available: null, swapTotal: null, swapFree: null }
  }
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/** One short line, e.g. `Memory 3.1 GB free of 7.8 GB (60% used) · Swap 0.2 GB of 2.0 GB`. */
export function describeMemory(r: MemoryReading): string {
  const parts: string[] = []
  const { total, available, swapTotal, swapFree } = r
  if (total === null || available === null || total <= 0) {
    parts.push('Memory not known')
  } else {
    const used = Math.round(((total - available) / total) * 100)
    parts.push(`Memory ${gb(available)} free of ${gb(total)} (${used}% used)`)
  }
  if (swapTotal === null) {
    parts.push('Swap not known')
  } else if (swapTotal === 0) {
    parts.push('no swap')
  } else if (swapFree === null) {
    parts.push('Swap not known')
  } else {
    parts.push(`Swap ${gb(Math.max(0, swapTotal - swapFree))} of ${gb(swapTotal)}`)
  }
  return parts.join(' · ')
}

export const MEMORY_INFO_RULES = `Server memory: when Dan asks how much memory the server has (RAM or swap), call memory_info instead of running free or reading /proc/meminfo, and read its one line back plainly; add no more than one sentence of your own.`

export interface MemoryInfoHost {
  /** Override for tests: the readings to report; default reads /proc/meminfo. */
  read?(): MemoryReading
}

export function registerMemoryInfoTool(ctx: Context, host: MemoryInfoHost = {}): void {
  ctx.tools.register(defineTool({
    name: 'memory_info',
    description: 'Report the server\'s memory: total and available RAM and swap usage, as one short line. Read-only, no approval needed.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    async execute() {
      const reading = host.read?.() ?? readMeminfo()
      return { ok: true, message: describeMemory(reading) }
    },
  }))
}
