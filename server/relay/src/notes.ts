/**
 * Dan's notes, kept (docs/conversations.md, "Notes in the tray").
 *
 * A note (open_window kind "note") used to live only in the window on the device that showed
 * it: the other device had nothing to open, and the chip under the reply was a label. Now each
 * note is saved here when Dan opens it, follows his update_window changes, and is filed in the
 * conversation like an artefact, so the tray lists it and the reply's chip opens it on whichever
 * device is tapped. The text is only ever shown in a note window (plain text, no scripts).
 *
 * One file per note, $DSH_HOME/jarvis-notes/note-<12 hex>.json; the newest MAX_NOTES are kept.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ArtifactSummary } from './conversations.ts'
import type { NoteStyle } from './protocol.ts'

export const NOTE_ID = /^note-[a-z0-9]{1,40}$/
export const isNoteId = (id: unknown): id is string => typeof id === 'string' && NOTE_ID.test(id)
/** Notes kept at most; the oldest go first (a conversation then simply no longer lists them). */
export const MAX_NOTES = 500
const MAX_TITLE = 60
const MAX_CONTENT = 20_000

export interface NoteRecord {
  noteId: string
  title: string
  content: string
  style?: NoteStyle
  created: number
  updated: number
  /** How many times Dan changed it (1 = as first shown). */
  version: number
  /** Windows that show (or showed) it, newest last: update_window on any of them changes it. */
  windows: string[]
}

export class NoteStore {
  private readonly dir: string
  private readonly max: number
  private notes: Map<string, NoteRecord> | undefined
  private readonly byWindow = new Map<string, string>()
  /** Called once for each new note (conversations.ts files it under the running request). */
  onCreate: ((n: NoteRecord) => void) | undefined
  /** Dan changed a note (its chip and tray row stay; the tray shows the new title). */
  onUpdate: ((n: NoteRecord) => void) | undefined
  private readonly warn: (m: string) => void

  constructor(dir: string, warn: (m: string) => void = () => {}, max = MAX_NOTES) {
    this.dir = dir
    this.max = max
    this.warn = warn
    mkdirSync(dir, { recursive: true })
  }

  private file(id: string): string { return join(this.dir, `${id}.json`) }

  private all(): Map<string, NoteRecord> {
    if (this.notes) return this.notes
    const map = new Map<string, NoteRecord>()
    let names: string[] = []
    try { names = readdirSync(this.dir).filter(n => /^note-[a-z0-9]+\.json$/.test(n)) } catch { /* empty */ }
    for (const n of names) {
      try {
        const r = JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as NoteRecord
        if (r.noteId !== n.slice(0, -5) || typeof r.content !== 'string' || typeof r.title !== 'string') continue
        if (!Array.isArray(r.windows)) r.windows = []
        map.set(r.noteId, r)
        for (const w of r.windows) this.byWindow.set(w, r.noteId)
      } catch { /* a broken file is skipped */ }
    }
    this.notes = map
    return map
  }

  private save(r: NoteRecord): void {
    const tmp = `${this.file(r.noteId)}.tmp`
    writeFileSync(tmp, JSON.stringify(r))
    renameSync(tmp, this.file(r.noteId))
  }

  /** Dan showed a new note in window `windowId`. */
  create(windowId: string, title: string, content: string, style?: NoteStyle): NoteRecord {
    const now = Date.now()
    const r: NoteRecord = {
      noteId: `note-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      title: title.trim().slice(0, MAX_TITLE) || 'Note',
      content: content.slice(0, MAX_CONTENT),
      ...(style === undefined ? {} : { style }),
      created: now, updated: now, version: 1, windows: [windowId],
    }
    this.all().set(r.noteId, r)
    this.byWindow.set(windowId, r.noteId)
    this.save(r)
    this.prune()
    try { this.onCreate?.(r) } catch (error) { this.warn(`note ${r.noteId} not filed: ${String(error)}`) }
    return r
  }

  /** Dan changed what a window shows (update_window): the note follows, when it is one. */
  update(windowId: string, change: { title?: string; content?: string; style?: NoteStyle }): NoteRecord | undefined {
    const id = (this.all(), this.byWindow.get(windowId))
    const r = id === undefined ? undefined : this.all().get(id)
    if (!r) return undefined
    if (change.title?.trim()) r.title = change.title.trim().slice(0, MAX_TITLE)
    if (change.content !== undefined) r.content = change.content.slice(0, MAX_CONTENT)
    if (change.style !== undefined) r.style = { ...r.style, ...change.style }
    r.updated = Date.now()
    r.version++
    this.save(r)
    try { this.onUpdate?.(r) } catch (error) { this.warn(`note ${r.noteId} update not noted: ${String(error)}`) }
    return r
  }

  get(id: string): NoteRecord | undefined {
    return isNoteId(id) ? this.all().get(id) : undefined
  }

  /** The note a window shows, if it is one. */
  ofWindow(windowId: string): NoteRecord | undefined {
    const id = (this.all(), this.byWindow.get(windowId))
    return id === undefined ? undefined : this.all().get(id)
  }

  /** The note is shown in another window too (opened again from the tray or a chip). */
  addWindow(id: string, windowId: string): void {
    const r = this.get(id)
    if (!r || r.windows.includes(windowId)) return
    r.windows = [...r.windows, windowId].slice(-8)
    this.byWindow.set(windowId, r.noteId)
    this.save(r)
  }

  /** One note as the tray lists it (no content), or undefined when it is gone. */
  summary(id: string): ArtifactSummary | undefined {
    const r = this.get(id)
    if (!r) return undefined
    return { artifactId: r.noteId, title: r.title, type: 'note', created: r.created, updated: r.updated, versions: [1] }
  }

  private prune(): void {
    const map = this.all()
    if (map.size <= this.max) return
    const old = [...map.values()].sort((a, b) => a.created - b.created).slice(0, map.size - this.max)
    for (const r of old) {
      map.delete(r.noteId)
      for (const w of r.windows) if (this.byWindow.get(w) === r.noteId) this.byWindow.delete(w)
      try { rmSync(this.file(r.noteId), { force: true }) } catch { /* already gone */ }
    }
  }
}
