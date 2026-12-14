/**
 * Council reports (docs/council-watch.md): the DeepSeek Council and the Claude Council run in the
 * admin chat on Sunday mornings, outside Dan's conversation, and write their briefs to
 * <council>/reports/YYYY-MM-DD.md (the Claude Council also writes YYYY-MM-DD-two-councils.md).
 * This watches those folders and, for each new report, tells the caller once: the relay then
 * buzzes the phone and puts the report in the artefact tray.
 *
 * - The first scan ever only records what is there, so old reports never buzz.
 * - A file counts once it has been still for a while (the chair may still be writing it).
 * - What was told is kept in one JSON file, so a restart does not tell it again.
 * - Read only: it never writes in a council's folder.
 *
 * No DSH imports, so the tests run it directly.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export interface CouncilDir { name: string; dir: string }

export interface CouncilReport {
  council: string
  file: string
  /** YYYY-MM-DD from the file name. */
  date: string
  /** True for the Claude Council's "two councils" comparison note. */
  twoCouncils: boolean
  /** The report's first "# " line, or a made-up one. */
  heading: string
  text: string
}

/** Reports are YYYY-MM-DD.md or YYYY-MM-DD-<topic>.md. */
const REPORT = /^(\d{4}-\d{2}-\d{2})(?:-([a-z0-9-]{1,60}))?\.md$/
/** A report must be untouched this long before it counts. */
export const SETTLE_MS = 2 * 60_000
export const MAX_REPORT_CHARS = 200_000

/** The two councils, or JARVIS_COUNCIL_DIRS ("Name=/path/reports;Name2=/path2/reports"). */
export function councilDirs(dshHome: string, raw = process.env.JARVIS_COUNCIL_DIRS): CouncilDir[] {
  if (raw?.trim()) {
    return raw.split(';').map(s => s.trim()).filter(Boolean).map(s => {
      const i = s.indexOf('=')
      return i > 0 ? { name: s.slice(0, i).trim(), dir: s.slice(i + 1).trim() } : undefined
    }).filter((d): d is CouncilDir => d !== undefined && d.name !== '' && d.dir !== '')
  }
  return [
    { name: 'DeepSeek Council', dir: join(dshHome, 'jarvis-council', 'reports') },
    { name: 'Claude Council', dir: join(dshHome, 'jarvis-claude-council', 'reports') },
  ]
}

interface SeenFile { version: 1; seen: Record<string, number> }

export class CouncilWatch {
  private seen: Record<string, number> = {}
  private primed: boolean
  private readonly dirs: CouncilDir[]
  private readonly stateFile: string
  private readonly now: () => number

  constructor(dirs: CouncilDir[], stateFile: string, now: () => number = Date.now) {
    this.dirs = dirs
    this.stateFile = stateFile
    this.now = now
    this.primed = existsSync(stateFile)
    if (this.primed) {
      try {
        const f = JSON.parse(readFileSync(stateFile, 'utf8')) as SeenFile
        if (f && typeof f.seen === 'object' && f.seen !== null) this.seen = f.seen
      } catch { /* a broken file: start over as if primed, nothing is lost but one buzz */ }
    }
  }

  /** New, settled reports since the last scan (none on the very first scan). */
  scan(): CouncilReport[] {
    const found: CouncilReport[] = []
    let changed = false
    for (const d of this.dirs) {
      let names: string[]
      try { names = readdirSync(d.dir) } catch { continue }
      for (const name of names.sort()) {
        const m = REPORT.exec(name)
        if (!m) continue
        const path = join(d.dir, name)
        const key = `${d.name}/${name}`
        if (this.seen[key] !== undefined) continue
        let st
        try { st = statSync(path) } catch { continue }
        if (!st.isFile() || this.now() - st.mtimeMs < SETTLE_MS) continue
        this.seen[key] = this.now()
        changed = true
        if (!this.primed) continue
        let text = ''
        try { text = readFileSync(path, 'utf8').slice(0, MAX_REPORT_CHARS) } catch { continue }
        const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() || `${d.name} — ${m[1]}`
        found.push({ council: d.name, file: basename(path), date: m[1]!, twoCouncils: m[2] === 'two-councils', heading, text })
      }
    }
    if (!this.primed) { this.primed = true; changed = true }
    if (changed) this.save()
    return found
  }

  private save(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true })
    const tmp = `${this.stateFile}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, seen: this.seen } satisfies SeenFile))
    renameSync(tmp, this.stateFile)
  }
}

/** The phone notification for a report: a title of at most 60 characters and two short lines. */
export function councilNotice(r: CouncilReport): { title: string; lines: string[]; key: string } {
  const title = r.twoCouncils ? 'The two councils compared' : `${r.council} brief is ready`
  return {
    title: title.slice(0, 60),
    lines: [r.heading.slice(0, 200), 'It is in your artefact tray; or ask Dan to open it.'],
    key: `council:${r.council}:${r.file}`,
  }
}

/**
 * The council dashboard (one HTML page the admin chat keeps at <council>/dashboard.html).
 * Both councils may hold a copy; the newest one wins. JARVIS_COUNCIL_DASHBOARDS
 * ("/path/a.html;/path/b.html") overrides where to look.
 */
export function dashboardPaths(dshHome: string, raw = process.env.JARVIS_COUNCIL_DASHBOARDS): string[] {
  if (raw?.trim()) return raw.split(';').map(s => s.trim()).filter(Boolean)
  return [join(dshHome, 'jarvis-council', 'dashboard.html'), join(dshHome, 'jarvis-claude-council', 'dashboard.html')]
}

export interface CouncilDashboard { path: string; mtimeMs: number; text: string; title: string }

/** The newest dashboard file, or undefined when there is none. Read only. */
export function findDashboard(paths: string[]): CouncilDashboard | undefined {
  let best: { path: string; mtimeMs: number } | undefined
  for (const path of paths) {
    try {
      const st = statSync(path)
      if (st.isFile() && (best === undefined || st.mtimeMs > best.mtimeMs)) best = { path, mtimeMs: st.mtimeMs }
    } catch { /* not there */ }
  }
  if (best === undefined) return undefined
  let text: string
  try { text = readFileSync(best.path, 'utf8') } catch { return undefined }
  const title = /<title>([^<]{1,200})<\/title>/i.exec(text)?.[1]?.trim() || 'Council dashboard'
  return { ...best, text, title: title.slice(0, 60) }
}
