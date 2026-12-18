/**
 * The nightly report: what Dream *would* suggest, written to a file and shown
 * to Dan, without touching the palace. Stage 1 has no apply path at all — this
 * module never calls a write tool.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { localDate, localParts } from './scheduler.ts'
import type { DreamCounts, IgnoredSignal, TopicSignal } from './dream-policy.ts'

export interface ArchiveEntry { id: string; filedAt?: string }

export interface RefileProposal {
  id: string
  from: string
  to: string
  /** Evidence score: phrases 2, single words 1, at least 3 to pass. */
  score: number
  quote: string
  signals: TopicSignal[]
}

export interface RefileRejection {
  id: string
  from: string
  score: number
  reason: string
  quote: string
  signals: TopicSignal[]
  ignored: IgnoredSignal[]
}

export interface MergeProposal {
  canonical: { id: string; room: string }
  duplicates: Array<{ id: string; room: string }>
  text: string
}

export interface PromoteProposal {
  from: string
  to: string
  quote: string
  when: string
  matched: string
}

export interface DigestQuote { id: string; quote: string; when: string }

export interface DigestProposal {
  room: string
  quotes: DigestQuote[]
  /** Hash of the full text; a later night with the same folder contents does not repeat the digest. */
  hash: string
}

export type StoppedBefore = 'refile' | 'merge' | 'promote' | 'digest' | 'archive' | null

export interface DreamReport {
  version: 1
  generatedAt: string
  timeZone: string
  dryRun: true
  window: {
    /** Knowledge folders are always read in full; conversations only since this instant. */
    folders: 'all'
    conversationsSince: string
    conversationsUntil: string
    archiveBefore: string
  }
  totals: {
    memories: number
    knowledge: number
    knowledgeRead: number
    conversations: number
    conversationsInWindow: number
    conversationsRead: number
  }
  counts: DreamCounts
  note: string
  /** The bound that cut the run, or null. */
  bound: string | null
  /** A stage the bound stopped before, or null. */
  stoppedBefore: StoppedBefore
  archive: { count: number; drawers: ArchiveEntry[] }
  refile: RefileProposal[]
  refileRejected: RefileRejection[]
  /** All rejected refile candidates, including those beyond the printed list. */
  refileRejectedTotal: number
  merge: MergeProposal[]
  promote: PromoteProposal[]
  digest: DigestProposal[]
  /** Folders whose quotes are unchanged since the last report. */
  digestSkipped: string[]
  skipped: Array<{ reason: string; count: number }>
  /** The day's voice line (voice-watch.ts): numbers only. Absent on reports from before it. */
  voice?: string
}

export interface ReportState {
  version: 1
  lastReportAt?: string
  promotionSince?: string
  /** Normalised quotes already reported for promotion, so they are not proposed twice. */
  reported: string[]
  /** Digest hash per folder, so an unchanged folder does not get a new digest. */
  digestHashes: Record<string, string>
  /**
   * Conversations filed exactly at promotionSince that were already read. The
   * window starts inclusively at the first chat not yet read, so these are the
   * ones before it that share its timestamp.
   */
  doneAtCursor?: string[]
  /** Nights a conversation could not be read; after three it is passed over. */
  readFailures?: Record<string, number>
}

export const REPORT_VERSION = 1
const MAX_REPORTED = 5_000
const KEEP_REPORTS = 30

export function emptyReportState(): ReportState {
  return { version: REPORT_VERSION, reported: [], digestHashes: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the report cursor. A missing file is an empty state; a corrupt one is moved aside. */
export function loadReportState(file: string, warn: (message: string) => void = () => {}): ReportState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(parsed) || parsed.version !== REPORT_VERSION) throw new Error('unexpected shape')
    const reported = Array.isArray(parsed.reported)
      ? parsed.reported.filter((key): key is string => typeof key === 'string')
      : []
    const digestHashes: Record<string, string> = {}
    if (isRecord(parsed.digestHashes)) {
      for (const [room, hash] of Object.entries(parsed.digestHashes)) {
        if (typeof hash === 'string') digestHashes[room] = hash
      }
    }
    return {
      version: REPORT_VERSION,
      ...(typeof parsed.lastReportAt === 'string' ? { lastReportAt: parsed.lastReportAt } : {}),
      ...(typeof parsed.promotionSince === 'string' ? { promotionSince: parsed.promotionSince } : {}),
      reported,
      digestHashes,
      ...(Array.isArray(parsed.doneAtCursor)
        ? { doneAtCursor: parsed.doneAtCursor.filter((id): id is string => typeof id === 'string') }
        : {}),
      ...(isRecord(parsed.readFailures)
        ? { readFailures: Object.fromEntries(Object.entries(parsed.readFailures).filter((entry): entry is [string, number] => typeof entry[1] === 'number')) }
        : {}),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyReportState()
    const aside = `${file}.corrupt-${Date.now()}`
    try { renameSync(file, aside) } catch { /* gone already */ }
    warn(`dream report state unreadable (${error instanceof Error ? error.message : String(error)}); moved aside to ${aside}`)
    return emptyReportState()
  }
}

/** Write the report cursor atomically. Throws: the caller decides whether that matters. */
export function saveReportState(file: string, state: ReportState): void {
  state.version = REPORT_VERSION
  if (state.reported.length > MAX_REPORTED) state.reported = state.reported.slice(-MAX_REPORTED)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
  renameSync(tmp, file)
}

/** Remember that these promotions were already reported. */
export function markReported(state: ReportState, keys: string[]): void {
  const seen = new Set(state.reported)
  for (const key of keys) {
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    state.reported.push(key)
  }
  if (state.reported.length > MAX_REPORTED) state.reported = state.reported.slice(-MAX_REPORTED)
}

/** Write the JSON and Markdown forms of one report, and keep the last 30 nights. */
export function writeReport(dir: string, report: DreamReport): { json: string; markdown: string } {
  const folder = join(dir, 'reports')
  mkdirSync(folder, { recursive: true })
  const at = Date.parse(report.generatedAt)
  const parts = localParts(report.timeZone, at)
  const stamp = `${localDate(report.timeZone, at)}-${String(parts.hour).padStart(2, '0')}${String(parts.minute).padStart(2, '0')}`
  const json = join(folder, `${stamp}.json`)
  const markdown = join(folder, `${stamp}.md`)
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  writeFileSync(markdown, `${reportMarkdown(report)}\n`, { mode: 0o600 })
  pruneReports(folder, KEEP_REPORTS)
  return { json, markdown }
}

/** The newest report, or null. A corrupt file is skipped, not thrown. */
export function latestReport(dir: string): { report: DreamReport; path: string } | null {
  const folder = join(dir, 'reports')
  let names: string[]
  try { names = readdirSync(folder) } catch { return null }
  const files = names.filter(name => name.endsWith('.json')).sort().reverse()
  for (const name of files) {
    const path = join(folder, name)
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!isRecord(parsed) || parsed.version !== 1 || parsed.dryRun !== true) continue
      return { report: parsed as unknown as DreamReport, path }
    } catch { /* try the night before */ }
  }
  return null
}

/** Delete reports beyond the keep count. Never throws. */
export function pruneReports(folder: string, keep = KEEP_REPORTS): number {
  let removed = 0
  try {
    const bases = readdirSync(folder)
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length))
      .sort()
      .reverse()
    for (const base of bases.slice(keep)) {
      for (const suffix of ['.json', '.md']) {
        try { rmSync(join(folder, `${base}${suffix}`)); removed++ } catch { /* already gone */ }
      }
    }
  } catch { /* no folder yet */ }
  return removed
}

function localStamp(iso: string, timeZone: string): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return iso
  const parts = localParts(timeZone, at)
  return `${localDate(timeZone, at)} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
}

function signalText(signal: TopicSignal): string {
  return `"${signal.snippet}" (${signal.term}, ${signal.kind})`
}

/** The Markdown a person reads (and Dan quotes from, capped by the tool). */
export function reportMarkdown(report: DreamReport): string {
  const lines: string[] = []
  const at = Date.parse(report.generatedAt)
  const parts = localParts(report.timeZone, at)
  const when = `${localDate(report.timeZone, at)} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
  lines.push(`# Dream report — ${when} (${report.timeZone})`)
  lines.push('')
  lines.push('**Report only.** Nothing in memory was changed.')
  lines.push('')
  lines.push(report.note)
  lines.push('')
  if (report.voice !== undefined) {
    lines.push(report.voice)
    lines.push('')
  }
  const older = report.totals.conversations - report.totals.conversationsInWindow
  lines.push(
    `Read ${report.counts.scanned} of ${report.totals.memories} memories: `
    + `${report.totals.knowledgeRead} of ${report.totals.knowledge} in folders (all folders), `
    + `${report.totals.conversationsRead} of ${report.totals.conversationsInWindow} conversations in the window `
    + `(filed since ${localStamp(report.window.conversationsSince, report.timeZone)}). `
    + `${older} older conversation${older === 1 ? ' is' : 's are'} outside the window; recall still searches ${older === 1 ? 'it' : 'them'} in full, and nothing in them is lost.`,
  )
  if (report.bound !== null) {
    lines.push('')
    lines.push(`Stopped at the ${report.bound}.`)
    if (report.stoppedBefore !== null) {
      lines.push(`The bound came before the ${report.stoppedBefore} stage; that stage does not appear below.`)
    }
  }
  if (report.skipped.length > 0) {
    lines.push('')
    lines.push('Skipped: ' + report.skipped.map(item => `${item.reason} (${item.count})`).join(', ') + '.')
  }

  if (report.refile.length > 0) {
    lines.push('', `## Refile suggestions (${report.refile.length})`)
    for (const item of report.refile) {
      lines.push(`- \`${item.id}\` (${item.from} → ${item.to}) score ${item.score} — ${item.quote}`)
      for (const signal of item.signals) lines.push(`  - ${signalText(signal)}`)
    }
  }
  if (report.refileRejected.length > 0) {
    lines.push('', `## Refile — not suggested (${report.refileRejected.length})`)
    for (const item of report.refileRejected) {
      const counted = item.signals.length === 0 ? 'no counted signals' : item.signals.map(signal => `${signal.term} (${signal.weight})`).join(', ')
      const ignored = item.ignored.length === 0 ? '' : `; ignored: ${item.ignored.map(signal => `${signal.term} (${signal.why})`).join(', ')}`
      lines.push(`- \`${item.id}\` (${item.from}) score ${item.score}: ${item.reason} — counted: ${counted}${ignored}`)
    }
    if (report.refileRejectedTotal > report.refileRejected.length) {
      lines.push(`- …and ${report.refileRejectedTotal - report.refileRejected.length} more not listed`)
    }
  }
  if (report.merge.length > 0) {
    lines.push('', `## Exact duplicates (${report.counts.merged} ${report.counts.merged === 1 ? 'copy' : 'copies'})`)
    for (const item of report.merge) {
      lines.push(`- Keep \`${item.canonical.id}\` (${item.canonical.room}); set aside ${item.duplicates.map(d => `\`${d.id}\` (${d.room})`).join(', ')}`)
      lines.push(`  - "${item.text}"`)
    }
  }
  if (report.promote.length > 0) {
    lines.push('', `## Promote (${report.promote.length})`)
    for (const item of report.promote) {
      lines.push(`- ${item.to} ← \`${item.from}\`${item.when === '' ? '' : ` (${item.when})`}: "${item.quote}" — matched: ${item.matched}`)
    }
  }
  if (report.stoppedBefore === 'digest') {
    lines.push('', 'Digests were not reached before the bound.')
  } else if (report.digest.length > 0) {
    lines.push('', `## Digests (${report.digest.length})`)
    for (const item of report.digest) {
      lines.push('', `### ${item.room} — ${item.quotes.length} quote${item.quotes.length === 1 ? '' : 's'}`)
      for (const quote of item.quotes) {
        lines.push(`- ${quote.when || 'undated'} \`${quote.id}\`: "${quote.quote}"`)
      }
    }
  } else if (report.digestSkipped.length > 0) {
    lines.push('', '## Digests (0 new)')
    lines.push(`Unchanged since the last report: ${report.digestSkipped.join(', ')}.`)
  } else {
    lines.push('', '## Digests (0 new)')
    lines.push('No folder had two quotes to digest.')
  }
  if (report.archive.count > 0) {
    lines.push('', `## Archive (${report.archive.count} — would move to archive)`)
    for (const item of report.archive.drawers) {
      lines.push(`- \`${item.id}\`${item.filedAt === undefined ? '' : ` (${item.filedAt.slice(0, 10)})`} → archive`)
    }
    if (report.archive.count > report.archive.drawers.length) {
      lines.push(`- …and ${report.archive.count - report.archive.drawers.length} more`)
    }
  }
  if (report.refile.length + report.refileRejected.length + report.merge.length + report.promote.length
    + report.digest.length + report.archive.count === 0 && report.bound === null) {
    lines.push('', 'Nothing to do tonight.')
  }
  lines.push('')
  lines.push(`Generated ${report.generatedAt} (UTC) from wing "dan".`)
  return lines.join('\n')
}
