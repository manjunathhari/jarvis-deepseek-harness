/**
 * Back-fill dry run (Jeeves J-46, first step): what the dream *would* make of
 * the older conversations the nightly window never reaches.
 *
 * The nightly pass reads only conversations filed since its cursor, so the ones
 * filed before the dream began (or before its cursor last moved) are never read.
 * This module reads a sample of the oldest of them, in batches, and writes a
 * loss report: for each conversation, the one-line digest it would get, any
 * promotion it would suggest under the nightly rules, and which details the
 * digest would not carry.
 *
 * Strictly read-only. It calls only the three MemPalace read tools, never moves
 * the nightly cursor (report-state.json is read, never written), never writes
 * memory and never drops anything. The design it is measuring keeps the raw
 * conversation and adds the digest beside it, so "lost" here means "not in the
 * digest", never "deleted". No model call: every line is cut from the user's
 * and Dan's own words, so the same conversations always give the same report.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ARCHIVE_AFTER_MS, DEADLINE_MS, classifyTopic, normalizeText,
  promotionCandidates, promotionKey, SYSTEM_ROOMS,
} from './dream-policy.ts'
import { MAX_EXCHANGE, ROOM_TRANSCRIPT } from './memory-policy.ts'
import { loadReportState } from './dream-report.ts'
import {
  MAX_WINDOW_LISTED, byFiling, listDrawers, listRooms, readDrawers, type DreamHost, type Drawer, type ListedDrawer,
} from './dream-run.ts'
import { localDate, localParts } from './scheduler.ts'

export const BACKFILL_DEFAULT_SAMPLE = 200
export const BACKFILL_MAX_SAMPLE = 500
export const BACKFILL_BATCH = 50
const MAX_KNOWLEDGE = 1_000
const KEEP_BACKFILL_REPORTS = 10
/** The digest line: the user's words get most of it, Dan's reply the rest. */
export const DIGEST_USER_CHARS = 130
export const DIGEST_REPLY_CHARS = 70
const SAME_TURN_BEFORE_MS = 5 * 60 * 1000
const SAME_TURN_AFTER_MS = 30 * 1000
const LISTED_ENTRIES = 40
const WORST_SHOWN = 10
const EXAMPLES_PER_KIND = 6

export type DetailKind = 'number' | 'date' | 'time' | 'link' | 'file' | 'id' | 'name' | 'quote'
export const DETAIL_KINDS: readonly DetailKind[] = ['number', 'date', 'time', 'link', 'file', 'id', 'name', 'quote']

export interface Detail { kind: DetailKind; text: string; from: 'user' | 'dan' }

export interface ParsedExchange {
  at?: string
  via: 'typed' | 'said' | 'unknown'
  user: string
  reply: string
  /** The filed text was already cut at the 6,000-character limit when it was saved. */
  cutWhenFiled: boolean
}

export interface BackfillEntry {
  id: string
  filedAt?: string
  via: ParsedExchange['via']
  rawChars: number
  digest: string
  details: number
  kept: number
  lost: Detail[]
  promote: Array<{ to: string; quote: string; matched: string }>
}

export interface BackfillReport {
  version: 1
  kind: 'backfill-dry-run'
  dryRun: true
  generatedAt: string
  timeZone: string
  /** Conversations filed before this instant are "older": the nightly cursor at the time of the run. */
  olderThan: string
  /** Where the sample started: the very beginning, or the `from` date asked for. */
  from: string | null
  coverage: {
    conversations: number
    older: number
    asked: number
    listed: number
    read: number
    failed: number
    typed: number
    said: number
    unknownFormat: number
    batches: number
    firstFiled: string | null
    lastFiled: string | null
    /** Runs of this size it would take to read every older conversation once. */
    runsToCoverAll: number
    alsoPastArchiveAge: number
  }
  fidelity: {
    rawChars: number
    digestChars: number
    details: number
    kept: number
    lost: number
    /** Percent of details the digest keeps, 0-100, one decimal. */
    keptPercent: number
    byKind: Record<DetailKind, { found: number; lost: number; examples: string[] }>
    /** Conversations whose digest keeps under half their details. */
    underHalf: number
    cutWhenFiled: number
  }
  promotions: {
    suggested: number
    skipped: Array<{ reason: string; count: number }>
  }
  bound: string | null
  /** The first entries in filing order, for reading. The JSON file holds all of them. */
  entries: BackfillEntry[]
}

export interface BackfillOptions {
  now?: number
  timeZone?: string
  sample?: number
  /** Start the sample at this instant instead of the very first conversation. */
  from?: number
  deadlineMs?: number
}

export interface BackfillResult { report: BackfillReport; json: string; markdown: string }

function at(iso: string | undefined): number {
  return iso === undefined ? Number.NaN : Date.parse(iso)
}

// ── reading one filed exchange ───────────────────────────────────────────────

/** Split a filed exchange (memory-policy exchangeText) into its parts. Never throws. */
export function parseExchange(content: string): ParsedExchange {
  const cutWhenFiled = content.length >= MAX_EXCHANGE - 1 && content.endsWith('…')
  const match = /^(\S+)\s+\u2014\s*the user (said|typed):\s*([\s\S]*?)\r?\nDan replied:\s*([\s\S]*)$/.exec(content)
  if (match !== null) {
    const stamp = Number.isFinite(Date.parse(match[1])) ? match[1] : undefined
    return {
      ...(stamp === undefined ? {} : { at: stamp }),
      via: match[2] === 'typed' ? 'typed' : 'said',
      user: match[3].trim(),
      reply: match[4].trim(),
      cutWhenFiled,
    }
  }
  return { via: 'unknown', user: content.trim(), reply: '', cutWhenFiled }
}

function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function clip(text: string, max: number): string {
  const line = flat(text)
  if (line.length <= max) return line
  const cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`
}

function firstSentence(text: string): string {
  const line = flat(text)
  const match = /^(.+?[.!?])(\s|$)/.exec(line)
  return match === null ? line : match[1]
}

function stampOf(iso: string | undefined, timeZone: string): string {
  const t = at(iso)
  if (!Number.isFinite(t)) return 'undated'
  const parts = localParts(timeZone, t)
  return `${localDate(timeZone, t)} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
}

/**
 * The one line a conversation would get: when, typed or said, the user's words
 * and the start of Dan's reply. Cut from their own words; nothing is written
 * that neither of them said.
 */
export function digestLine(parsed: ParsedExchange, filedAt: string | undefined, timeZone: string): string {
  const when = stampOf(parsed.at ?? filedAt, timeZone)
  const user = clip(parsed.user, DIGEST_USER_CHARS)
  const reply = parsed.reply === '' ? '' : clip(firstSentence(parsed.reply), DIGEST_REPLY_CHARS)
  return `${when} · ${parsed.via} · "${user}"${reply === '' ? '' : ` → Dan: ${reply}`}`
}

// ── details: what a reader might come back for ──────────────────────────────

const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?'
const DETAIL_PATTERNS: Array<{ kind: DetailKind; re: RegExp }> = [
  { kind: 'link', re: /\bhttps?:\/\/[^\s"'<>)\]]+/gi },
  { kind: 'file', re: /\b[\w.-]+(?:\/[\w.-]+)+\b|\b[\w-]+\.(?:md|ts|js|mjs|json|py|rs|toml|yml|yaml|png|jpg|pdf|docx|xlsx|csv|txt|html|apk|exe|sh)\b/gi },
  { kind: 'date', re: new RegExp(`\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)? (?:${MONTHS})\\b|\\b(?:${MONTHS}) \\d{1,2}(?:st|nd|rd|th)?\\b`, 'gi') },
  { kind: 'time', re: /\b\d{1,2}:\d{2}(?:\s?[ap]m)?\b|\b\d{1,2}\s?[ap]m\b/gi },
  { kind: 'id', re: /\b(?:PR|pr|issue|job)\s?#?\d+\b|#\d+\b|\b[jJ]-?\d+\b|\b[A-Z]{1,3}-\d+\b/g },
  { kind: 'number', re: /(?:[₹$€£]\s?)?\b\d+(?:[.,]\d+)*\s?(?:%|ms|s|sec|min|mins|h|hrs|km|kg|g|mb|gb|tb|k|rs|inr|usd|tokens?)?(?![\w:/-])/gi },
  { kind: 'quote', re: /"([^"\n]{3,80})"|“([^”\n]{3,80})”/g },
]

/** Words that start with a capital for reasons other than being a name. */
const NOT_NAMES = new Set([
  'i', 'i\'m', 'i\'ll', 'i\'d', 'i\'ve', 'dan', 'ok', 'okay', 'yes', 'no', 'sir', 'the', 'a', 'an', 'and', 'but', 'or', 'so',
  'it', 'this', 'that', 'these', 'those', 'my', 'your', 'we', 'you', 'he', 'she', 'they', 'what', 'when', 'where', 'why',
  'how', 'who', 'which', 'can', 'could', 'would', 'should', 'will', 'please', 'thanks', 'thank', 'hi', 'hello', 'hey',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'today', 'tomorrow', 'yesterday',
  'certainly', 'very', 'right', 'of', 'in', 'on', 'at', 'for', 'to', 'is', 'are', 'was', 'do', 'did', 'done', 'let', 'here',
  'there', 'now', 'then', 'also', 'just', 'one', 'all', 'if', 'not', 'as', 'with', 'good', 'morning', 'evening', 'noted',
])

function sentenceStarts(text: string): Set<number> {
  const starts = new Set<number>([0])
  const re = /[.!?:\n]\s+|^\s*[-*•]\s+/gm
  for (let m = re.exec(text); m !== null; m = re.exec(text)) starts.add(m.index + m[0].length)
  return starts
}

/** The details in one side of an exchange, de-duplicated, in order of appearance. */
export function extractDetails(text: string, from: Detail['from']): Detail[] {
  const found: Detail[] = []
  const seen = new Set<string>()
  const taken: Array<[number, number]> = []
  const overlaps = (start: number, end: number): boolean => taken.some(([a, b]) => start < b && end > a)
  const add = (kind: DetailKind, value: string, start: number, end: number): void => {
    const textValue = value.trim().replace(/[.,;:]+$/, '')
    if (textValue.length < 2 && kind !== 'number') return
    if (overlaps(start, end)) return
    taken.push([start, end])
    const key = `${kind}:${textValue.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    found.push({ kind, text: textValue, from })
  }
  for (const { kind, re } of DETAIL_PATTERNS) {
    re.lastIndex = 0
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const value = kind === 'quote' ? (m[1] ?? m[2] ?? '') : m[0]
      if (kind === 'number' && /^\d$/.test(value.trim())) { /* single digits carry little */ continue }
      add(kind, value, m.index, m.index + m[0].length)
    }
  }
  const starts = sentenceStarts(text)
  const nameRe = /\b[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+)*/g
  for (let m = nameRe.exec(text); m !== null; m = nameRe.exec(text)) {
    let value = m[0]
    let start = m.index
    // A capital at the start of a sentence is not evidence of a name: drop that first word.
    if (starts.has(start)) {
      const rest = value.indexOf(' ')
      if (rest < 0) continue
      start += rest + 1
      value = value.slice(rest + 1)
    }
    const words = value.split(/\s+/).filter(word => !NOT_NAMES.has(word.toLowerCase().replace(/[’']s$/, '')))
    if (words.length === 0) continue
    add('name', words.join(' '), start, start + value.length)
  }
  return found
}

/** Does the digest still carry this detail? Compared without case or spacing. */
export function detailKept(detail: Detail, digest: string): boolean {
  const hay = normalizeText(digest).replace(/\s+/g, '')
  const needle = normalizeText(detail.text).replace(/\s+/g, '')
  return needle !== '' && hay.includes(needle)
}

// ── the run ──────────────────────────────────────────────────────────────────

function emptyKinds(): BackfillReport['fidelity']['byKind'] {
  return Object.fromEntries(DETAIL_KINDS.map(kind => [kind, { found: 0, lost: 0, examples: [] }])) as unknown as BackfillReport['fidelity']['byKind']
}

/**
 * Read the oldest `sample` conversations filed before the nightly cursor and
 * write the loss report. Reads only: the cursor, memory and the nightly reports
 * are left exactly as they were.
 */
export async function runBackfillDryRun(host: DreamHost, options: BackfillOptions = {}): Promise<BackfillResult> {
  const now = options.now ?? Date.now()
  const timeZone = options.timeZone ?? 'Asia/Kolkata'
  const deadline = Date.now() + (options.deadlineMs ?? DEADLINE_MS)
  const sample = Math.min(BACKFILL_MAX_SAMPLE, Math.max(1, Math.round(options.sample ?? BACKFILL_DEFAULT_SAMPLE)))
  let bound: string | null = null
  const stop = (why: string): void => { bound ??= why }

  // The cursor is read, never written: older means "before the nightly window".
  const state = loadReportState(join(host.dir, 'report-state.json'))
  const cursor = at(state.promotionSince)
  const olderThan = Number.isFinite(cursor) ? Math.min(cursor, now) : now
  const fromMs = options.from !== undefined && Number.isFinite(options.from) && options.from < olderThan ? options.from : undefined

  const rooms = await listRooms(host)
  const roomCount = (room: string): number => rooms.find(([name]) => name === room)?.[1] ?? 0
  const conversations = roomCount(ROOM_TRANSCRIPT)

  // What is already saved in folders, so a promotion that is already there is not suggested again.
  const knowledgeRooms = rooms.map(([room]) => room)
    .filter(room => room !== ROOM_TRANSCRIPT && !SYSTEM_ROOMS.includes(room))
    .sort()
  const knowledge: Drawer[] = []
  for (const room of knowledgeRooms) {
    if (knowledge.length >= MAX_KNOWLEDGE) break
    try {
      const listed = await listDrawers(host, room, Math.min(roomCount(room), MAX_KNOWLEDGE - knowledge.length))
      knowledge.push(...(await readDrawers(host, listed.entries, room)).drawers)
    } catch { /* a folder that cannot be read only weakens the "already saved" check */ }
  }
  const known = new Set(knowledge.map(drawer => normalizeText(drawer.content)))
  const savedTimes = knowledge.map(drawer => at(drawer.filedAt)).filter(Number.isFinite)
  const savedInTurn = (filedAt: string | undefined): boolean => {
    const t = at(filedAt)
    return Number.isFinite(t) && savedTimes.some(saved => saved <= t + SAME_TURN_AFTER_MS && saved >= t - SAME_TURN_BEFORE_MS)
  }
  const alreadyReported = new Set(state.reported)

  // The older conversations: oldest first, at most `sample`.
  const filter = { before: new Date(olderThan).toISOString(), ...(fromMs === undefined ? {} : { since: new Date(fromMs).toISOString() }) }
  // MemPalace pages by drawer id, not filing time: list every older id (bounded),
  // sort by filing, then take the oldest `sample`.
  const fullListing = await listDrawers(host, ROOM_TRANSCRIPT, MAX_WINDOW_LISTED, filter)
  if (fullListing.more) stop(`listing cap (${MAX_WINDOW_LISTED} of ${fullListing.total}); the oldest among those listed were read`)
  const listing = { entries: [...fullListing.entries].sort(byFiling).slice(0, sample), total: fullListing.total }
  const inRange = (entry: ListedDrawer): boolean => {
    const t = at(entry.filedAt)
    return Number.isFinite(t) && t < olderThan && (fromMs === undefined || t >= fromMs)
  }
  const listed = listing.entries.filter(inRange).sort(byFiling)
  if (listed.length !== listing.entries.length) stop('the memory server ignored the date filter; only conversations in range were read')
  const older = await (async () => {
    if (fromMs === undefined) return listing.total
    try { return (await listDrawers(host, ROOM_TRANSCRIPT, 1, { before: filter.before })).total } catch { return listing.total }
  })()

  const entries: BackfillEntry[] = []
  const byKind = emptyKinds()
  const skipped = new Map<string, number>()
  const skip = (reason: string, count = 1): void => { skipped.set(reason, (skipped.get(reason) ?? 0) + count) }
  const proposed = new Set<string>()
  let failed = 0
  let batches = 0
  let rawChars = 0
  let digestChars = 0
  let cutWhenFiled = 0

  for (let index = 0; index < listed.length; index += BACKFILL_BATCH) {
    if (Date.now() > deadline) { stop(`5-minute deadline (${entries.length} of ${listed.length} read)`); break }
    const chunk = listed.slice(index, index + BACKFILL_BATCH)
    batches++
    let read: Awaited<ReturnType<typeof readDrawers>>
    try {
      read = await readDrawers(host, chunk, ROOM_TRANSCRIPT)
    } catch {
      failed += chunk.length
      continue
    }
    failed += read.failed
    for (const drawer of read.drawers.sort(byFiling)) {
      const parsed = parseExchange(drawer.content)
      const digest = digestLine(parsed, drawer.filedAt, timeZone)
      const userDetails = extractDetails(parsed.user, 'user')
      const userKeys = new Set(userDetails.map(d => `${d.kind}:${d.text.toLowerCase()}`))
      // A detail both of them said counts once, as the user's.
      const details = [...userDetails, ...extractDetails(parsed.reply, 'dan').filter(d => !userKeys.has(`${d.kind}:${d.text.toLowerCase()}`))]
      const lost = details.filter(detail => !detailKept(detail, digest))
      for (const detail of details) {
        const bucket = byKind[detail.kind]
        bucket.found++
        if (lost.includes(detail)) {
          bucket.lost++
          if (bucket.examples.length < EXAMPLES_PER_KIND && !bucket.examples.includes(detail.text)) bucket.examples.push(detail.text)
        }
      }
      rawChars += drawer.content.length
      digestChars += digest.length
      if (parsed.cutWhenFiled) cutWhenFiled++

      const promote: BackfillEntry['promote'] = []
      if (parsed.via !== 'typed') {
        skip(parsed.via === 'said' ? 'not a typed message' : 'not in the filed-exchange format')
      } else if (savedInTurn(drawer.filedAt)) {
        skip('saved by remember in the same turn')
      } else {
        for (const candidate of promotionCandidates(parsed.user)) {
          const key = promotionKey(candidate.quote)
          if (key === '' || proposed.has(key)) continue
          if (known.has(key)) { skip('already saved in a folder'); continue }
          if (alreadyReported.has(key)) { skip('already reported'); continue }
          const match = classifyTopic(candidate.quote)
          if (match.ambiguous) { skip('ambiguous topic'); continue }
          proposed.add(key)
          promote.push({ to: match.folder ?? 'facts', quote: candidate.quote, matched: candidate.matched })
        }
      }

      entries.push({
        id: drawer.id,
        ...(drawer.filedAt === undefined ? {} : { filedAt: drawer.filedAt }),
        via: parsed.via,
        rawChars: drawer.content.length,
        digest,
        details: details.length,
        kept: details.length - lost.length,
        lost,
        promote,
      })
    }
  }
  if (failed > 0) skip('could not be read', failed)

  const totalDetails = entries.reduce((sum, entry) => sum + entry.details, 0)
  const totalKept = entries.reduce((sum, entry) => sum + entry.kept, 0)
  const archiveAt = now - ARCHIVE_AFTER_MS
  const report: BackfillReport = {
    version: 1,
    kind: 'backfill-dry-run',
    dryRun: true,
    generatedAt: new Date(now).toISOString(),
    timeZone,
    olderThan: new Date(olderThan).toISOString(),
    from: fromMs === undefined ? null : new Date(fromMs).toISOString(),
    coverage: {
      conversations,
      older,
      asked: sample,
      listed: listed.length,
      read: entries.length,
      failed,
      typed: entries.filter(entry => entry.via === 'typed').length,
      said: entries.filter(entry => entry.via === 'said').length,
      unknownFormat: entries.filter(entry => entry.via === 'unknown').length,
      batches,
      firstFiled: entries[0]?.filedAt ?? null,
      lastFiled: entries[entries.length - 1]?.filedAt ?? null,
      runsToCoverAll: older === 0 ? 0 : Math.ceil(older / sample),
      alsoPastArchiveAge: entries.filter(entry => at(entry.filedAt) < archiveAt).length,
    },
    fidelity: {
      rawChars,
      digestChars,
      details: totalDetails,
      kept: totalKept,
      lost: totalDetails - totalKept,
      keptPercent: totalDetails === 0 ? 100 : Math.round((totalKept / totalDetails) * 1000) / 10,
      byKind,
      underHalf: entries.filter(entry => entry.details > 0 && entry.kept * 2 < entry.details).length,
      cutWhenFiled,
    },
    promotions: {
      suggested: entries.reduce((sum, entry) => sum + entry.promote.length, 0),
      skipped: [...skipped.entries()].map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    },
    bound,
    entries,
  }

  const paths = writeBackfillReport(host.dir, report)
  host.logger?.info?.(`jarvis-relay: dream back-fill dry run — read ${entries.length} of ${older} older conversations, digests keep ${report.fidelity.keptPercent}% of details (${paths.json})`)
  return { report, ...paths }
}

// ── the files ────────────────────────────────────────────────────────────────

/** Next to the nightly reports, in their own folder, so the nightly "latest report" never picks one up. */
export function backfillDir(dreamDir: string): string {
  return join(dreamDir, 'reports', 'backfill')
}

function writeBackfillReport(dir: string, report: BackfillReport): { json: string; markdown: string } {
  const folder = backfillDir(dir)
  mkdirSync(folder, { recursive: true })
  const t = Date.parse(report.generatedAt)
  const parts = localParts(report.timeZone, t)
  let stamp = `${localDate(report.timeZone, t)}-${String(parts.hour).padStart(2, '0')}${String(parts.minute).padStart(2, '0')}`
  for (let n = 2; existsSync(join(folder, `${stamp}.json`)); n++) stamp = `${stamp.replace(/-\d+$/, '')}-${n}`
  const json = join(folder, `${stamp}.json`)
  const markdown = join(folder, `${stamp}.md`)
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  writeFileSync(markdown, `${backfillMarkdown(report)}\n`, { mode: 0o600 })
  try {
    const bases = readdirSync(folder).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort().reverse()
    for (const base of bases.slice(KEEP_BACKFILL_REPORTS)) {
      for (const suffix of ['.json', '.md']) rmSync(join(folder, `${base}${suffix}`), { force: true })
    }
  } catch { /* pruning is best effort */ }
  return { json, markdown }
}

const KIND_LABEL: Record<DetailKind, string> = {
  number: 'numbers and amounts', date: 'dates', time: 'times', link: 'links', file: 'files and paths',
  id: 'PR, job and item numbers', name: 'names', quote: 'quoted words',
}

/** The loss report a person reads. */
export function backfillMarkdown(report: BackfillReport): string {
  const c = report.coverage
  const f = report.fidelity
  const lines: string[] = []
  lines.push(`# Back-fill dry run — ${stampOf(report.generatedAt, report.timeZone)} (${report.timeZone})`)
  lines.push('')
  lines.push('**Dry run only.** Nothing in memory was changed, the nightly cursor did not move, and no conversation was dropped. '
    + 'The design being measured keeps every raw conversation and adds the one-line digest beside it.')
  lines.push('')
  lines.push('## Coverage')
  lines.push(`- Older conversations (filed before the nightly window, ${stampOf(report.olderThan, report.timeZone)}): **${c.older}** of ${c.conversations} in all.`)
  lines.push(`- This run read **${c.read}** of the ${c.asked} oldest asked for${report.from === null ? '' : ` from ${stampOf(report.from, report.timeZone)}`}, in ${c.batches} batch${c.batches === 1 ? '' : 'es'} of up to ${BACKFILL_BATCH}${c.failed > 0 ? `; ${c.failed} could not be read` : ''}.`)
  if (c.read > 0) lines.push(`- Filed ${stampOf(c.firstFiled ?? undefined, report.timeZone)} to ${stampOf(c.lastFiled ?? undefined, report.timeZone)}: ${c.typed} typed, ${c.said} spoken${c.unknownFormat > 0 ? `, ${c.unknownFormat} in an older format` : ''}.`)
  lines.push(`- At ${c.asked} a run, reading every older conversation once takes ${c.runsToCoverAll} run${c.runsToCoverAll === 1 ? '' : 's'}.`)
  if (c.alsoPastArchiveAge > 0) lines.push(`- ${c.alsoPastArchiveAge} of these are past the 90-day mark the nightly pass would suggest archiving (kept, never deleted).`)
  if (report.bound !== null) lines.push(`- Stopped: ${report.bound}.`)
  lines.push('')
  lines.push('## What the digests would lose')
  lines.push(`The digests keep **${f.keptPercent}%** of the details found (${f.kept} of ${f.details}). `
    + `They are ${f.digestChars.toLocaleString('en')} characters against ${f.rawChars.toLocaleString('en')} raw`
    + `${f.rawChars === 0 ? '' : ` (${Math.round((f.digestChars / f.rawChars) * 100)}%)`}. `
    + `${f.underHalf} conversation${f.underHalf === 1 ? '' : 's'} would keep under half their details.`)
  lines.push('')
  lines.push('| Detail | Found | Not in the digest | Examples not kept |')
  lines.push('|---|---|---|---|')
  for (const kind of DETAIL_KINDS) {
    const k = f.byKind[kind]
    if (k.found === 0) continue
    lines.push(`| ${KIND_LABEL[kind]} | ${k.found} | ${k.lost} | ${k.examples.map(e => `\`${e.replace(/[|`]/g, ' ')}\``).join(', ')} |`)
  }
  if (f.cutWhenFiled > 0) lines.push('', `${f.cutWhenFiled} conversation${f.cutWhenFiled === 1 ? ' was' : 's were'} already cut at 6,000 characters when filed; that loss is older than the digest.`)
  lines.push('')
  lines.push('Details are found by fixed patterns (numbers, dates, times, links, files, ids, capitalised names, quoted words), not by a model. '
    + 'They count what a later recall might come back for. A missed detail stays in the raw conversation.')

  const worst = [...report.entries]
    .filter(entry => entry.lost.length > 0)
    .sort((a, b) => b.lost.length - a.lost.length || byFiling(a, b))
    .slice(0, WORST_SHOWN)
  if (worst.length > 0) {
    lines.push('', `## Biggest losses (${worst.length})`)
    for (const entry of worst) {
      lines.push(`- \`${entry.id}\` keeps ${entry.kept} of ${entry.details}: ${entry.digest}`)
      lines.push(`  - not kept: ${entry.lost.slice(0, 12).map(d => `${d.text} (${d.kind}, ${d.from})`).join('; ')}${entry.lost.length > 12 ? '; …' : ''}`)
    }
  }

  const promotions = report.entries.flatMap(entry => entry.promote.map(item => ({ ...item, id: entry.id, when: (entry.filedAt ?? '').slice(0, 10) })))
  lines.push('', `## Promotion suggestions (${promotions.length})`)
  if (promotions.length === 0) lines.push('None under the nightly rules.')
  for (const item of promotions) lines.push(`- ${item.to} ← \`${item.id}\`${item.when === '' ? '' : ` (${item.when})`}: "${item.quote}" — matched: ${item.matched}`)
  if (report.promotions.skipped.length > 0) {
    lines.push('', 'Not suggested: ' + report.promotions.skipped.map(item => `${item.reason} (${item.count})`).join(', ') + '.')
  }

  const shown = report.entries.slice(0, LISTED_ENTRIES)
  if (shown.length > 0) {
    lines.push('', `## Digests, oldest first (${shown.length} of ${report.entries.length}; all are in the JSON file)`)
    for (const entry of shown) lines.push(`- \`${entry.id}\` ${entry.digest}`)
  }
  lines.push('')
  lines.push(`Generated ${report.generatedAt} (UTC). Read only: mempalace_list_rooms, mempalace_list_drawers, mempalace_get_drawers.`)
  return lines.join('\n')
}

/** The short spoken summary Dan gives. */
export function backfillSummary(report: BackfillReport): string {
  const c = report.coverage
  const f = report.fidelity
  const lost = DETAIL_KINDS.map(kind => [kind, f.byKind[kind].lost] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 3)
  return `Dry run only, nothing changed. Read ${c.read} of ${c.older} older conversations (${c.typed} typed, ${c.said} spoken). `
    + `One-line digests would keep ${f.keptPercent}% of the details (${f.kept} of ${f.details}); `
    + `${lost.length === 0 ? 'nothing notable lost' : `most lost: ${lost.map(([kind, n]) => `${KIND_LABEL[kind]} ${n}`).join(', ')}`}. `
    + `${report.promotions.suggested} promotion suggestion${report.promotions.suggested === 1 ? '' : 's'}. `
    + `${c.runsToCoverAll} run${c.runsToCoverAll === 1 ? '' : 's'} of ${c.asked} would cover them all.`
    + `${report.bound === null ? '' : ` Stopped: ${report.bound}.`}`
}
