/**
 * device_info: one read-only tool that answers "how is the server doing" with real
 * numbers — server uptime, load average (1/5/15 min) and free disk space on the
 * workspace filesystem, as one short plain-English block.
 *
 * Kept free of DSH imports (except defineTool/Context, inside
 * registerDeviceInfoTool) so the tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync, statfsSync } from 'node:fs'
import { availableParallelism } from 'node:os'

export interface UptimeReading { seconds: number | null }
export interface LoadReading { one: number | null; five: number | null; fifteen: number | null; cores: number | null }
export interface DiskReading { total: number | null; free: number | null }

export interface DeviceReadings {
  uptime: UptimeReading
  load: LoadReading
  disk: DiskReading
}

const finite = (v: number): number | null => (Number.isFinite(v) ? v : null)

/** Uptime in seconds from /proc/uptime, or null when it cannot be read. Never throws. */
export function readUptime(): UptimeReading {
  try {
    const text = readFileSync('/proc/uptime', 'utf8')
    return { seconds: finite(Number.parseFloat(text.trim().split(/\s+/)[0] ?? '')) }
  } catch {
    return { seconds: null }
  }
}

/** Load average (1/5/15) from /proc/loadavg and the CPU core count. Never throws. */
export function readLoad(): LoadReading {
  let cores: number | null = null
  try { cores = availableParallelism() } catch { /* keep null */ }
  try {
    const text = readFileSync('/proc/loadavg', 'utf8')
    const [one, five, fifteen] = text.trim().split(/\s+/).map(Number)
    return { one: finite(one), five: finite(five), fifteen: finite(fifteen), cores }
  } catch {
    return { one: null, five: null, fifteen: null, cores }
  }
}

/** Free and total space (bytes) of the filesystem that holds `path`, or nulls. Never throws. */
export function readDisk(path: string): DiskReading {
  try {
    const s = statfsSync(path)
    return { total: finite(s.bsize * s.blocks), free: finite(s.bsize * s.bavail) }
  } catch {
    return { total: null, free: null }
  }
}

function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const days = Math.floor(s / 86400)
  const hours = Math.floor((s % 86400) / 3600)
  const mins = Math.floor((s % 3600) / 60)
  if (days > 0) return `${days} ${days === 1 ? 'day' : 'days'} ${hours} h`
  if (hours > 0) return `${hours} h ${mins} min`
  if (mins > 0) return `${mins} min`
  return `${s} s`
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/** One short block, e.g. `Uptime 3 days 4 h · Load 0.42 0.31 0.28 (4 cores) · Disk 41.2 GB free of 63.0 GB (35% used)`. */
export function describeDevice(r: DeviceReadings): string {
  const parts: string[] = []
  const u = r.uptime.seconds
  parts.push(u === null ? 'Uptime not available' : `Uptime ${duration(u)}`)
  const { one, five, fifteen, cores } = r.load
  if (one === null || five === null || fifteen === null) {
    parts.push('Load not available')
  } else {
    parts.push(`Load ${one.toFixed(2)} ${five.toFixed(2)} ${fifteen.toFixed(2)}${cores === null ? '' : ` (${cores} cores)`}`)
  }
  const { total, free } = r.disk
  if (total === null || free === null || total <= 0) {
    parts.push('Disk not available')
  } else {
    const used = Math.round(((total - free) / total) * 100)
    parts.push(`Disk ${gb(free)} free of ${gb(total)} (${used}% used)`)
  }
  return parts.join(' · ')
}

/** All three live readings at once. Never throws: each reader reports its own null. */
export function readDeviceInfo(diskPath: string): DeviceReadings {
  return { uptime: readUptime(), load: readLoad(), disk: readDisk(diskPath) }
}

export const DEVICE_INFO_RULES = `Server status: when Dan asks how the server is doing (uptime, load, free disk space), call device_info instead of running shell commands, and read its one line back plainly; add no more than one sentence of your own.`

export interface DeviceInfoHost {
  /** Override for tests: the readings to report; default reads the live system. */
  read?(): DeviceReadings
  /** The filesystem to report free space on (default "."). */
  diskPath?: string
}

export function registerDeviceInfoTool(ctx: Context, host: DeviceInfoHost = {}): void {
  ctx.tools.register(defineTool({
    name: 'device_info',
    description: 'Report the server\'s own numbers: uptime, load average (1/5/15 minutes) and free disk space on the workspace filesystem, as one short line. Read-only, no approval needed.',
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
      const readings = host.read?.() ?? readDeviceInfo(host.diskPath ?? '.')
      return { ok: true, message: describeDevice(readings) }
    },
  }))
}
