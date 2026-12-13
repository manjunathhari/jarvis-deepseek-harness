/**
 * disk_info: one read-only tool that answers "how much disk is left" with real
 * numbers — total/used/free per mount (GB to one decimal, per-cent used, capped
 * at the four largest, deduped by device) and the five biggest folders under
 * /data (root overridable), as one short plain-text block.
 *
 * Kept free of DSH imports (except defineTool/Context, inside
 * registerDiskInfoTool) so the tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync, statfsSync, type Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldEventLoop } from 'node:timers/promises'

export interface MountReading { mount: string; total: number | null; free: number | null }
export interface FolderReading { name: string; bytes: number }

export interface DiskInfoReadings {
  mounts: MountReading[]
  folders: FolderReading[]
  partial: boolean
  partialReason?: string
  rootMissing: boolean
  root: string
}

const finite = (v: number): number | null => (Number.isFinite(v) ? v : null)

/** /proc/self/mounts escapes space, tab, newline and backslash as \040 \011 \012 \134. */
function unescapeMount(s: string): string {
  return s.replace(/\\(040|011|012|134)/g, (_, oct: string) => (oct === '134' ? '\\' : String.fromCharCode(Number.parseInt(oct, 8))))
}

/** Filesystem types that are in-memory or kernel bookkeeping, never real disk. */
const PSEUDO_FS = new Set([
  'proc', 'sysfs', 'sys', 'devpts', 'devtmpfs', 'tmpfs', 'cgroup', 'cgroup2',
  'squashfs', 'mqueue', 'securityfs', 'debugfs', 'tracefs', 'configfs', 'pstore',
  'binfmt_misc', 'autofs', 'hugetlbfs', 'ramfs', 'fusectl', 'rpc_pipefs',
])

/**
 * Real disk mounts from /proc/self/mounts: pseudo filesystems dropped, `overlay`
 * kept but deduped by device (which collapses the /etc/hosts-style overlay
 * duplicates), each statfs'd for total/free, sorted by total descending. Never
 * throws: every read and statfs is wrapped.
 */
export function readMounts(): MountReading[] {
  let lines: string[]
  try {
    lines = readFileSync('/proc/self/mounts', 'utf8').trim().split('\n').filter(l => l !== '')
  } catch {
    return []
  }
  const seen = new Set<string>()
  const mounts: MountReading[] = []
  for (const line of lines) {
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const [device, mount, fstype] = [unescapeMount(parts[0]), unescapeMount(parts[1]), parts[2]] as [string, string, string]
    if (PSEUDO_FS.has(fstype)) continue
    if (seen.has(device)) continue
    seen.add(device)
    let total: number | null = null
    let free: number | null = null
    try {
      const s = statfsSync(mount)
      total = finite(s.bsize * s.blocks)
      free = finite(s.bsize * s.bavail)
    } catch { /* keep null */ }
    mounts.push({ mount, total, free })
  }
  return mounts.sort((a, b) => (b.total ?? -1) - (a.total ?? -1))
}

export interface FolderWalkOptions {
  /** Directory depth to descend below each immediate subdirectory (default 3). */
  maxDepth?: number
  /** Wall-clock budget in ms before the walk stops (default 1500). */
  budgetMs?: number
  /** Entry cap before the walk stops (default 20,000). */
  maxEntries?: number
}

export interface FolderWalkResult {
  folders: FolderReading[]
  partial: boolean
  partialReason?: string
  rootMissing: boolean
}

interface WalkState {
  started: number
  budgetMs: number
  maxEntries: number
  entries: number
  hit: 'time' | 'entries' | null
  sinceYield: number
}

/** Budget/cap check plus a cooperative yield to the event loop every 256 entries. */
async function checkpoint(state: WalkState): Promise<boolean> {
  if (state.hit !== null) return false
  if (Date.now() - state.started >= state.budgetMs) { state.hit = 'time'; return false }
  if (state.entries >= state.maxEntries) { state.hit = 'entries'; return false }
  state.sinceYield += 1
  if (state.sinceYield >= 256) {
    state.sinceYield = 0
    await yieldEventLoop()
  }
  return true
}

/** Sum file sizes in `path`'s tree down to `levels` directory levels (path is level 1). */
async function dirSize(path: string, levels: number, state: WalkState): Promise<number> {
  if (levels <= 0 || state.hit !== null) return 0
  let dirents: Dirent[]
  try {
    dirents = await readdir(path, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const d of dirents) {
    state.entries += 1
    if (!(await checkpoint(state))) break
    const full = join(path, d.name)
    if (d.isFile()) {
      try {
        total += (await lstat(full)).size
      } catch { /* skip */ }
    } else if (d.isDirectory() && levels > 1) {
      total += await dirSize(full, levels - 1, state)
    }
  }
  return total
}

/**
 * The five biggest immediate subdirectories of `root` by summed file size, walked
 * cooperatively (async reads, yield every 256 entries) within a wall-clock budget
 * and entry cap. On hitting either it stops and reports `partial` with a reason;
 * a missing/unreadable root reports `rootMissing`. Never throws.
 */
export async function readFolderSizes(root: string, opts: FolderWalkOptions = {}): Promise<FolderWalkResult> {
  const maxDepth = opts.maxDepth ?? 3
  const budgetMs = opts.budgetMs ?? 1500
  const maxEntries = opts.maxEntries ?? 20_000
  const state: WalkState = { started: Date.now(), budgetMs, maxEntries, entries: 0, hit: null, sinceYield: 0 }

  let dirents: Dirent[]
  try {
    dirents = await readdir(root, { withFileTypes: true })
  } catch {
    return { folders: [], partial: false, rootMissing: true }
  }

  const folders: FolderReading[] = []
  for (const d of dirents) {
    state.entries += 1
    if (!(await checkpoint(state))) break
    if (d.isDirectory()) {
      folders.push({ name: d.name, bytes: await dirSize(join(root, d.name), maxDepth, state) })
    }
  }

  const partial = state.hit !== null
  const partialReason = state.hit === 'time' ? 'stopped after 1.5 s' : state.hit === 'entries' ? 'stopped after 20,000 entries' : undefined
  return {
    folders: folders.sort((a, b) => b.bytes - a.bytes),
    partial,
    ...(partialReason === undefined ? {} : { partialReason }),
    rootMissing: false,
  }
}

/** Mounts plus folder walk in one reading. Never throws: each reader reports its own absence. */
export async function readDiskInfo(root: string, opts: FolderWalkOptions = {}): Promise<DiskInfoReadings> {
  const walk = await readFolderSizes(root, opts)
  return {
    mounts: readMounts(),
    folders: walk.folders,
    partial: walk.partial,
    ...(walk.partialReason === undefined ? {} : { partialReason: walk.partialReason }),
    rootMissing: walk.rootMissing,
    root,
  }
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/** One mount line, e.g. `/ 63.0 GB total, 22.0 GB used, 41.0 GB free (35% used)`. */
export function formatMount(m: MountReading): string {
  if (m.total === null || m.free === null || m.total <= 0) return `${m.mount} size not available`
  const used = m.total - m.free
  const pct = Math.round((used / m.total) * 100)
  return `${m.mount} ${gb(m.total)} total, ${gb(used)} used, ${gb(m.free)} free (${pct}% used)`
}

/** The biggest folders, sorted descending and capped at `limit` (default 5). */
export function biggestFolders(folders: FolderReading[], limit = 5): FolderReading[] {
  return [...folders].sort((a, b) => b.bytes - a.bytes).slice(0, limit)
}

/** One short block: mount lines (cap 4, "and N more"), the folder line, a partial note. */
export function describeDisk(r: DiskInfoReadings): string {
  const lines: string[] = []
  if (r.mounts.length === 0) {
    lines.push('No disk mounts available')
  } else {
    lines.push(...r.mounts.slice(0, 4).map(formatMount))
    if (r.mounts.length > 4) lines.push(`and ${r.mounts.length - 4} more`)
  }
  if (r.rootMissing) {
    lines.push(`${r.root} missing or unreadable`)
  } else {
    const folders = biggestFolders(r.folders, 5)
    lines.push(folders.length === 0 ? `No folders under ${r.root}` : `Biggest under ${r.root}: ${folders.map(f => f.name).join(', ')}`)
  }
  if (r.partial) lines.push(`partial: ${r.partialReason ?? 'walk stopped early'}`)
  return lines.join('\n')
}

export const DISK_INFO_RULES = `Server disk: when Dan asks about the server's disk space or what is filling it up (mounts, used and free space, the biggest folders under /data), call disk_info instead of running shell commands like df or du, and read its result back plainly; add no more than one sentence of your own.`

export interface DiskInfoHost {
  /** Override for tests: the readings to report; default reads the live system. */
  read?(): DiskInfoReadings | Promise<DiskInfoReadings>
  /** The folder tree to report the biggest subdirectories of (default "/data"). */
  root?: string
}

export function registerDiskInfoTool(ctx: Context, host: DiskInfoHost = {}): void {
  ctx.tools.register(defineTool({
    name: 'disk_info',
    description: 'Report the server\'s disk space: total, used and free per real mount (GB, per-cent used, largest first) and the five biggest folders under /data. Read-only, no approval needed.',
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
      const readings = host.read !== undefined ? await host.read() : await readDiskInfo(host.root ?? '/data')
      return { ok: true, message: describeDisk(readings) }
    },
  }))
}
