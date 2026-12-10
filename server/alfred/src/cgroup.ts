/**
 * This container's own CPU and memory limits and use, from its cgroup (Linux). Read-only:
 * a few small files under /sys/fs/cgroup. The same reader is in relay/src/cgroup.ts (keep the two alike), so the
 * board (Sightglass `resources`) can say what Alfred's box has and uses, not only Dan's.
 */

import { readFileSync } from 'node:fs'

export interface CgroupUse {
  /** CPUs the container may use (cpu.max quota / period), or null for no limit. */
  cpuLimit: number | null
  /** Its share when CPUs are contended (cgroup v2 cpu.weight, 1 to 10000, default 100). */
  cpuWeight?: number
  /** CPUs in use, averaged over the sample (e.g. 0.42 = 42 % of one CPU). */
  cpuUsed?: number
  memLimit: number | null
  memUsed?: number
  /** Where the numbers came from. */
  source: 'cgroup v2' | 'cgroup v1'
}

const read = (root: string, f: string): string | undefined => {
  try { return readFileSync(`${root}/${f}`, 'utf8').trim() } catch { return undefined }
}
const num = (s: string | undefined): number | undefined => {
  if (s === undefined || s === '' || s === 'max') return undefined
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

function usageMicros(root: string, v2: boolean): number | undefined {
  if (v2) {
    const m = /^usage_usec (\d+)$/m.exec(read(root, 'cpu.stat') ?? '')
    return m ? Number(m[1]) : undefined
  }
  const ns = num(read(root, 'cpuacct/cpuacct.usage'))
  return ns === undefined ? undefined : ns / 1000
}

/** One reading; `sampleMs` > 0 also measures CPU use over that long. Undefined off Linux or without a cgroup. */
export async function cgroupUse(sampleMs = 500, root = '/sys/fs/cgroup'): Promise<CgroupUse | undefined> {
  const v2 = read(root, 'cgroup.controllers') !== undefined
  let cpuLimit: number | null = null
  let memLimit: number | null = null
  let memUsed: number | undefined
  let cpuWeight: number | undefined
  if (v2) {
    const max = read(root, 'cpu.max')
    if (max === undefined && read(root, 'memory.max') === undefined) return undefined
    const [quota, period] = (max ?? 'max 100000').split(/\s+/)
    const q = num(quota)
    const p = num(period)
    if (q !== undefined && p !== undefined && p > 0) cpuLimit = Math.round((q / p) * 100) / 100
    cpuWeight = num(read(root, 'cpu.weight'))
    memLimit = num(read(root, 'memory.max')) ?? null
    memUsed = num(read(root, 'memory.current'))
  } else {
    const q = num(read(root, 'cpu/cpu.cfs_quota_us'))
    const p = num(read(root, 'cpu/cpu.cfs_period_us'))
    if (q === undefined && p === undefined && read(root, 'memory/memory.limit_in_bytes') === undefined) return undefined
    if (q !== undefined && q > 0 && p !== undefined && p > 0) cpuLimit = Math.round((q / p) * 100) / 100
    const lim = num(read(root, 'memory/memory.limit_in_bytes'))
    // v1 says "no limit" with a huge number.
    memLimit = lim !== undefined && lim < 2 ** 60 ? lim : null
    memUsed = num(read(root, 'memory/memory.usage_in_bytes'))
  }
  let cpuUsed: number | undefined
  if (sampleMs > 0) {
    const a = usageMicros(root, v2)
    const t0 = performance.now()
    await new Promise(r => setTimeout(r, sampleMs))
    const b = usageMicros(root, v2)
    const dt = (performance.now() - t0) * 1000
    if (a !== undefined && b !== undefined && dt > 0) cpuUsed = Math.round(((b - a) / dt) * 100) / 100
  }
  return {
    cpuLimit, memLimit, source: v2 ? 'cgroup v2' : 'cgroup v1',
    ...(cpuWeight === undefined ? {} : { cpuWeight }),
    ...(cpuUsed === undefined ? {} : { cpuUsed }),
    ...(memUsed === undefined ? {} : { memUsed }),
  }
}
