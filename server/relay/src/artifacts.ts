/**
 * Dan's artifacts: rich content (an app, a chart, a formatted document, a
 * diagram, code) shown in the artifact panel on the PC (docked beside the orb's
 * chat) or as a full-screen card on the phone. Every update_artifact adds a
 * version; the user flips between them on the panel.
 *
 * The record (all versions) lives here on the server, in $DSH_HOME/jarvis-artifacts,
 * so Dan can read one back and revise it, and a closed panel reopens with its
 * history. The device renders the content in a sandboxed frame (see the app's
 * artifact.rs): no network unless the user allows it, no access to Dan's folder,
 * memory or keys.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ArtifactSummary } from './conversations.ts'
import type { ArtifactType, ServerFrame } from './protocol.js'
import type { DeviceTarget, WindowBridge } from './tools.js'
import { unconfirmedText } from './window-route.ts'

/** The same list as protocol.ts (kept here as a value so the tests run straight from the source). */
export const ARTIFACT_TYPES = ['html', 'react', 'markdown', 'svg', 'mermaid', 'code'] as const satisfies readonly ArtifactType[]

/** Most characters in one version (the app refuses more too). */
export const MAX_ARTIFACT_CHARS = 300_000
/**
 * Most characters in a version that comes from a file (open_artifact_from_file): an
 * Archify diagram page is about 0.9 MB. Still checked against the frame size below.
 */
export const MAX_FILE_ARTIFACT_CHARS = 1_600_000
/** get_artifact reads back at most this much; a bigger version gets a short note instead. */
export const MAX_READBACK_CHARS = 60_000
/** File types open_artifact_from_file accepts, by extension. */
export const FILE_ARTIFACT_TYPES: Record<string, ArtifactType> = { '.html': 'html', '.htm': 'html', '.svg': 'svg', '.md': 'markdown', '.markdown': 'markdown' }
/** Versions kept per artifact. */
export const MAX_VERSIONS = 100
/** A window frame must fit through the gate (2 MB from the brain), with room to spare. */
export const MAX_FRAME_BYTES = 1_900_000
const MAX_TITLE = 60

export interface ArtifactVersion { version: number; content: string; at: number }

export interface ArtifactRecord {
  artifactId: string
  type: ArtifactType
  title: string
  language?: string
  versions: ArtifactVersion[]
  /** The file the latest version was read from (open_artifact_from_file), relative to the workspace. */
  source?: string
  /** The window showing it now, if any. */
  windowId?: string
  updated: number
}

export const ARTIFACT_RULES = `Artifacts: for anything the user will look at, use or keep (an app or tool such as a calculator, a game, a chart or dashboard, a formatted document or report, a diagram, an SVG picture, or more than a few lines of code), call open_artifact rather than open_window. It opens a panel beside the chat on the PC and a full-screen card on the phone. Types:
- react: one component with a default export (export default function App() {...}). Style with Tailwind classes. It may import only react, recharts, lucide-react and lodash; there are no other packages, no network (fetch fails) and no localStorage or sessionStorage, so keep state in React.
- html: a whole page with its CSS and JavaScript inline; no external scripts, fonts or images from the internet.
- markdown: a formatted document (headings, tables, lists, code blocks; a \`\`\`mermaid block draws a diagram).
- svg: one <svg> picture. mermaid: diagram source only. code: one file, with language set.
An .html, .svg or .md file already in your working folder can be shown with open_artifact_from_file (up to 1.6 MB) instead of pasting it.
To revise, call update_artifact with the whole new content: it becomes v2, v3 and so on, and the user can flip back to earlier versions. If the current content is not in front of you, read it with get_artifact first. list_artifacts finds this conversation's artifacts (all true for earlier ones); get_artifact with show true reopens one. Something built inside another artifact (a shortlist for a draft, a figure for a report) takes that artifact's id as parentId. Say in one sentence what you made or changed; never paste the artifact's content into the chat or a note.
The tray (the list of what this conversation made, on the user's phone and PC) is the user's: never delete, move or rename anything in it on your own. Only the user deletes from it, and you have no tool to.`

function isType(t: unknown): t is ArtifactType {
  return typeof t === 'string' && (ARTIFACT_TYPES as readonly string[]).includes(t)
}

export function cleanLanguage(l: unknown): string | undefined {
  if (typeof l !== 'string') return undefined
  const s = l.trim().toLowerCase()
  return /^[a-z0-9+#._-]{1,32}$/.test(s) ? s : undefined
}

export function latest(r: ArtifactRecord): ArtifactVersion {
  return r.versions[r.versions.length - 1]!
}

/**
 * The window.open frame for an artifact: the latest version as `content`, and as many
 * earlier versions as fit in one frame (newest first), so the panel can flip back.
 */
export function openFrame(r: ArtifactRecord, windowId: string): Extract<ServerFrame, { type: 'window.open' }> {
  const top = latest(r)
  const frame: Extract<ServerFrame, { type: 'window.open' }> = {
    v: 1, type: 'window.open', windowId, kind: 'artifact', title: r.title, content: top.content,
    artifact: { artifactId: r.artifactId, type: r.type, version: top.version, ...(r.language ? { language: r.language } : {}) },
  }
  const older: Array<{ version: number; content: string }> = []
  let size = Buffer.byteLength(JSON.stringify(frame))
  for (let i = r.versions.length - 2; i >= 0; i--) {
    const v = r.versions[i]!
    const add = Buffer.byteLength(JSON.stringify({ version: v.version, content: v.content })) + 1
    if (size + add > MAX_FRAME_BYTES) break
    older.unshift({ version: v.version, content: v.content })
    size += add
  }
  if (older.length > 0) frame.artifact!.older = older
  return frame
}

export function updateFrame(r: ArtifactRecord, windowId: string): Extract<ServerFrame, { type: 'window.update' }> {
  const top = latest(r)
  return { v: 1, type: 'window.update', windowId, title: r.title, content: top.content, artifact: { version: top.version } }
}

/** Check content before it becomes a version. Returns a reason to refuse, or undefined. */
export function refuse(content: string, max = MAX_ARTIFACT_CHARS): string | undefined {
  if (content.trim() === '') return 'The artifact is empty.'
  if (content.length > max) return `That is more than ${max.toLocaleString('en')} characters; make it smaller.`
  if (Buffer.byteLength(JSON.stringify(content)) > MAX_FRAME_BYTES - 4_096) return 'That is too large to send to the screen; make it smaller.'
  return undefined
}

/** Artifacts on disk, one JSON file each. */
export class ArtifactStore {
  private readonly cache = new Map<string, ArtifactRecord>()
  /** What the tray lists, without the content: built from every file once, then kept up to date. */
  private summaries: Map<string, ArtifactSummary> | undefined
  /** Called once for each new artefact (conversations.ts files it under the current conversation). */
  onCreate: ((r: ArtifactRecord, parentId?: string, conversationId?: string, requestId?: string) => void) | undefined
  /** A new version was added (update_artifact; not a live view's in-place refresh). */
  onUpdate: ((r: ArtifactRecord, requestId?: string | null) => void) | undefined
  private readonly dir: string
  private readonly warn: (m: string) => void
  constructor(dir: string, warn: (m: string) => void = () => {}) {
    this.dir = dir
    this.warn = warn
    mkdirSync(dir, { recursive: true })
  }

  private file(id: string): string { return join(this.dir, `${id}.json`) }

  /** conversationId / requestId: where a helper's artefact belongs (Dan's own go to the running request). */
  create(type: ArtifactType, title: string, content: string, language?: string, source?: string, parentId?: string, conversationId?: string, requestId?: string): ArtifactRecord {
    const now = Date.now()
    const r: ArtifactRecord = {
      artifactId: `art-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type, title: title.trim().slice(0, MAX_TITLE) || 'Artifact',
      ...(type === 'code' && cleanLanguage(language) ? { language: cleanLanguage(language) } : {}),
      ...(source ? { source } : {}),
      versions: [{ version: 1, content, at: now }], updated: now,
    }
    this.save(r)
    try { this.onCreate?.(r, parentId, conversationId, requestId) } catch (error) { this.warn(`artifact ${r.artifactId} not filed: ${String(error)}`) }
    return r
  }

  get(id: string): ArtifactRecord | undefined {
    if (!/^art-[a-z0-9]{1,40}$/.test(id)) return undefined
    const hit = this.cache.get(id)
    if (hit) return hit
    try {
      const r = JSON.parse(readFileSync(this.file(id), 'utf8')) as ArtifactRecord
      if (r.artifactId !== id || !isType(r.type) || !Array.isArray(r.versions) || r.versions.length === 0) return undefined
      this.cache.set(id, r)
      return r
    } catch {
      return undefined
    }
  }

  /**
   * An artefact's type, title and latest content, read without keeping the record in memory
   * (the tray's search index reads every artefact once when it is built).
   */
  latestOf(id: string): { type: ArtifactType; title: string; content: string } | undefined {
    if (!/^art-[a-z0-9]{1,40}$/.test(id)) return undefined
    let r = this.cache.get(id)
    if (!r) {
      try {
        r = JSON.parse(readFileSync(this.file(id), 'utf8')) as ArtifactRecord
        if (r.artifactId !== id || !isType(r.type) || !Array.isArray(r.versions) || r.versions.length === 0) return undefined
      } catch {
        return undefined
      }
    }
    return { type: r.type, title: r.title, content: latest(r).content }
  }

  /** Add a version (the whole new content). */
  /** requestId: the request a helper's revision belongs to (null: none); left out, the running one. */
  update(id: string, content: string, title?: string, source?: string, requestId?: string | null): ArtifactRecord | undefined {
    const r = this.get(id)
    if (!r) return undefined
    const now = Date.now()
    r.versions.push({ version: latest(r).version + 1, content, at: now })
    if (source) r.source = source
    else delete r.source
    if (r.versions.length > MAX_VERSIONS) r.versions.splice(0, r.versions.length - MAX_VERSIONS)
    if (title?.trim()) r.title = title.trim().slice(0, MAX_TITLE)
    r.updated = now
    this.save(r)
    try { this.onUpdate?.(r, requestId) } catch (error) { this.warn(`artifact ${r.artifactId} update not noted: ${String(error)}`) }
    return r
  }

  /** Change the latest version in place (a live view such as Alfred's Jobs dashboard: no version per refresh). */
  replace(id: string, content: string, title?: string): ArtifactRecord | undefined {
    const r = this.get(id)
    if (!r) return undefined
    const now = Date.now()
    const top = latest(r)
    top.content = content
    top.at = now
    if (title?.trim()) r.title = title.trim().slice(0, MAX_TITLE)
    r.updated = now
    this.save(r)
    return r
  }

  setWindow(id: string, windowId: string | undefined): void {
    const r = this.get(id)
    if (!r || r.windowId === windowId) return
    if (windowId === undefined) delete r.windowId
    else r.windowId = windowId
    this.save(r)
  }

  /** Throw away an artifact (one a stopped helper half made). */
  remove(id: string): void {
    if (!/^art-[a-z0-9]{1,40}$/.test(id)) return
    this.cache.delete(id)
    this.summaries?.delete(id)
    try { rmSync(this.file(id), { force: true }) } catch { /* already gone */ }
  }

  /** One artefact as the tray shows it (no content), or undefined when it is gone. */
  summary(id: string): ArtifactSummary | undefined {
    return this.allSummaries().get(id)
  }

  /** Every artefact as the tray shows it. The first call reads each file once. */
  allSummaries(): Map<string, ArtifactSummary> {
    if (this.summaries) return this.summaries
    const map = new Map<string, ArtifactSummary>()
    let names: string[] = []
    try { names = readdirSync(this.dir).filter(n => /^art-[a-z0-9]+\.json$/.test(n)) } catch { /* empty */ }
    for (const n of names) {
      const id = n.slice(0, -5)
      const hit = this.cache.get(id)
      let r: ArtifactRecord | undefined = hit
      if (!r) {
        try {
          r = JSON.parse(readFileSync(this.file(id), 'utf8')) as ArtifactRecord
          if (r.artifactId !== id || !isType(r.type) || !Array.isArray(r.versions) || r.versions.length === 0) r = undefined
        } catch { r = undefined }
      }
      if (r) map.set(id, summarize(r))
    }
    this.summaries = map
    return map
  }

  /** Most recently changed first. */
  list(limit = 20): ArtifactRecord[] {
    let names: string[] = []
    try { names = readdirSync(this.dir).filter(n => /^art-[a-z0-9]+\.json$/.test(n)) } catch { /* empty */ }
    return names
      .map(n => ({ n, t: (() => { try { return statSync(join(this.dir, n)).mtimeMs } catch { return 0 } })() }))
      .sort((a, b) => b.t - a.t)
      .slice(0, limit)
      .map(({ n }) => this.get(n.slice(0, -5)))
      .filter((r): r is ArtifactRecord => r !== undefined)
  }

  private save(r: ArtifactRecord): void {
    this.cache.set(r.artifactId, r)
    this.summaries?.set(r.artifactId, summarize(r))
    const tmp = `${this.file(r.artifactId)}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(r))
      renameSync(tmp, this.file(r.artifactId))
    } catch (error) {
      this.warn(`could not save artifact ${r.artifactId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export function summarize(r: ArtifactRecord): ArtifactSummary {
  return {
    artifactId: r.artifactId, title: r.title, type: r.type, ...(r.source ? { source: r.source } : {}),
    created: r.versions[0]!.at, updated: r.updated, versions: r.versions.map(v => v.version),
  }
}

const artifactResult = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    artifactId: { type: 'string' },
    version: { type: 'integer' },
    windowId: { type: 'string' },
    message: { type: 'string', required: true },
  },
} as const

const output = {
  schema: artifactResult,
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
}

function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`
}

/**
 * What get_artifact hands back for one version: the content, or (for a page too big to
 * read back, such as an Archify diagram) a short note on where it came from.
 */
export function readBack(r: ArtifactRecord, v: ArtifactVersion): string {
  if (v.content.length <= MAX_READBACK_CHARS) return v.content
  const from = r.source && v.version === latest(r).version ? ` It was shown from the file ${r.source}; to revise it, change that file and call open_artifact_from_file with this artifactId.` : ''
  return `(This version is ${v.content.length.toLocaleString('en')} characters, too big to read back here.${from} Its first lines:)\n${v.content.slice(0, 2_000)}`
}

/** The diagram JSON behind an Archify artifact (archify.ts), for get_artifact. */
export function candidateFor(workspace: string, source: string | undefined): string | undefined {
  if (!source || !source.startsWith('.archify/')) return undefined
  try { return readFileSync(join(workspace, dirname(source), 'candidate.json'), 'utf8') } catch { return undefined }
}

/**
 * Find a file Dan wants to show, inside his working folder only (links that lead
 * out of it are refused too). Returns the real path and the path relative to the
 * folder, or a reason to refuse.
 */
export function resolveWorkspaceFile(workspace: string, path: string): { real: string; rel: string; type: ArtifactType } | { error: string } {
  if (typeof path !== 'string' || path.trim() === '' || path.includes('\0')) return { error: 'Give the path of the file to show.' }
  const type = FILE_ARTIFACT_TYPES[extname(path).toLowerCase()]
  if (!type) return { error: 'Only .html, .svg and .md files can be shown as an artifact.' }
  let root: string
  let real: string
  try {
    root = realpathSync(workspace)
    real = realpathSync(isAbsolute(path) ? path : resolve(root, path))
  } catch {
    return { error: `There is no file ${path} in your working folder.` }
  }
  const rel = relative(root, real)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) return { error: 'Only files inside your working folder can be shown.' }
  let size: number
  try {
    const st = statSync(real)
    if (!st.isFile()) return { error: `${path} is not a file.` }
    size = st.size
  } catch {
    return { error: `There is no file ${path} in your working folder.` }
  }
  if (size > MAX_FILE_ARTIFACT_CHARS * 4) return { error: `${path} is too big to show (${Math.round(size / 1_000_000)} MB).` }
  return { real, rel: rel.split(sep).join('/'), type }
}

/**
 * Show an artifact: update its open window, or open a new one with its history.
 * With onlyIfOpen, a closed one stays closed (a live refresh never pops a window up).
 */
/**
 * Windows whose open was never confirmed (J-30), with the device each was sent to: the only ones
 * a later show reopens under the same id, and only on that same device.
 */
const unconfirmedWindows = new Map<string, string | undefined>()

/** The window id to reopen under for this artifact, if its last open was unconfirmed on this device. */
export function reusableWindow(r: ArtifactRecord, device: string | undefined): string | undefined {
  if (r.windowId === undefined || !unconfirmedWindows.has(r.windowId)) return undefined
  const was = unconfirmedWindows.get(r.windowId)
  return was === undefined || device === undefined || was === device ? r.windowId : undefined
}

/** After an open: forget a reused id, remember an unconfirmed one (with its device). */
export function noteOpen(windowId: string, result: { unconfirmed?: boolean; device?: string }): void {
  unconfirmedWindows.delete(windowId)
  if (result.unconfirmed) unconfirmedWindows.set(windowId, result.device)
}

export async function showArtifact(bridge: WindowBridge, store: ArtifactStore, r: ArtifactRecord, onlyIfOpen = false, to?: DeviceTarget): Promise<{ ok: boolean; windowId?: string; error?: string; unconfirmed?: boolean; looked?: boolean }> {
  const open = r.windowId !== undefined && bridge.openWindows().some(w => w.windowId === r.windowId)
  if (open) {
    const windowId = r.windowId!
    const result = await bridge.command(updateFrame(r, windowId), 8_000)
    if (result.ok) return { ok: true, windowId }
    // The window went away without telling us: open a fresh one.
  }
  if (onlyIfOpen) return { ok: false, error: 'not open' }
  // J-30: a window the relay is not sure about (an open that was never confirmed) is opened again
  // under the SAME id, on the same device. If it is up after all, the app says so and it is
  // brought to this version, instead of a second copy beside it.
  const reuse = open ? undefined : reusableWindow(r, bridge.whereNew?.(to))
  const windowId = reuse ?? `w-${randomUUID().slice(0, 8)}`
  const result = await bridge.command(openFrame(r, windowId), 10_000, to)
  noteOpen(windowId, result)
  if (result.ok) {
    store.setWindow(r.artifactId, windowId)
    // A reused window may hold an older version, however the open was confirmed (M1, review of PR 169).
    if (reuse !== undefined || result.already) await bridge.command(updateFrame(r, windowId), 8_000)
    return { ok: true, windowId }
  }
  // Not confirmed: keep the id, so the next show reuses that window rather than adding one.
  store.setWindow(r.artifactId, result.unconfirmed ? windowId : undefined)
  return { ok: false, ...(result.error ? { error: result.error } : {}), ...(result.unconfirmed ? { unconfirmed: true, looked: result.looked !== false } : {}) }
}

/** The end of a "saved but..." line: a plain refusal, or (J-30) a show the device never confirmed. */
export function notShownText(shown: { error?: string; unconfirmed?: boolean; looked?: boolean }): string {
  return shown.unconfirmed
    ? `the panel is ${unconfirmedText(shown.error, shown.looked !== false)}`
    : `could not show it: ${shown.error ?? 'no device is connected'}`
}

/** The conversation side of the tools (conversations.ts): which artefacts the current conversation made. */
export interface ArtifactScope {
  current(): { title: string; ids: string[]; deleted: string[] }
}

export function registerArtifactTools(ctx: Context, bridge: WindowBridge, store: ArtifactStore, workspace?: string, scope?: ArtifactScope): void {
  const isOpen = (r: ArtifactRecord) => r.windowId !== undefined && bridge.openWindows().some(w => w.windowId === r.windowId)
  const show = (r: ArtifactRecord) => showArtifact(bridge, store, r)
  /** open_artifact calls whose show was not confirmed, by type + title + content (J-30). */
  const unconfirmedOpens = new Map<string, { artifactId: string; until: number }>()

  ctx.tools.register(defineTool({
    name: 'open_artifact',
    description: 'Make a new artifact and show it in the artifact panel (beside the chat on the PC, a full-screen card on the phone): '
      + 'an app or tool, a chart, a formatted document, a diagram, an SVG or a file of code. Returns its artifactId for update_artifact.',
    parameters: {
      type: { type: 'string', required: true, enum: [...ARTIFACT_TYPES], description: 'react (one component, default export, Tailwind), html (a whole page), markdown, svg, mermaid or code.' },
      title: { type: 'string', required: true, description: 'Short title, at most 60 characters.' },
      content: { type: 'string', required: true, description: 'The whole artifact: the component, page, document, SVG, diagram source or code.' },
      language: { type: 'string', description: 'For type code: the language, e.g. python, rust, typescript, sql.' },
      parentId: { type: 'string', description: 'When this is built inside another artifact of this conversation (a shortlist for a draft), that artifact\'s id; the tray shows it under it.' },
    },
    output,
    async execute(args) {
      const why = refuse(args.content)
      if (why) return { ok: false, message: why }
      if (args.parentId !== undefined && !store.get(args.parentId)) return { ok: false, message: `No artifact ${args.parentId} to put it under. Use list_artifacts to find it.` }
      // J-30: the same artifact asked for again while its first show is unconfirmed is that
      // artifact shown again (same window), not a second copy.
      const key = JSON.stringify([args.type, args.title, args.content, args.language ?? '', args.parentId ?? '', scope?.current().title ?? ''])
      const again = unconfirmedOpens.get(key)
      const before = again !== undefined && again.until > Date.now() ? store.get(again.artifactId) : undefined
      const r = before ?? store.create(args.type, args.title, args.content, args.language, undefined, args.parentId)
      const shown = await show(r)
      if (shown.unconfirmed) unconfirmedOpens.set(key, { artifactId: r.artifactId, until: Date.now() + 5 * 60_000 })
      else unconfirmedOpens.delete(key)
      for (const [k, v] of unconfirmedOpens) if (v.until <= Date.now()) unconfirmedOpens.delete(k)
      if (before !== undefined && shown.ok) {
        return { ok: true, artifactId: r.artifactId, version: latest(r).version, windowId: shown.windowId!, message: `This is ${r.artifactId} "${r.title}", saved a moment ago; it is on the screen now (no second copy made).` }
      }
      ctx.logger.info(`jarvis-relay: open_artifact ${r.artifactId} (${r.type}, ${args.content.length} chars) ${shown.ok ? `in ${shown.windowId}` : `not shown: ${shown.error}`}`)
      if (before !== undefined) return { ok: false, artifactId: r.artifactId, version: latest(r).version, message: `This is ${r.artifactId} "${r.title}" (v${latest(r).version}), already saved a moment ago (nothing new was saved), and ${notShownText(shown)}.` }
      return shown.ok
        ? { ok: true, artifactId: r.artifactId, version: 1, windowId: shown.windowId!, message: `Opened artifact ${r.artifactId} "${r.title}" (v1).` }
        : { ok: false, artifactId: r.artifactId, version: 1, message: `Saved artifact ${r.artifactId} (v1), but ${notShownText(shown)}.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'update_artifact',
    description: 'Revise an artifact: the whole new content replaces the shown one as the next version (v2, v3...). '
      + 'Earlier versions are kept and the user can flip back to them. Reopens the panel if it was closed.',
    parameters: {
      artifactId: { type: 'string', required: true, description: 'Id from open_artifact or list_artifacts.' },
      content: { type: 'string', required: true, description: 'The whole new content (not a diff).' },
      title: { type: 'string', description: 'New title, if it should change.' },
    },
    output,
    async execute(args) {
      if (!store.get(args.artifactId)) return { ok: false, message: `No artifact ${args.artifactId}. Use list_artifacts to find it.` }
      const why = refuse(args.content)
      if (why) return { ok: false, message: why }
      const r = store.update(args.artifactId, args.content, args.title)!
      const version = latest(r).version
      const shown = await show(r)
      return shown.ok
        ? { ok: true, artifactId: r.artifactId, version, windowId: shown.windowId!, message: `Updated ${r.artifactId} "${r.title}" to v${version}.` }
        : { ok: false, artifactId: r.artifactId, version, message: `Saved v${version} of ${r.artifactId}, but ${notShownText(shown)}.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'get_artifact',
    description: 'Read an artifact\'s content (the latest version, or the one given), to revise it. With show true, also reopen it on the user\'s screen.',
    parameters: {
      artifactId: { type: 'string', required: true, description: 'Id from open_artifact or list_artifacts.' },
      version: { type: 'integer', description: 'Version number; default the latest.' },
      show: { type: 'boolean', description: 'Also open it in the artifact panel.' },
    },
    output,
    async execute(args) {
      const r = store.get(args.artifactId)
      if (!r) return { ok: false, message: `No artifact ${args.artifactId}. Use list_artifacts to find it.` }
      const v = args.version === undefined ? latest(r) : r.versions.find(x => x.version === args.version)
      if (!v) return { ok: false, message: `${r.artifactId} has versions ${r.versions[0]!.version} to ${latest(r).version}.` }
      let note = ''
      if (args.show) {
        const shown = await show(r)
        note = shown.ok ? ' It is open on the screen.' : ` Not shown: ${notShownText(shown)}.`
      }
      const head = `${r.artifactId} "${r.title}" (${r.type}${r.language ? `, ${r.language}` : ''}), v${v.version} of ${latest(r).version}.${note}`
      const diagram = workspace !== undefined && v.version === latest(r).version ? candidateFor(workspace, r.source) : undefined
      if (diagram !== undefined) return { ok: true, artifactId: r.artifactId, version: v.version, message: `${head} An Archify diagram; its diagram JSON (change it and call archify_draw with artifactId ${r.artifactId}):\n\n${diagram}` }
      return { ok: true, artifactId: r.artifactId, version: v.version, message: `${head}\n\n${readBack(r, v)}` }
    },
  }))

  if (workspace !== undefined) {
    ctx.tools.register(defineTool({
      name: 'open_artifact_from_file',
      description: 'Show a page you made as a file (an Archify diagram, or any .html, .svg or .md file in your working folder) in the artifact panel, '
        + 'without pasting it. With artifactId, it becomes the next version of that artifact. Files up to 1.6 MB.',
      parameters: {
        path: { type: 'string', required: true, description: 'The file, relative to your working folder (e.g. .archify/architecture-voice-20261207-140000/voice.html).' },
        title: { type: 'string', required: true, description: 'Short title, at most 60 characters.' },
        artifactId: { type: 'string', description: 'To add a version to an artifact you showed before.' },
      },
      output,
      async execute(args) {
        const found = resolveWorkspaceFile(workspace, args.path)
        if ('error' in found) return { ok: false, message: found.error }
        const before = args.artifactId === undefined ? undefined : store.get(args.artifactId)
        if (args.artifactId !== undefined && !before) return { ok: false, message: `No artifact ${args.artifactId}. Use list_artifacts to find it.` }
        if (before && before.type !== found.type) return { ok: false, message: `${before.artifactId} is ${before.type}, but ${args.path} is ${found.type}.` }
        let content: string
        try { content = readFileSync(found.real, 'utf8') } catch { return { ok: false, message: `Could not read ${args.path}.` } }
        const why = refuse(content, MAX_FILE_ARTIFACT_CHARS)
        if (why) return { ok: false, message: why }
        const r = before ? store.update(before.artifactId, content, args.title, found.rel)! : store.create(found.type, args.title, content, undefined, found.rel)
        const version = latest(r).version
        const shown = await show(r)
        ctx.logger.info(`jarvis-relay: open_artifact_from_file ${r.artifactId} v${version} (${found.rel}, ${content.length} chars) ${shown.ok ? `in ${shown.windowId}` : `not shown: ${shown.error}`}`)
        return shown.ok
          ? { ok: true, artifactId: r.artifactId, version, windowId: shown.windowId!, message: `Showing ${found.rel} as artifact ${r.artifactId} "${r.title}" (v${version}).` }
          : { ok: false, artifactId: r.artifactId, version, message: `Saved ${found.rel} as ${r.artifactId} (v${version}), but ${notShownText(shown)}.` }
      },
    }))
  }

  ctx.tools.register(defineTool({
    name: 'list_artifacts',
    description: 'List the artifacts made in this conversation (the user\'s tray), or with all true your recent artifacts from every conversation (newest first): id, title, type, versions and when last changed.',
    parameters: {
      all: { type: 'boolean', description: 'Also earlier conversations\' artifacts (the 20 most recent).' },
    },
    output,
    async execute(args) {
      const line = (r: ArtifactRecord, note = '') => `${r.artifactId}: "${r.title}" (${r.type}, v${latest(r).version}, ${ago(r.updated)}${isOpen(r) ? ', open' : ''}${note})`
      if (scope !== undefined && args.all !== true) {
        const cur = scope.current()
        const mine = cur.ids.map(id => store.get(id)).filter((r): r is ArtifactRecord => r !== undefined).sort((a, b) => b.updated - a.updated)
        const gone = cur.deleted.map(id => store.get(id)).filter((r): r is ArtifactRecord => r !== undefined)
        if (mine.length === 0 && gone.length === 0) return { ok: true, message: `Nothing made in this conversation ("${cur.title}") yet. list_artifacts with all true lists earlier ones.` }
        return {
          ok: true,
          message: [`This conversation ("${cur.title}"):`, ...mine.map(r => line(r)), ...gone.map(r => line(r, ', deleted by the user'))].join('\n'),
        }
      }
      const all = store.list(20)
      if (all.length === 0) return { ok: true, message: 'No artifacts yet.' }
      return { ok: true, message: all.map(r => line(r)).join('\n') }
    },
  }))
}

/**
 * The builder helper's artifact tools (docs/helpers.md). Same names as Dan's, but
 * nothing is shown: the helper makes and revises, and Dan shows the result with
 * get_artifact(show: true). A helper may revise only artifacts it made itself, so
 * it cannot change what is on the user's screen.
 */
export function helperArtifactTools(store: ArtifactStore, made: Set<string>, note: (text: string) => void, conversationId?: string, requestId?: string): ToolDefinition[] {
  return [
    defineTool({
      name: 'open_artifact',
      description: 'Make a new artifact (kept hidden until Dan shows it): an app or tool, a chart, a formatted document, a diagram, '
        + 'an SVG or a file of code. Returns its artifactId for update_artifact.',
      parameters: {
        type: { type: 'string', required: true, enum: [...ARTIFACT_TYPES], description: 'react (one component, default export, Tailwind), html (a whole page), markdown, svg, mermaid or code.' },
        title: { type: 'string', required: true, description: 'Short title, at most 60 characters.' },
        content: { type: 'string', required: true, description: 'The whole artifact.' },
        language: { type: 'string', description: 'For type code: the language.' },
      },
      output,
      async execute(args) {
        const why = refuse(args.content)
        if (why) return { ok: false, message: why }
        // Filed under the conversation the helper was started in, even if the user moved on since,
        // and named after the request that asked for it (the chat chip and the tray's "from" line).
        const r = store.create(args.type, args.title, args.content, args.language, undefined, undefined, conversationId, requestId)
        made.add(r.artifactId)
        note(`made ${r.artifactId}`)
        return { ok: true, artifactId: r.artifactId, version: 1, message: `Saved artifact ${r.artifactId} "${r.title}" (v1). It stays hidden until Dan shows it.` }
      },
    }),
    defineTool({
      name: 'update_artifact',
      description: 'Revise an artifact you made: the whole new content becomes the next version (v2, v3...).',
      parameters: {
        artifactId: { type: 'string', required: true, description: 'Id from your open_artifact.' },
        content: { type: 'string', required: true, description: 'The whole new content (not a diff).' },
        title: { type: 'string', description: 'New title, if it should change.' },
      },
      output,
      async execute(args) {
        if (!made.has(args.artifactId) || !store.get(args.artifactId)) return { ok: false, message: `You can only revise artifacts you made (${[...made].join(', ') || 'none yet'}).` }
        const why = refuse(args.content)
        if (why) return { ok: false, message: why }
        const r = store.update(args.artifactId, args.content, args.title, undefined, requestId ?? null)!
        note(`revised ${r.artifactId}`)
        return { ok: true, artifactId: r.artifactId, version: latest(r).version, message: `Saved v${latest(r).version} of ${r.artifactId}.` }
      },
    }),
    defineTool({
      name: 'get_artifact',
      description: 'Read an artifact\'s content (the latest version, or the one given).',
      parameters: {
        artifactId: { type: 'string', required: true, description: 'Id from open_artifact.' },
        version: { type: 'integer', description: 'Version number; default the latest.' },
      },
      output,
      async execute(args) {
        const r = store.get(args.artifactId)
        if (!r) return { ok: false, message: `No artifact ${args.artifactId}.` }
        const v = args.version === undefined ? latest(r) : r.versions.find(x => x.version === args.version)
        if (!v) return { ok: false, message: `${r.artifactId} has versions ${r.versions[0]!.version} to ${latest(r).version}.` }
        return { ok: true, artifactId: r.artifactId, version: v.version, message: `${r.artifactId} "${r.title}" (${r.type}), v${v.version} of ${latest(r).version}.\n\n${readBack(r, v)}` }
      },
    }),
  ]
}
