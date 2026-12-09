/**
 * Dream Stage 1: the nightly pass that reads and reports, and writes nothing else.
 *
 * It walks the wing since the last report, applies the fixed rules in
 * `dream-policy.ts`, and records what it *would* do in `reports/<date>.json` and
 * `.md`. There is no apply path here: this module never calls add, update,
 * delete, or a knowledge-graph write. That is deliberate — Stage 2 may act on a
 * report once a few nights of reports have been read.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  ARCHIVE_AFTER_MS, DEADLINE_MS, MAX_ARCHIVE, MAX_CONVERSATIONS, MAX_DIGEST, MAX_MERGE,
  MAX_PROMOTE, MAX_REFILE, MAX_SCAN, SYSTEM_ROOMS, classifyTopic, dreamNote, isFolder, mergeKey,
  normalizeText, parseUserTyped, preview, promotionCandidates, promotionKey, type DreamCounts,
} from './dream-policy.ts'
import { FOLDERS, ROOM_TRANSCRIPT } from './memory-policy.ts'
import {
  loadReportState, markReported, saveReportState, writeReport,
  type ArchiveEntry, type DigestProposal, type DreamReport, type MergeProposal, type PromoteProposal,
  type RefileProposal,
} from './dream-report.ts'

export interface DreamHost {
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string }>
  wing: string
  /** The dream folder: reports and report-state.json live here. */
  dir: string
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
}

export interface DreamRunOptions {
  /** The instant the report is for (the scheduled slot, or now for a manual run). */
  now?: number
  /** Days of conversations to look at on the very first run. */
  windowDays?: number
  timeZone?: string
}

export interface DreamRunResult { report: DreamReport; json: string; markdown: string }

interface ListedDrawer { id: string; filedAt?: string }
interface Drawer extends ListedDrawer { room: string; content: string }

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_WINDOW_DAYS = 7
const PAGE = 100
const READ_BATCH = 200
const MAX_PER_KNOWLEDGE_ROOM = 300
const MAX_PROMOTION_DRAWERS = 300
const QUOTES_PER_DIGEST = 5

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function at(iso: string | undefined): number {
  if (iso === undefined) return Number.NaN
  return Date.parse(iso)
}

async function callJson(host: DreamHost, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await host.call(name, args)
  if (!result.ok) throw new Error(`${name}: ${result.text.slice(0, 200)}`)
  const parsed: unknown = JSON.parse(result.text)
  if (!isRecord(parsed)) throw new Error(`${name}: unexpected answer`)
  return parsed
}

async function listRooms(host: DreamHost): Promise<Array<[string, number]>> {
  const data = await callJson(host, 'mempalace_list_rooms', { wing: host.wing })
  const rooms = isRecord(data.rooms) ? data.rooms : {}
  return Object.entries(rooms)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' || typeof entry[1] === 'string')
    .map(([room, count]) => [room, Number(count) || 0] as [string, number])
    .filter(([, count]) => count > 0)
}

/** The ids and filing dates in one room, paged. `more` means the cap cut the room short. */
async function listDrawers(host: DreamHost, room: string, cap: number): Promise<{ entries: ListedDrawer[]; more: boolean }> {
  const entries: ListedDrawer[] = []
  const seen = new Set<string>()
  let offset = 0
  let total = 0
  while (entries.length < cap) {
    const data = await callJson(host, 'mempalace_list_drawers', { wing: host.wing, room, limit: PAGE, offset })
    const drawers = Array.isArray(data.drawers) ? data.drawers : []
    if (typeof data.total === 'number') total = data.total
    for (const drawer of drawers) {
      if (!isRecord(drawer) || typeof drawer.drawer_id !== 'string' || seen.has(drawer.drawer_id)) continue
      seen.add(drawer.drawer_id)
      const metadata = isRecord(drawer.metadata) ? drawer.metadata : {}
      entries.push({
        id: drawer.drawer_id,
        ...(typeof metadata.filed_at === 'string' ? { filedAt: metadata.filed_at } : {}),
      })
      if (entries.length >= cap) break
    }
    if (drawers.length < PAGE) break
    offset += PAGE
  }
  return { entries, more: total > entries.length }
}

/** Full content for the listed drawers, in batches of 200. Missing or unreadable ids are skipped. */
async function readDrawers(host: DreamHost, listed: ListedDrawer[], room: string): Promise<{ drawers: Drawer[]; failed: number }> {
  const drawers: Drawer[] = []
  let failed = 0
  for (let index = 0; index < listed.length; index += READ_BATCH) {
    const chunk = listed.slice(index, index + READ_BATCH)
    const data = await callJson(host, 'mempalace_get_drawers', { drawer_ids: chunk.map(entry => entry.id) })
    const results = Array.isArray(data.results) ? data.results : []
    const byId = new Map<string, Record<string, unknown>>()
    for (const result of results) {
      if (isRecord(result) && typeof result.drawer_id === 'string') byId.set(result.drawer_id, result)
    }
    for (const entry of chunk) {
      const result = byId.get(entry.id)
      if (result === undefined || result.error !== undefined || typeof result.content !== 'string') {
        failed++
        continue
      }
      const metadata = isRecord(result.metadata) ? result.metadata : {}
      drawers.push({
        id: entry.id,
        room: typeof result.room === 'string' && result.room !== '' ? result.room : room,
        content: result.content,
        ...(typeof metadata.filed_at === 'string' ? { filedAt: metadata.filed_at } : entry.filedAt === undefined ? {} : { filedAt: entry.filedAt }),
      })
    }
  }
  return { drawers, failed }
}

/** A fact saved up to this long before a conversation was filed counts as the same turn. */
const SAME_TURN_BEFORE_MS = 5 * 60 * 1000
/** The exchange is filed after the reply, so a save is never much later than it. */
const SAME_TURN_AFTER_MS = 30 * 1000

/** A digest hash: same folder, same quotes, same hash. */
function digestHash(room: string, quotes: Array<{ id: string; quote: string }>): string {
  return createHash('sha256')
    .update(room)
    .update('\n')
    .update(quotes.map(quote => `${quote.id}:${normalizeText(quote.quote)}`).join('\n'))
    .digest('hex')
    .slice(0, 20)
}

/** Sort newest first, undated last, ties by id. */
function byNewest(a: Drawer, b: Drawer): number {
  const left = at(a.filedAt)
  const right = at(b.filedAt)
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return right - left
  if (Number.isFinite(left) && !Number.isFinite(right)) return -1
  if (!Number.isFinite(left) && Number.isFinite(right)) return 1
  return a.id.localeCompare(b.id)
}

/** Sort oldest first, undated last, ties by id. */
function byOldest(a: Drawer, b: Drawer): number {
  const left = at(a.filedAt)
  const right = at(b.filedAt)
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right
  if (Number.isFinite(left) && !Number.isFinite(right)) return -1
  if (!Number.isFinite(left) && Number.isFinite(right)) return 1
  return a.id.localeCompare(b.id)
}

/**
 * Run one report. Reads only. Every proposal is bounded, and the report is kept
 * when the run hits a bound so the next night can continue.
 */
export async function runDreamReport(host: DreamHost, options: DreamRunOptions = {}): Promise<DreamRunResult> {
  const now = options.now ?? Date.now()
  const timeZone = options.timeZone ?? 'Asia/Kolkata'
  const started = Date.now()
  const deadline = started + DEADLINE_MS
  let truncated = false

  const statePath = join(host.dir, 'report-state.json')
  const state = loadReportState(statePath, message => host.logger?.warn?.(`jarvis-relay: ${message}`))
  const previous = Date.parse(state.promotionSince ?? '')
  const firstWindow = now - (options.windowDays ?? DEFAULT_WINDOW_DAYS) * DAY_MS
  const windowStart = Number.isFinite(previous) ? Math.min(previous, now) : firstWindow
  const promotionSince = new Date(windowStart).toISOString()
  const archiveBefore = new Date(now - ARCHIVE_AFTER_MS).toISOString()

  const skipped = new Map<string, number>()
  const skip = (reason: string, count = 1): void => { skipped.set(reason, (skipped.get(reason) ?? 0) + count) }

  // ── read the wing ──────────────────────────────────────────────────────────
  const rooms = await listRooms(host)
  const legacy = rooms.map(([room]) => room).filter(room => !isFolder(room) && !SYSTEM_ROOMS.includes(room) && room !== ROOM_TRANSCRIPT)
  const knowledgeRooms = [...FOLDERS, ...legacy]

  const knowledge: Drawer[] = []
  for (const room of knowledgeRooms) {
    if (Date.now() > deadline) { truncated = true; break }
    const count = rooms.find(([name]) => name === room)?.[1] ?? 0
    if (count === 0) continue
    try {
      const listed = await listDrawers(host, room, Math.min(count, MAX_PER_KNOWLEDGE_ROOM, MAX_SCAN - knowledge.length))
      if (listed.more) truncated = true
      const read = await readDrawers(host, listed.entries, room)
      if (read.failed > 0) skip('could not be read', read.failed)
      knowledge.push(...read.drawers)
    } catch {
      skip(`could not read the ${room} folder`)
    }
    if (knowledge.length >= MAX_SCAN) { truncated = true; break }
  }

  const conversations = await listDrawers(host, ROOM_TRANSCRIPT, MAX_CONVERSATIONS)
  if (conversations.more) truncated = true
  const sinceMs = Date.parse(promotionSince)
  const archiveAt = Date.parse(archiveBefore)
  const recentConversations = conversations.entries.filter(entry => Number.isFinite(at(entry.filedAt)) && (at(entry.filedAt) as number) >= sinceMs)
  const oldConversations = conversations.entries.filter(entry => Number.isFinite(at(entry.filedAt)) && (at(entry.filedAt) as number) < archiveAt)
  if (recentConversations.length > MAX_PROMOTION_DRAWERS) truncated = true
  if (oldConversations.length > MAX_ARCHIVE) truncated = true
  const promotionListed = recentConversations.slice(0, MAX_PROMOTION_DRAWERS)
  const archiveListed = oldConversations.slice(0, MAX_ARCHIVE)

  let promotionDrawers: Drawer[] = []
  try {
    const read = await readDrawers(host, promotionListed, ROOM_TRANSCRIPT)
    promotionDrawers = read.drawers
    if (read.failed > 0) skip('could not be read', read.failed)
  } catch {
    skip('could not read the conversation archive')
  }

  // ── merge: word-for-word copies, never near-duplicates ─────────────────────
  const groups = new Map<string, Drawer[]>()
  for (const drawer of knowledge) {
    const key = mergeKey(drawer.content)
    if (key.length < 8) continue
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [drawer])
    else group.push(drawer)
  }
  const merge: MergeProposal[] = []
  /** Copies the merge would set aside: never refiled, never quoted in a digest. */
  const setAside = new Set<string>()
  let merged = 0
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const ordered = [...group].sort(byOldest)
    const canonical = ordered[0]
    const duplicates = ordered.slice(1)
    merged += duplicates.length
    if (merge.length >= MAX_MERGE) { truncated = true; continue }
      for (const item of duplicates) setAside.add(item.id)
    merge.push({
      canonical: { id: canonical.id, room: canonical.room },
      duplicates: duplicates.map(item => ({ id: item.id, room: item.room })),
      text: preview(canonical.content),
    })
  }

  // ── refile: a memory in the wrong folder ───────────────────────────────────
  const refile: RefileProposal[] = []
  for (const drawer of knowledge) {
    if (drawer.room !== 'facts' && !legacy.includes(drawer.room)) continue
    if (setAside.has(drawer.id)) continue
    const match = classifyTopic(drawer.content)
    if (match.folder === null) {
      if (match.ambiguous) skip('ambiguous topic')
      continue
    }
    if (match.folder === drawer.room) continue
    if (refile.length >= MAX_REFILE) { truncated = true; break }
    refile.push({ id: drawer.id, from: drawer.room, to: match.folder, quote: preview(drawer.content), matched: match.matched.join(', ') })
  }

  // ── promote: the user's exact words, only when they look lasting ───────────
  const known = new Set(knowledge.map(drawer => normalizeText(drawer.content)))
  // When Dan already saved a fact in the same turn (remember), the user's words are
  // a second copy in other wording: do not promote them again.
  const savedTimes = knowledge.map(drawer => at(drawer.filedAt)).filter((t): t is number => Number.isFinite(t))
  const savedInTurn = (filedAt: string | undefined): boolean => {
    const t = at(filedAt)
    return Number.isFinite(t) && savedTimes.some(saved => saved <= (t as number) + SAME_TURN_AFTER_MS && saved >= (t as number) - SAME_TURN_BEFORE_MS)
  }
  const alreadyReported = new Set(state.reported)
  const promote: PromoteProposal[] = []
  const proposed = new Set<string>()
  let notTyped = 0
  for (const drawer of promotionDrawers) {
    if (Date.now() > deadline) { truncated = true; break }
    const typed = parseUserTyped(drawer.content)
    if (typed === null) { notTyped++; continue }
    if (savedInTurn(drawer.filedAt)) { skip('saved by remember in the same turn'); continue }
    for (const candidate of promotionCandidates(typed)) {
      const key = promotionKey(candidate.quote)
      if (key === '' || proposed.has(key)) continue
      if (known.has(key)) { skip('already saved in a folder'); continue }
      if (alreadyReported.has(key)) { skip('already reported'); continue }
      const match = classifyTopic(candidate.quote)
      if (match.ambiguous) { skip('ambiguous topic'); continue }
      if (promote.length >= MAX_PROMOTE) { truncated = true; break }
      promote.push({
        from: drawer.id,
        to: match.folder ?? 'facts',
        quote: candidate.quote,
        when: drawer.filedAt === undefined ? '' : drawer.filedAt.slice(0, 10),
        matched: candidate.matched,
      })
      proposed.add(key)
    }
    if (promote.length >= MAX_PROMOTE) { truncated = true; break }
  }
  if (notTyped > 0) skip('not a typed message', notTyped)

  // ── digest: one short view per folder, only when its contents changed ──────
  const digest: DigestProposal[] = []
  const foldersWithContent = knowledgeRooms.filter(room => knowledge.some(drawer => drawer.room === room))
  for (const room of foldersWithContent) {
    const items = knowledge
      .filter(drawer => drawer.room === room && !setAside.has(drawer.id))
      .sort(byNewest)
      .slice(0, QUOTES_PER_DIGEST)
    if (items.length < 2) continue
    const quotes = items.map(item => ({
      id: item.id,
      quote: preview(item.content, 240),
      when: item.filedAt === undefined ? '' : item.filedAt.slice(0, 10),
    }))
    // The hash uses the full text, not the display preview, so two long memories
    // that share a first 240 characters still produce different digests.
    const hash = digestHash(room, items.map(item => ({ id: item.id, quote: item.content })))
    if (state.digestHashes[room] === hash) continue
    if (digest.length >= MAX_DIGEST) { truncated = true; break }
    digest.push({ room, quotes, hash })
  }

  const archiveEntries: ArchiveEntry[] = archiveListed.map(entry => ({
    id: entry.id,
    ...(entry.filedAt === undefined ? {} : { filedAt: entry.filedAt }),
  }))

  const counts: DreamCounts = {
    scanned: knowledge.length + promotionDrawers.length,
    refiled: refile.length,
    merged,
    promoted: promote.length,
    digests: digest.length,
    archived: archiveEntries.length,
    skipped: [...skipped.values()].reduce((sum, count) => sum + count, 0),
  }

  const report: DreamReport = {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    timeZone,
    dryRun: true,
    window: { promotionSince, archiveBefore },
    counts,
    note: dreamNote(counts),
    truncated,
    archive: { count: archiveEntries.length, drawers: archiveEntries.slice(0, 50) },
    refile,
    merge,
    promote,
    digest,
    skipped: [...skipped.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
      .slice(0, 8),
  }

  const paths = writeReport(host.dir, report)

  // The cursor advances only after the report is safely on disk. A failed write
  // leaves the window where it was, so the next night tries again.
  state.lastReportAt = new Date(now).toISOString()
  state.promotionSince = new Date(Math.max(now, Number.isFinite(previous) ? previous : 0)).toISOString()
  markReported(state, promote.map(item => promotionKey(item.quote)))
  for (const item of digest) state.digestHashes[item.room] = item.hash
  try {
    saveReportState(statePath, state)
  } catch (error) {
    host.logger?.warn?.(`jarvis-relay: could not save the dream report cursor: ${String(error).slice(0, 160)}`)
  }

  host.logger?.info?.(`jarvis-relay: dream report — ${report.note} (${paths.json})`)
  return { report, json: paths.json, markdown: paths.markdown }
}
