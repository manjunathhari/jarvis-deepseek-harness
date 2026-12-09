/**
 * Dan's dream state: the relay's own notes about individual memories — which
 * copy stands for which, what is quarantined, what is derived, when something
 * was last confirmed — plus the audit trail of what the dream and the user did.
 *
 * MemPalace stores words; it does not store relationships between drawers. This
 * file is that missing layer. It is deliberately small and rebuildable: losing
 * it costs labels, never memories. Every write is atomic, and an unreadable
 * file is moved aside rather than allowed to break a conversation.
 */

import { appendFileSync, chmodSync, closeSync, fsyncSync, openSync, writeSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { MemoryGateEntry } from './memory-policy.js'

export interface DrawerState extends MemoryGateEntry {
  /** When the relay last touched this entry; used only to keep the file bounded. */
  seenAt?: string
}

export interface DreamRun {
  at: string
  moved: number
  merged: number
  digest: number
  note: string
}

export interface DreamState {
  version: 1
  /** Keyed by MemPalace drawer id. */
  drawers: Record<string, DrawerState>
  /** Where the nightly pass got to, so a restart never redoes a night. */
  cursor?: { at: string; drawerId?: string }
  lastDream?: DreamRun
  lastEmptied?: { room: string; count: number; at: string }
  updatedAt?: string
}

export const STATE_VERSION = 1
/** Keep at most this many drawer entries; older plain entries go first. */
export const MAX_STATE_DRAWERS = 20_000
/** A plain entry (no relationship to keep) older than this is dropped. */
export const STATE_RETENTION_MS = 400 * 24 * 60 * 60 * 1000

const DRAWER_ID = /^drawer_[a-z0-9_-]{4,120}$/

/** Where Dream keeps its state: JARVIS_DREAM_DIR, else $DSH_HOME/dream, else ~/.dsh/dream. */
export function dreamDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = (env.JARVIS_DREAM_DIR ?? '').trim()
  if (explicit !== '') return explicit
  const home = (env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(home, 'dream')
}

export function stateFile(env: Record<string, string | undefined> = process.env): string {
  return join(dreamDir(env), 'state.json')
}

export function auditFile(env: Record<string, string | undefined> = process.env): string {
  return join(dreamDir(env), 'audit.jsonl')
}

export function emptyState(): DreamState {
  return { version: STATE_VERSION, drawers: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the state. A missing file is an empty state; a corrupt one is moved
 * aside (so it can be inspected) and replaced, with a warning. Never throws:
 * memory is a nicety, and its bookkeeping must not fail a turn.
 */
export function loadState(file: string, warn: (message: string) => void = () => {}): DreamState {
  if (!existsSync(file)) return emptyState()
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(parsed) || parsed.version !== STATE_VERSION || !isRecord(parsed.drawers)) {
      throw new Error('unexpected shape')
    }
    const drawers: Record<string, DrawerState> = {}
    for (const [id, value] of Object.entries(parsed.drawers)) {
      if (DRAWER_ID.test(id) && isRecord(value)) drawers[id] = value as DrawerState
    }
    const state: DreamState = { ...emptyState(), ...(parsed as Partial<DreamState>), drawers }
    state.version = STATE_VERSION
    return state
  } catch (error) {
    const aside = `${file}.corrupt-${Date.now()}`
    try { renameSync(file, aside) } catch { /* the file may be gone already */ }
    warn(`dream state unreadable (${error instanceof Error ? error.message : String(error)}); moved aside to ${aside}`)
    return emptyState()
  }
}

/** Write the state atomically: a crash leaves either the old file or the new one, never half of each. */
export function saveState(file: string, state: DreamState): void {
  state.version = STATE_VERSION
  state.updatedAt = new Date().toISOString()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
  try {
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* best effort */ }
    throw error
  }
}

/** Note something about one drawer, keeping whatever was already known. */
export function recordDrawer(state: DreamState, id: string, patch: DrawerState, now = Date.now()): void {
  if (!DRAWER_ID.test(id)) return
  state.drawers[id] = { ...state.drawers[id], ...patch, seenAt: new Date(now).toISOString() }
}

/** Forget a drawer's state, e.g. after the user deleted it. */
export function forgetDrawer(state: DreamState, id: string): boolean {
  if (state.drawers[id] === undefined) return false
  delete state.drawers[id]
  return true
}

export interface StateStats {
  tracked: number
  quarantined: number
  conflicted: number
  superseded: number
  derived: number
  pendingReview: number
}

/** Counts for dream_status. "Pending" is a relationship worth keeping, so no expiry here. */
export function stateStats(state: DreamState, now = Date.now()): StateStats {
  const stats: StateStats = { tracked: 0, quarantined: 0, conflicted: 0, superseded: 0, derived: 0, pendingReview: 0 }
  for (const entry of Object.values(state.drawers)) {
    stats.tracked++
    if (entry.status === 'quarantined') stats.quarantined++
    if (entry.status === 'conflicted' || entry.conflictGroup !== undefined) stats.conflicted++
    if (entry.status === 'superseded' || entry.canonical !== undefined) stats.superseded++
    if (entry.derived === true) stats.derived++
    const due = entry.reviewAfter === undefined ? Number.NaN : Date.parse(entry.reviewAfter)
    const done = entry.reviewedAt === undefined ? Number.NaN : Date.parse(entry.reviewedAt)
    if (Number.isFinite(due) && due <= now && !(Number.isFinite(done) && done >= due)) stats.pendingReview++
  }
  return stats
}

function plain(entry: DrawerState): boolean {
  return entry.status === undefined && entry.canonical === undefined && entry.conflictGroup === undefined && entry.derived !== true && entry.reviewAfter === undefined
}

/** Keep the file bounded: drop old plain entries, then the oldest entries over the cap. Returns how many went. */
export function pruneState(state: DreamState, now = Date.now(), max = MAX_STATE_DRAWERS): number {
  let dropped = 0
  const cutoff = now - STATE_RETENTION_MS
  for (const [id, entry] of Object.entries(state.drawers)) {
    const seen = entry.seenAt === undefined ? Number.NaN : Date.parse(entry.seenAt)
    if (plain(entry) && Number.isFinite(seen) && seen < cutoff) {
      delete state.drawers[id]
      dropped++
    }
  }
  const ids = Object.keys(state.drawers)
  if (ids.length > max) {
    ids.sort((a, b) => {
      const at = (id: string) => {
        const seen = state.drawers[id]?.seenAt
        return seen === undefined ? 0 : Date.parse(seen)
      }
      return at(a) - at(b)
    })
    for (const id of ids.slice(0, ids.length - max)) {
      delete state.drawers[id]
      dropped++
    }
  }
  return dropped
}

/** Append one audit line. Best effort: an audit failure must never fail the action it records. */
export function audit(file: string, event: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
  } catch { /* best effort */ }
}

// ── copies of emptied folders ────────────────────────────────────────────────

/** Where a copy of each emptied folder is kept: <dream dir>/emptied/<room>-<time>.jsonl. */
export function emptiedDir(env: Record<string, string | undefined> = process.env): string {
  return join(dreamDir(env), 'emptied')
}

/** A new copy file for one emptying of one room. */
export function emptiedFile(dir: string, room: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const tag = Math.random().toString(36).slice(2, 8)
  return join(dir, `${room.replace(/[^a-z0-9_]/g, '_')}-${stamp}-${tag}.jsonl`)
}

/**
 * Append memories to the copy before they are deleted. Unlike the audit this is
 * NOT best effort: it throws, and the caller must not delete what it could not copy.
 * Only the owner can read it (the text is the user's own memories).
 */
export function appendEmptied(file: string, drawers: Array<Record<string, unknown>>): void {
  if (drawers.length === 0) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const lines = drawers.map(d => JSON.stringify(d)).join('\n')
  // Flushed to disk before returning: the caller deletes right after, and a power cut
  // must not keep the delete while losing the copy.
  const fd = openSync(file, 'a', 0o600)
  try {
    writeSync(fd, `${lines}\n`)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  chmodSync(file, 0o600)
}

/** Remove copies older than keepDays. Returns how many were removed. Never throws. */
export function pruneEmptied(dir: string, keepDays: number, now = Date.now()): number {
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue
      const file = join(dir, name)
      try {
        if (now - statSync(file).mtimeMs > keepDays * 24 * 60 * 60 * 1000) { unlinkSync(file); removed++ }
      } catch { /* skip one unreadable file */ }
    }
  } catch { /* no folder yet */ }
  return removed
}
