/**
 * Dream Stage 1: the nightly pass that reads and suggests, and writes nothing else.
 *
 * It walks the wing since the last report, applies the fixed rules in
 * `dream-policy.ts`, and records what it *would* suggest in `reports/<date>-<time>.json`
 * and `.md`. There is no apply path here: this module never calls add, update,
 * delete, or a knowledge-graph write. Refile is a suggestion even in later
 * stages; it is never an action of the pass.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  ARCHIVE_AFTER_MS, DEADLINE_MS, MAX_ARCHIVE, MAX_CONVERSATIONS, MAX_DIGEST, MAX_MERGE,
  MAX_PROMOTE, MAX_REFILE, MAX_REJECTED, MAX_SCAN, SYSTEM_ROOMS, classifyTopic, dreamNote, isFolder,
  mergeKey, normalizeText, parseUserTyped, preview, promotionCandidates, promotionKey, type DreamCounts,
} from './dream-policy.ts'
import { FOLDERS, ROOM_TRANSCRIPT } from './memory-policy.ts'
import {
  loadReportState, markReported, saveReportState, writeReport,
  type ArchiveEntry, type DigestProposal, type DreamReport, type MergeProposal, type PromoteProposal,
  type RefileProposal, type RefileRejection, type StoppedBefore,
} from './dream-report.ts'

export interface DreamHost {
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string }>
  wing: string
  /** The dream folder: reports and report-state.json live here. */
  dir: string
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
  /** Other nightly numbers for the report (the day's voice line); taken() runs once the report is on disk. */
  nightly?: NightlyExtra
}

export interface NightlyExtra {
  line(now: number, timeZone: string): string
  taken(now: number): void
}

export interface DreamRunOptions {
  /** The instant the report is for (the scheduled slot, or now for a manual run). */
  now?: number
  /** Days of conversations to look at on the very first run. */
  windowDays?: number
  timeZone?: string
  /** Test seam; defaults to the production deadline. */
  deadlineMs?: number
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
/** A fact saved up to this long before a conversation was filed counts as the same turn. */
const SAME_TURN_BEFORE_MS = 5 * 60 * 1000
/** The exchange is filed after the reply, so a save is never much later than it. */
const SAME_TURN_AFTER_MS = 30 * 1000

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

/** A digest hash: same folder, same full quotes, same hash. */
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

function byFiling(a: ListedDrawer, b: ListedDrawer): number {
  const left = at(a.filedAt)
  const right = at(b.filedAt)
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right
  if (Number.isFinite(left) && !Number.isFinite(right)) return -1
  if (!Number.isFinite(left) && Number.isFinite(right)) return 1
  return a.id.localeCompare(b.id)
}

/**
 * Run one report. Reads only. Every suggestion is bounded, the report states
 * its window, totals and the bound that cut it, and an identical run over the
 * same memories produces the same proposals.
 */
export async function runDreamReport(host: DreamHost, options: DreamRunOptions = {}): Promise<DreamRunResult> {
  const now = options.now ?? Date.now()
  const timeZone = options.timeZone ?? 'Asia/Kolkata'
  const started = Date.now()
  const deadline = started + (options.deadlineMs ?? DEADLINE_MS)
  let bound: string | null = null
  let stoppedBefore: StoppedBefore = null
  const stop = (why: string, stage?: StoppedBefore): void => {
    bound ??= why
    if (stage !== undefined) stoppedBefore ??= stage
  }
  const outOfTime = (): boolean => Date.now() > deadline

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
  const legacy = rooms.map(([room]) => room)
    .filter(room => !isFolder(room) && !SYSTEM_ROOMS.includes(room) && room !== ROOM_TRANSCRIPT)
    .sort()
  const knowledgeRooms = [...FOLDERS, ...legacy]
  const roomOrder = new Map(knowledgeRooms.map((room, index) => [room, index]))
  const roomCount = (room: string): number => rooms.find(([name]) => name === room)?.[1] ?? 0
  const memories = rooms.reduce((sum, [, count]) => sum + count, 0)
  const knowledgeTotal = knowledgeRooms.reduce((sum, room) => sum + roomCount(room), 0)
  const conversationsTotal = roomCount(ROOM_TRANSCRIPT)

  const knowledge: Drawer[] = []
  for (const room of knowledgeRooms) {
    if (outOfTime()) { stop('5-minute deadline'); break }
    const count = roomCount(room)
    if (count === 0) continue
    try {
      const listed = await listDrawers(host, room, Math.min(count, MAX_PER_KNOWLEDGE_ROOM, MAX_SCAN - knowledge.length))
      if (listed.more) stop(`per-folder cap (${room}: ${listed.entries.length} of ${count})`)
      const read = await readDrawers(host, listed.entries, room)
      if (read.failed > 0) skip('could not be read', read.failed)
      knowledge.push(...read.drawers)
    } catch {
      skip(`could not read the ${room} folder`)
    }
    if (knowledge.length >= MAX_SCAN) { stop('1,000-memory scan cap'); break }
  }
  // Deterministic order: room order, then id. Everything below follows this.
  knowledge.sort((a, b) => (roomOrder.get(a.room) ?? 99) - (roomOrder.get(b.room) ?? 99) || a.id.localeCompare(b.id))

  const conversations = await listDrawers(host, ROOM_TRANSCRIPT, MAX_CONVERSATIONS)
  if (conversations.more) stop(`conversation cap (${conversations.entries.length} of ${conversationsTotal})`)
  const sinceMs = Date.parse(promotionSince)
  const archiveAt = Date.parse(archiveBefore)
  const recentConversations = conversations.entries
    .filter(entry => Number.isFinite(at(entry.filedAt)) && (at(entry.filedAt) as number) >= sinceMs)
    .sort(byFiling)
  const oldConversations = conversations.entries
    .filter(entry => Number.isFinite(at(entry.filedAt)) && (at(entry.filedAt) as number) < archiveAt)
    .sort(byFiling)
  if (recentConversations.length > MAX_PROMOTION_DRAWERS) stop(`promotion cap (${MAX_PROMOTION_DRAWERS} of ${recentConversations.length} conversations in the window)`)
  if (oldConversations.length > MAX_ARCHIVE) stop(`archive cap (${MAX_ARCHIVE} of ${oldConversations.length})`)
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
    for (const item of duplicates) setAside.add(item.id)
    if (merge.length >= MAX_MERGE) { stop(`merge-proposal cap (${MAX_MERGE})`); continue }
    merge.push({
      canonical: { id: canonical.id, room: canonical.room },
      duplicates: duplicates.map(item => ({ id: item.id, room: item.room })),
      text: preview(canonical.content),
    })
  }

  // ── refile: only a suggestion, with its evidence ───────────────────────────
  const refile: RefileProposal[] = []
  const refileRejected: RefileRejection[] = []
  let rejectedTotal = 0
  for (const drawer of knowledge) {
    if (drawer.room !== 'facts' && !legacy.includes(drawer.room)) continue
    if (setAside.has(drawer.id)) continue
    const match = classifyTopic(drawer.content, { sourceRoom: drawer.room })
    if (match.folder !== null && match.folder !== drawer.room) {
      if (refile.length >= MAX_REFILE) { stop(`refile-suggestion cap (${MAX_REFILE})`); continue }
      refile.push({
        id: drawer.id, from: drawer.room, to: match.folder, score: match.score,
        quote: preview(drawer.content), signals: match.signals,
      })
      continue
    }
    if (match.folder === drawer.room) continue
    if (match.signals.length === 0 && match.ignored.length === 0) continue
    rejectedTotal++
    if (refileRejected.length < MAX_REJECTED) {
      refileRejected.push({
        id: drawer.id, from: drawer.room, score: match.score, reason: match.reason,
        quote: preview(drawer.content), signals: match.signals, ignored: match.ignored,
      })
    }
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
    if (outOfTime()) { stop('5-minute deadline'); break }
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
      if (promote.length >= MAX_PROMOTE) { stop(`promotion cap (${MAX_PROMOTE})`); break }
      promote.push({
        from: drawer.id,
        to: match.folder ?? 'facts',
        quote: candidate.quote,
        when: drawer.filedAt === undefined ? '' : drawer.filedAt.slice(0, 10),
        matched: candidate.matched,
      })
      proposed.add(key)
    }
    if (promote.length >= MAX_PROMOTE) { stop(`promotion cap (${MAX_PROMOTE})`); break }
  }
  if (notTyped > 0) skip('not a typed message', notTyped)

  // ── digest: one short view per folder, only when its contents changed ──────
  const digest: DigestProposal[] = []
  const digestSkipped: string[] = []
  const foldersWithContent = knowledgeRooms.filter(room => knowledge.some(drawer => drawer.room === room))
  if (outOfTime()) {
    stop('5-minute deadline', 'digest')
  } else {
    for (const room of foldersWithContent) {
      if (outOfTime()) { stop('5-minute deadline'); break }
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
      if (state.digestHashes[room] === hash) { digestSkipped.push(room); continue }
      if (digest.length >= MAX_DIGEST) { stop(`digest cap (${MAX_DIGEST})`); break }
      digest.push({ room, quotes, hash })
    }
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
    window: {
      folders: 'all',
      conversationsSince: promotionSince,
      conversationsUntil: new Date(now).toISOString(),
      archiveBefore,
    },
    totals: {
      memories,
      knowledge: knowledgeTotal,
      knowledgeRead: knowledge.length,
      conversations: conversationsTotal,
      conversationsInWindow: recentConversations.length,
      conversationsRead: promotionDrawers.length,
    },
    counts,
    note: dreamNote(counts),
    bound,
    stoppedBefore,
    archive: { count: archiveEntries.length, drawers: archiveEntries.slice(0, 50) },
    refile,
    refileRejected,
    refileRejectedTotal: rejectedTotal,
    merge,
    promote,
    digest,
    digestSkipped,
    skipped: [...skipped.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
      .slice(0, 8),
  }

  let voice: string | undefined
  try { voice = host.nightly?.line(now, timeZone) } catch (error) { host.logger?.warn?.(`jarvis-relay: dream: the voice line failed: ${String(error)}`) }
  if (voice !== undefined) report.voice = voice

  const paths = writeReport(host.dir, report)
  if (voice !== undefined) host.nightly?.taken(now)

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
