/**
 * The change journal (Sightglass's "changes", docs/sightglass.md): what altered under Dan, with
 * times. Every few minutes, and at each start, the relay takes a snapshot of what it can see of
 * its own platform and writes one line per difference to $DSH_HOME/jarvis-changes.jsonl:
 *
 * - config: the environment's settings (JARVIS_*, SIGHTGLASS_*, DSH_*, ALFRED_*) and its keys (any *_KEY, *_TOKEN, ...). A secret's value
 *   is never kept: only a short fingerprint, so "changed" can be said without the value;
 * - setting: Dan's brain (the model route for typed and spoken replies);
 * - plugin: the profile's bundles and installed packages, with versions;
 * - image: the relay build, DSH's version and the image's commit;
 * - file: files directly in the profile folder (and one level down, not node_modules), by mtime.
 *
 * A change seen at a start happened while the relay was down: its line says so and gives the
 * window ("between A and B"), never a time it cannot know. Only this module writes the file.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type ChangeWhat = 'config' | 'setting' | 'plugin' | 'image' | 'file'

export interface ChangeRow {
  t: number
  what: ChangeWhat
  name: string
  /** "added", "removed", "0.1.0 → 0.2.0", "changed (value not kept: a secret)", "rewritten". */
  change: string
  /** Seen at a start: it changed between this time (the last look before) and t. */
  since?: number
}

export interface Snapshot {
  at: number
  /** When the journal's first look was taken (kept from snapshot to snapshot). */
  firstAt?: number
  config: Record<string, string>
  setting: Record<string, string>
  plugin: Record<string, string>
  image: Record<string, string>
  file: Record<string, number>
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|AUTH)/i
const CONFIG_NAME = /^(JARVIS|SIGHTGLASS|DSH|ALFRED)_[A-Z0-9_]{1,60}$/
const KEY_NAME = /^[A-Z][A-Z0-9_]{1,60}$/
export const MAX_LINES = 2_000
export const KEEP_DAYS = 30
const MAX_FILES = 200

/** A value as kept: a secret is a fingerprint only (never the value), anything else is cut short. */
export function keptValue(name: string, value: string): string {
  if (SECRET_NAME.test(name)) return `#${createHash('sha256').update(value).digest('hex').slice(0, 8)}`
  return value.replace(/\s+/g, ' ').slice(0, 80)
}

export interface SnapshotSources {
  env: Record<string, string | undefined>
  /** Dan's brain, as in force. */
  model?(): { provider: string; id: string; voiceId?: string } | undefined
  profileDir?: string
  dshVersion?(): string | undefined
  now(): number
}

function readJson(path: string): Record<string, unknown> | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> } catch { return undefined }
}

export function takeSnapshot(src: SnapshotSources): Snapshot {
  const config: Record<string, string> = {}
  for (const [k, v] of Object.entries(src.env)) {
    if (!(CONFIG_NAME.test(k) || (KEY_NAME.test(k) && SECRET_NAME.test(k))) || v === undefined) continue
    config[k] = keptValue(k, v)
  }
  const setting: Record<string, string> = {}
  const m = src.model?.()
  if (m !== undefined) {
    setting['model (typed)'] = `${m.provider}/${m.id}`
    setting['model (spoken)'] = `${m.provider}/${m.voiceId ?? m.id}`
  }
  const plugin: Record<string, string> = {}
  const image: Record<string, string> = {}
  const file: Record<string, number> = {}
  const dsh = src.dshVersion?.()
  if (dsh) image['dsh'] = dsh
  const commit = (src.env.JARVIS_COMMIT ?? '').trim()
  if (/^[0-9a-f]{7,40}$/i.test(commit)) image['image commit'] = commit.slice(0, 12)
  if (src.profileDir !== undefined) {
    const pkg = readJson(join(src.profileDir, 'package.json'))
    const bundles = (pkg?.dsh as { profile?: { bundles?: unknown } } | undefined)?.profile?.bundles
    const deps = Object.keys((pkg?.dependencies as Record<string, unknown> | undefined) ?? {})
    for (const name of new Set([...(Array.isArray(bundles) ? bundles.filter((b): b is string => typeof b === 'string') : []), ...deps])) {
      if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) continue
      const v = (readJson(join(src.profileDir, 'node_modules', name, 'package.json'))?.version as string | undefined) ?? 'not installed'
      const pinned = Array.isArray(bundles) && bundles.includes(name)
      plugin[name] = `${String(v).slice(0, 40)}${pinned ? '' : ' (not a bundle)'}`
      if (name === 'jarvis-dsh-relay') image['relay'] = String(v).slice(0, 40)
    }
    const walk = (dir: string, rel: string, depth: number) => {
      let names: string[]
      try { names = readdirSync(dir) } catch { return }
      for (const n of names.sort()) {
        if (Object.keys(file).length >= MAX_FILES) return
        if (n === 'node_modules' || n.startsWith('.')) continue
        const p = join(dir, n)
        let st
        try { st = statSync(p) } catch { continue }
        if (st.isDirectory()) { if (depth > 0) walk(p, `${rel}${n}/`, depth - 1) }
        else if (st.isFile()) file[`${rel}${n}`] = Math.floor(st.mtimeMs)
      }
    }
    walk(src.profileDir, '', 1)
  }
  return { at: src.now(), config, setting, plugin, image, file }
}

/** The differences between two snapshots, as journal lines stamped `t` (and `since` at a start). */
export function diff(before: Snapshot, after: Snapshot, atStart: boolean): ChangeRow[] {
  const rows: ChangeRow[] = []
  const t = after.at
  const extra = atStart ? { since: before.at } : {}
  for (const what of ['config', 'setting', 'plugin', 'image'] as const) {
    const a = before[what]
    const b = after[what]
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[k] === b[k]) continue
      const secret = what === 'config' && SECRET_NAME.test(k)
      const change = a[k] === undefined ? (secret ? 'added (value not kept: a secret)' : `added: ${b[k]}`)
        : b[k] === undefined ? 'removed'
          : secret ? 'changed (value not kept: a secret)' : `${a[k]} → ${b[k]}`
      rows.push({ t, what, name: k, change, ...extra })
    }
  }
  for (const k of new Set([...Object.keys(before.file), ...Object.keys(after.file)])) {
    const a = before.file[k]
    const b = after.file[k]
    if (a === b) continue
    const change = a === undefined ? 'created' : b === undefined ? 'deleted' : 'rewritten'
    // A rewrite's own time is its mtime: exact, even when it happened while the relay was down.
    rows.push(b !== undefined && change !== 'deleted' ? { t: b, what: 'file', name: k, change } : { t, what: 'file', name: k, change, ...extra })
  }
  return rows.sort((x, y) => x.t - y.t)
}

function validRow(r: unknown): r is ChangeRow {
  const o = r as ChangeRow
  return typeof r === 'object' && r !== null && Number.isFinite(o.t) && ['config', 'setting', 'plugin', 'image', 'file'].includes(o.what)
    && typeof o.name === 'string' && typeof o.change === 'string' && (o.since === undefined || Number.isFinite(o.since))
}

export class ChangeJournal {
  private readonly file: string
  private readonly snapFile: string
  private last: Snapshot | undefined
  private timer?: NodeJS.Timeout
  private readonly src: SnapshotSources

  constructor(dir: string, src: SnapshotSources) {
    this.src = src
    this.file = join(dir, 'jarvis-changes.jsonl')
    this.snapFile = join(dir, 'jarvis-changes.snapshot.json')
    mkdirSync(dirname(this.file), { recursive: true })
  }

  /** The look at a start: compare with the snapshot the last run left. Returns how many changes were found. */
  start(everyMs = 5 * 60_000): number {
    let before: Snapshot | undefined
    try { before = JSON.parse(readFileSync(this.snapFile, 'utf8')) as Snapshot } catch { before = undefined }
    const n = this.look(before, true)
    if (everyMs > 0) {
      this.timer = setInterval(() => { try { this.look(this.last, false) } catch { /* next time */ } }, everyMs)
      this.timer.unref()
    }
    return n
  }

  /** One look (also what the timer does). */
  look(before: Snapshot | undefined, atStart: boolean): number {
    const now = takeSnapshot(this.src)
    now.firstAt = before !== undefined && Number.isFinite(before.firstAt) ? before.firstAt : before?.at ?? now.at
    const rows = before === undefined || !Number.isFinite(before.at) ? [] : diff(before, now, atStart)
    if (rows.length > 0) appendFileSync(this.file, rows.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 })
    this.last = now
    const tmp = `${this.snapFile}.tmp`
    writeFileSync(tmp, JSON.stringify(now), { mode: 0o600 })
    renameSync(tmp, this.snapFile)
    if (atStart) this.trim()
    return rows.length
  }

  /** Lines older than 30 days, and beyond the newest 2000, go. */
  private trim(): void {
    const rows = this.readAll()
    const cutoff = this.src.now() - KEEP_DAYS * 86_400_000
    const keep = rows.filter(r => r.t >= cutoff).slice(-MAX_LINES)
    if (keep.length === rows.length) return
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  private readAll(): ChangeRow[] {
    let text = ''
    try { text = readFileSync(this.file, 'utf8') } catch { return [] }
    return text.split('\n').flatMap(l => { try { const r = JSON.parse(l) as unknown; return validRow(r) ? [r] : [] } catch { return [] } })
  }

  /** The journal for the last `hours`, oldest first, and when it began. */
  read(hours: number): { rows: ChangeRow[]; since?: number } {
    const all = this.readAll()
    const from = this.src.now() - hours * 3_600_000
    const firstLook = this.last?.firstAt
    return { rows: all.filter(r => r.t >= from), ...(firstLook !== undefined ? { since: firstLook } : {}) }
  }

  dispose(): void { if (this.timer) clearInterval(this.timer) }
}
