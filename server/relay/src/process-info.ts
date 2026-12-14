/**
 * process_info: one read-only tool that answers "what is using the server's memory
 * or CPU" with the 5 processes using the most memory and the 5 using the most CPU,
 * one short line each (`name %CPU MB`), read straight from /proc — never a shell.
 *
 * Only /proc/<pid>/stat (the name and CPU tick counters), /proc/<pid>/status (VmRSS)
 * and /proc/uptime are read. /proc/<pid>/cmdline is deliberately never touched, so
 * command lines (and any secrets in them) never leave the machine.
 *
 * Kept free of DSH imports (except defineTool/Context, inside
 * registerProcessInfoTool) so the tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The unit of the utime/stime/starttime fields in /proc/<pid>/stat: Linux USER_HZ,
 * fixed at 100 ticks per second (see proc_pid_stat(5)). Not the wall-clock HZ.
 */
const CLK_TCK = 100

export interface ProcessStat {
  comm: string
  utime: number
  stime: number
  starttime: number
}

export interface ProcessReading {
  pid: number
  name: string
  memoryMb: number | null
  cpuPercent: number | null
}

export interface ProcessInfoReadings {
  byMemory: ProcessReading[]
  byCpu: ProcessReading[]
  unreadable: boolean
  cpuUnknown: boolean
}

/**
 * The name and CPU tick counters from one /proc/<pid>/stat line. The name sits between
 * the first '(' and the *last* ')' (a name may itself contain parens); utime/stime/
 * starttime are fields 14/15/22, i.e. rest[11]/rest[12]/rest[19] after the closing ')'
 * (rest[0] is the state). Null when the line does not parse.
 */
export function parseStat(line: string): ProcessStat | null {
  const open = line.indexOf('(')
  const close = line.lastIndexOf(')')
  if (open < 0 || close <= open) return null
  const comm = line.slice(open + 1, close)
  const rest = line.slice(close + 2).split(/\s+/)
  const utime = Number(rest[11])
  const stime = Number(rest[12])
  const starttime = Number(rest[19])
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || !Number.isFinite(starttime)) return null
  return { comm, utime, stime, starttime }
}

/** VmRSS from /proc/<pid>/status text, in kB; null when absent or unreadable. */
export function parseStatus(text: string): number | null {
  const match = /^VmRSS:\s*(\d+)\s*kB$/m.exec(text)
  if (match === null) return null
  const kb = Number.parseInt(match[1], 10)
  return Number.isNaN(kb) ? null : kb
}

/** Uptime in seconds from /proc/uptime text (the first token); null when unreadable. */
export function parseUptime(text: string): number | null {
  const first = text.trim().split(/\s+/)[0]
  const seconds = Number.parseFloat(first)
  return Number.isNaN(seconds) ? null : seconds
}

/**
 * The live reading from /proc: every numeric /proc/<pid> directory's name and memory,
 * plus a ps-style lifetime CPU share. Never throws; every read is wrapped, and an
 * unreadable /proc or uptime is reported honestly instead of guessed.
 *
 * %CPU is the lifetime average share of one core — `((utime+stime)/CLK_TCK) /
 * (uptime − starttime/CLK_TCK) * 100` — the same single-read figure `ps aux` shows,
 * not an instantaneous top-style sample.
 */
export function readProcessInfo(procRoot = '/proc'): ProcessInfoReadings {
  let names: string[]
  try {
    names = readdirSync(procRoot)
  } catch {
    return { byMemory: [], byCpu: [], unreadable: true, cpuUnknown: false }
  }

  let uptime: number | null = null
  let cpuUnknown = false
  try {
    uptime = parseUptime(readFileSync(join(procRoot, 'uptime'), 'utf8'))
    if (uptime === null) cpuUnknown = true
  } catch {
    cpuUnknown = true
  }

  const readings: ProcessReading[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number.parseInt(name, 10)

    let stat: ProcessStat | null = null
    try {
      stat = parseStat(readFileSync(join(procRoot, name, 'stat'), 'utf8'))
    } catch {
      stat = null
    }
    if (stat === null) continue

    let memoryMb: number | null = null
    try {
      const kb = parseStatus(readFileSync(join(procRoot, name, 'status'), 'utf8'))
      memoryMb = kb === null ? null : Math.round(kb / 1024)
    } catch {
      memoryMb = null
    }

    let cpuPercent: number | null = null
    if (uptime !== null) {
      const elapsed = uptime - stat.starttime / CLK_TCK
      if (elapsed > 0) {
        const pct = ((stat.utime + stat.stime) / CLK_TCK / elapsed) * 100
        if (Number.isFinite(pct)) cpuPercent = pct
      }
    }

    readings.push({ pid, name: stat.comm, memoryMb, cpuPercent })
  }

  const byMemory = readings
    .filter(r => r.memoryMb !== null)
    .sort((a, b) => (b.memoryMb as number) - (a.memoryMb as number))
    .slice(0, 5)
  const byCpu = readings
    .filter(r => r.cpuPercent !== null)
    .sort((a, b) => (b.cpuPercent as number) - (a.cpuPercent as number))
    .slice(0, 5)
  return { byMemory, byCpu, unreadable: false, cpuUnknown }
}

const pct = (n: number | null): string => (n === null ? '?' : n.toFixed(1))

/**
 * Two short sections: `Most memory:` then `Most CPU:`, each a line of `name X.X% NNN MB`.
 * Honest when /proc or uptime is unreadable: a plain "not available" / "not known" line,
 * never invented numbers.
 */
export function describeProcesses(r: ProcessInfoReadings): string {
  if (r.unreadable) return 'Process list not available: /proc is unreadable.'
  const lines: string[] = ['Most memory:']
  if (r.byMemory.length === 0) {
    lines.push('none')
  } else {
    lines.push(...r.byMemory.map(p => `${p.name} ${pct(p.cpuPercent)}% ${p.memoryMb} MB`))
  }
  lines.push('Most CPU:')
  if (r.cpuUnknown) {
    lines.push('not known (uptime unreadable)')
  } else if (r.byCpu.length === 0) {
    lines.push('none')
  } else {
    lines.push(...r.byCpu.map(p => `${p.name} ${pct(p.cpuPercent)}% ${p.memoryMb} MB`))
  }
  return lines.join('\n')
}

export const PROCESS_INFO_RULES = `Server processes: when Dan asks what is using the most memory or CPU on the server, call process_info instead of running ps or top, and read its lines back plainly; add no more than one sentence of your own.`

export interface ProcessInfoHost {
  /** Override for tests: the readings to report; default reads /proc. */
  read?(): ProcessInfoReadings
}

export function registerProcessInfoTool(ctx: Context, host: ProcessInfoHost = {}): void {
  ctx.tools.register(defineTool({
    name: 'process_info',
    description: 'Report the 5 processes using the most memory and the 5 using the most CPU on the server, one short line each (name, percent CPU, MB). Read-only, no approval needed.',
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
      const reading = host.read?.() ?? readProcessInfo()
      return { ok: true, message: describeProcesses(reading) }
    },
  }))
}
