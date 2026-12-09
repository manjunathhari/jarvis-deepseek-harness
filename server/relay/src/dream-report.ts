/**
 * The nightly report: what Dream *would* do, written to a file and shown to
 * Dan, without touching the palace. Stage 1 has no apply path at all — nothing
 * in this module calls a write tool.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { localDate, localParts } from './scheduler.ts'
import type { DreamCounts } from './dream-policy.ts'

export interface ArchiveEntry { id: string; filedAt?: string }

export interface RefileProposal {
  id: string
  from: string
  to: string
  quote: string
  matched: string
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
  /** Hash of the quotes; a later night with the same folder contents does not repeat the digest. */
  hash: string
}

export interface DreamReport {
  version: 1
  generatedAt: string
  timeZone: string
  dryRun: true
  window: { promotionSince: string; archiveBefore: string }
  counts: DreamCounts
  note: string
  truncated: boolean
  archive: { count: number; drawers: ArchiveEntry[] }
  refile: RefileProposal[]
  merge: MergeProposal[]
  promote: PromoteProposal[]
  digest: DigestProposal[]
  skipped: Array<{ reason: string; count: number }>
}

export interface ReportState {
  version: 1
  lastReportAt?: string
  promotionSince?: string
  /** Normalised quotes already reported for promotion, so they are not proposed twice. */
  reported: string[]
  /** Digest hash per folder, so an unchanged folder does not get a new digest. */
  digestHashes: Record<string, string>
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
  lines.push(`Scanned ${report.counts.scanned} memories. ${report.truncated ? 'The run hit its bound and stopped early.' : 'The run finished within its bound.'}`)
  if (report.skipped.length > 0) {
    lines.push('')
    lines.push('Skipped: ' + report.skipped.map(item => `${item.reason} (${item.count})`).join(', ') + '.')
  }

  if (report.refile.length > 0) {
    lines.push('', `## Refile (${report.refile.length})`)
    for (const item of report.refile) {
      lines.push(`- \`${item.id}\` (${item.from} → ${item.to}): "${item.quote}" — matched: ${item.matched}`)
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
  if (report.digest.length > 0) {
    lines.push('', `## Digests (${report.digest.length})`)
    for (const item of report.digest) {
      lines.push('', `### ${item.room} — ${item.quotes.length} quote${item.quotes.length === 1 ? '' : 's'}`)
      for (const quote of item.quotes) {
        lines.push(`- ${quote.when || 'undated'} \`${quote.id}\`: "${quote.quote}"`)
      }
    }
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
  if (report.refile.length + report.merge.length + report.promote.length + report.digest.length + report.archive.count === 0) {
    lines.push('', 'Nothing to do tonight.')
  }
  lines.push('')
  lines.push(`Generated ${report.generatedAt} (UTC) from wing "dan".`)
  return lines.join('\n')
}
