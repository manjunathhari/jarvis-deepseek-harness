/**
 * Keeping the PC's and the phone's Dan folders the same (docs/pc-folder.md, "Sync").
 *
 * While both devices are connected and the user switched sync on in Settings
 * on BOTH, the relay compares the two folders (on connect, then every half
 * minute) and copies what differs, piece by piece, through memory only:
 * nothing is stored on the server. The devices enforce every rule themselves
 * (app/dan-files/src/sync.rs): switch, path guard, protected names, 25 MB,
 * fingerprints, bins, audit log. This file only decides what to copy.
 *
 * Each device sends its folder and its "base" (what both held after the last
 * sync), so a file missing on one side can be told apart: deleted there since
 * the last sync (delete it here too, into the bin), or new on the other side
 * (copy it over). When both sides changed the same file, the newer one wins
 * and the other is kept beside it as "name (phone copy).ext" on both devices.
 */

import type { DeskAnswer } from './tools.js'

export type Side = 'pc' | 'phone'
export const SYNC_OPS = ['sync_manifest', 'sync_get', 'sync_put', 'sync_mkdir', 'sync_delete', 'sync_rename', 'sync_base'] as const
export type SyncOp = typeof SYNC_OPS[number]

/** One path as a device reports it. k: "d" (folder), a file's fingerprint, or null (not there). b: the base. */
export interface Entry { p: string; k: string | null; b: string | null; s?: number; m?: number; x?: string }

export type Step =
  | { op: 'mkdir'; on: Side; path: string }
  | { op: 'copy'; from: Side; to: Side; path: string; expect: string }
  | { op: 'rename'; on: Side; path: string; to: string; expect: string }
  | { op: 'delete'; on: Side; path: string; expect: string }

export interface Plan { steps: Step[]; skipped: Array<{ path: string; why: string }> }

/** More deletes than this in one round, and more than half the files, are not trusted. */
export const MASS_DELETE = 20

const other = (side: Side): Side => (side === 'pc' ? 'phone' : 'pc')
const parentsOf = (path: string): string[] => {
  const parts = path.split('/')
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
}
const isUnder = (path: string, dir: string) => path.startsWith(`${dir}/`)

/** "plan.md" -> "plan (phone copy).md", numbered if that name is taken. */
export function conflictName(path: string, side: Side, taken: (p: string) => boolean): string {
  const slash = path.lastIndexOf('/')
  const dir = slash >= 0 ? path.slice(0, slash + 1) : ''
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let n = 1; ; n++) {
    const candidate = `${dir}${stem} (${side} copy${n === 1 ? '' : ` ${n}`})${ext}`
    if (!taken(candidate)) return candidate
  }
}

/**
 * What to do so both folders end up the same. Pure: the tests drive it directly.
 * A base the two devices disagree on counts as unknown, which never deletes:
 * bringing a file back is better than losing one.
 */
export function plan(pc: Entry[], phone: Entry[]): Plan {
  const byPath = (list: Entry[]) => new Map(list.map(e => [e.p, e]))
  const sides = { pc: byPath(pc), phone: byPath(phone) }
  const paths = [...new Set([...sides.pc.keys(), ...sides.phone.keys()])].sort()
  const skipped: Plan['skipped'] = []
  const skip = new Set<string>()

  // Names that differ only in capitals are one file on Windows: leave them alone.
  const lower = new Map<string, string>()
  for (const path of paths) {
    const seen = lower.get(path.toLowerCase())
    if (seen !== undefined && seen !== path) {
      for (const p of [seen, path]) if (!skip.has(p)) { skip.add(p); skipped.push({ path: p, why: 'another name differs only in capitals' }) }
    } else lower.set(path.toLowerCase(), path)
  }

  const cur = (side: Side, path: string) => sides[side].get(path)?.k ?? null
  const baseOf = (path: string): string | null | undefined => {
    const a = sides.pc.get(path)?.b ?? null
    const b = sides.phone.get(path)?.b ?? null
    return a === b ? a : undefined
  }
  const mtime = (side: Side, path: string) => sides[side].get(path)?.m ?? 0
  const taken = (p: string) => sides.pc.has(p) || sides.phone.has(p) || reserved.has(p)
  const reserved = new Set<string>()

  const copies: Step[] = []
  const mkdirs: Step[] = []
  const renames: Step[] = []
  const deletes: Array<{ on: Side; path: string; expect: string }> = []

  for (const path of paths) {
    if (skip.has(path)) continue
    const why = sides.pc.get(path)?.x ?? sides.phone.get(path)?.x
    if (why !== undefined) { skipped.push({ path, why }); continue }
    const a = cur('pc', path)
    const c = cur('phone', path)
    if (a === c) continue
    const base = baseOf(path)
    if (a !== null && c !== null) {
      if ((a === 'd') !== (c === 'd')) { skipped.push({ path, why: 'a folder on one device and a file on the other' }); continue }
      if (base === a) { copies.push({ op: 'copy', from: 'phone', to: 'pc', path, expect: a }); continue }
      if (base === c) { copies.push({ op: 'copy', from: 'pc', to: 'phone', path, expect: c }); continue }
      // Both changed: the newer wins; the other is kept, under its device's name, on both.
      const winner: Side = mtime('phone', path) > mtime('pc', path) ? 'phone' : 'pc'
      const loser = other(winner)
      const keep = conflictName(path, loser, taken)
      reserved.add(keep)
      const loserHash = loser === 'pc' ? a : c
      renames.push({ op: 'rename', on: loser, path, to: keep, expect: loserHash })
      copies.push({ op: 'copy', from: winner, to: loser, path, expect: 'none' })
      copies.push({ op: 'copy', from: loser, to: winner, path: keep, expect: 'none' })
      continue
    }
    const has: Side = a !== null ? 'pc' : 'phone'
    const value = (a ?? c) as string
    if (base === value) {
      // The other device deleted it since the last sync.
      deletes.push({ on: has, path, expect: value })
    } else if (value === 'd') {
      mkdirs.push({ op: 'mkdir', on: other(has), path })
    } else {
      copies.push({ op: 'copy', from: has, to: other(has), path, expect: 'none' })
    }
  }

  // Most of one side vanishing at once looks like a folder swapped or emptied by mistake, not
  // a tidy-up: bring the files back from the other side instead of binning them there.
  for (const side of ['pc', 'phone'] as Side[]) {
    const files = [...sides[side].values()].filter(x => x.k !== null && x.k !== 'd').length
    const going = deletes.filter(d => d.on === side && d.expect !== 'd')
    if (going.length > MASS_DELETE && going.length * 2 > files) {
      for (const d of deletes.filter(d => d.on === side)) {
        if (d.expect === 'd') mkdirs.push({ op: 'mkdir', on: other(side), path: d.path })
        else copies.push({ op: 'copy', from: side, to: other(side), path: d.path, expect: 'none' })
      }
      skipped.push({ path: '.', why: `${going.length} files were missing on the ${other(side)} at once, so they were copied back instead of deleted` })
      deletes.splice(0, deletes.length, ...deletes.filter(d => d.on !== side))
    }
  }

  // A folder is deleted only if nothing under it stays: a file new on one side keeps it (and brings it back).
  const goes = new Set(deletes.map(d => `${d.on}:${d.path}`))
  const stays = (path: string) => {
    if (skip.has(path)) return true
    for (const side of ['pc', 'phone'] as Side[]) if (cur(side, path) !== null && !goes.has(`${side}:${path}`)) return true
    return false
  }
  const keptDirs = new Set<string>()
  for (const d of deletes) {
    if (d.expect !== 'd') continue
    if (paths.some(p => isUnder(p, d.path) && stays(p))) keptDirs.add(`${d.on}:${d.path}`)
  }
  const fileDeletes: Step[] = []
  const dirDeletes: Step[] = []
  for (const d of deletes) {
    if (keptDirs.has(`${d.on}:${d.path}`)) {
      mkdirs.push({ op: 'mkdir', on: other(d.on), path: d.path })
      continue
    }
    // A file whose folder is being brought back stays deleted; nothing to add.
    ;(d.expect === 'd' ? dirDeletes : fileDeletes).push({ op: 'delete', on: d.on, path: d.path, expect: d.expect })
  }
  // A file copied into a folder makes the folder on the way; deeper folders go first when deleting.
  mkdirs.sort((x, y) => x.path.localeCompare(y.path))
  dirDeletes.sort((x, y) => y.path.split('/').length - x.path.split('/').length || y.path.localeCompare(x.path))
  // Drop a mkdir that a copy into it already covers.
  const copied = new Set(copies.flatMap(s => (s.op === 'copy' ? parentsOf(s.path).map(p => `${s.to}:${p}`) : [])))
  const neededMkdirs = mkdirs.filter(s => s.op === 'mkdir' && !copied.has(`${s.on}:${s.path}`))
  return { steps: [...renames, ...neededMkdirs, ...copies, ...fileDeletes, ...dirDeletes], skipped }
}

/** Sends one sync op to a device and waits for its answer. */
export type SyncCall = (side: Side, op: SyncOp, args: Record<string, unknown>) => Promise<DeskAnswer>

export interface SyncReport {
  ran: boolean
  /** Why it did not run (switched off on a device, folder too big...). */
  why?: string
  done: number
  failed: Array<{ step: Step; error: string }>
  skipped: Plan['skipped']
}

async function manifest(call: SyncCall, side: Side): Promise<Entry[] | string> {
  const out: Entry[] = []
  let from = 0
  for (let page = 0; page < 500; page++) {
    const answer = await call(side, 'sync_manifest', { from })
    if (!answer.ok) return answer.error ?? 'no answer'
    const data = answer.data as { entries?: Entry[]; next?: number | null } | undefined
    out.push(...(data?.entries ?? []))
    if (typeof data?.next !== 'number') return out
    from = data.next
  }
  return 'the folder list did not end'
}

async function copy(call: SyncCall, step: Extract<Step, { op: 'copy' }>): Promise<string | undefined> {
  let offset = 0
  let sha = ''
  let modified: number | undefined
  for (let piece = 0; piece < 1_000; piece++) {
    const got = await call(step.from, 'sync_get', { path: step.path, offset })
    if (!got.ok) return got.error
    const d = got.data as { data: string; done: boolean; sha256?: string; modified?: number }
    if (offset === 0) { sha = d.sha256 ?? ''; modified = d.modified }
    const args: Record<string, unknown> = { path: step.path, offset, data: d.data }
    if (d.done) Object.assign(args, { final: true, sha256: sha, expect: step.expect, ...(modified === undefined ? {} : { modified }) })
    const put = await call(step.to, 'sync_put', args)
    if (!put.ok) return put.error
    if (d.done) return undefined
    offset += Buffer.from(d.data, 'base64').length
  }
  return 'the file did not end'
}

async function runStep(call: SyncCall, step: Step): Promise<string | undefined> {
  switch (step.op) {
    case 'copy': return await copy(call, step)
    case 'mkdir': { const r = await call(step.on, 'sync_mkdir', { path: step.path }); return r.ok ? undefined : r.error }
    case 'rename': { const r = await call(step.on, 'sync_rename', { path: step.path, to: step.to, expect: step.expect }); return r.ok ? undefined : r.error }
    case 'delete': { const r = await call(step.on, 'sync_delete', { path: step.path, expect: step.expect }); return r.ok ? undefined : r.error }
  }
}

/** What both folders hold now, plus the old base for paths that still differ (a failed step is tried again, not mistaken for a new file). */
export function newBase(pc: Entry[], phone: Entry[]): Record<string, string> {
  const a = new Map(pc.map(e => [e.p, e]))
  const b = new Map(phone.map(e => [e.p, e]))
  const base: Record<string, string> = {}
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path)
    const y = b.get(path)
    const k1 = x?.k ?? null
    const k2 = y?.k ?? null
    if (k1 !== null && k1 === k2) base[path] = k1
    else if (x?.b != null && x.b === (y?.b ?? null)) base[path] = x.b
  }
  return base
}

const sameBase = (list: Entry[], base: Record<string, string>) => {
  const had = list.filter(e => e.b !== null)
  return had.length === Object.keys(base).length && had.every(e => base[e.p] === e.b)
}

/** One round: compare, copy, then record the new base on both devices. */
export async function syncOnce(call: SyncCall): Promise<SyncReport> {
  const [pc, phone] = await Promise.all([manifest(call, 'pc'), manifest(call, 'phone')])
  if (typeof pc === 'string') return { ran: false, why: `PC: ${pc}`, done: 0, failed: [], skipped: [] }
  if (typeof phone === 'string') return { ran: false, why: `phone: ${phone}`, done: 0, failed: [], skipped: [] }
  const { steps, skipped } = plan(pc, phone)
  const failed: SyncReport['failed'] = []
  for (const step of steps) {
    const error = await runStep(call, step)
    if (error !== undefined) failed.push({ step, error })
  }
  let [pcNow, phoneNow] = [pc, phone]
  if (steps.length > 0) {
    const [x, y] = await Promise.all([manifest(call, 'pc'), manifest(call, 'phone')])
    if (typeof x === 'string' || typeof y === 'string') return { ran: true, done: steps.length - failed.length, failed, skipped }
    ;[pcNow, phoneNow] = [x, y]
  }
  const base = newBase(pcNow, phoneNow)
  if (!sameBase(pcNow, base) || !sameBase(phoneNow, base)) {
    await Promise.all([call('pc', 'sync_base', { entries: base }), call('phone', 'sync_base', { entries: base })])
  }
  return { ran: true, done: steps.length - failed.length, failed, skipped }
}

/** One line for the server log (paths only, never contents). */
export function summary(r: SyncReport): string {
  if (!r.ran) return `sync not run: ${r.why}`
  const parts = [`${r.done} change${r.done === 1 ? '' : 's'}`]
  if (r.failed.length > 0) parts.push(`${r.failed.length} failed (${r.failed.slice(0, 3).map(f => `${f.step.path}: ${f.error}`).join('; ')})`)
  if (r.skipped.length > 0) parts.push(`${r.skipped.length} left out`)
  return `sync: ${parts.join(', ')}`
}
