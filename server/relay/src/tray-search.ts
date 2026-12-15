/**
 * Search for the tray (docs/conversations.md): one box that finds conversations, artefacts and
 * notes by their titles and by the words inside them, and lines said in any conversation.
 * Dan gets the same search as `tray_search`, so "find the EV charger doc" opens it.
 *
 * One SQLite file with FTS5 (`node:sqlite`, no dependency) beside the conversations:
 *   lines   every chat line of every conversation (the text the conversation files keep,
 *           redacted there), with no age limit: an old conversation is found by what was said
 *   items   the latest version of each artefact and note, as plain words (markup stripped,
 *           the first 200k characters)
 * Titles are matched from memory (they are few and short). The index is filled as lines and
 * versions arrive, and built once from the files when it is new or its layout changed. It is
 * only an index: deleting it loses nothing, the next start builds it again.
 *
 * No DSH imports, so it is unit-tested as is.
 */

import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChatLine } from './chat-log.ts'
import type { ConversationMeta, ConversationSource, TrayKind } from './conversations.ts'
import { excerpt, queryWords, toMatch } from './history.ts'

/** Bump when the tables change: the index is then built again from the files. */
const LAYOUT = '1'
/** Characters of an artefact's or note's text that are indexed. */
export const MAX_ITEM_CHARS = 200_000
/** Characters of one chat line that are indexed. */
const MAX_LINE_CHARS = 8_000
export const MAX_FOUND_ARTIFACTS = 40
export const MAX_FOUND_CONVERSATIONS = 25
export const MAX_FOUND_LINES = 25
/** The Artefacts tab with nothing typed: the newest this many. */
export const MAX_LIBRARY = 120
export const MAX_QUERY_CHARS = 200
export const FIND_KINDS = ['app', 'document', 'picture', 'diagram', 'code', 'note'] as const

export interface FoundArtifact {
  artifactId: string
  title: string
  type: string
  kind: TrayKind
  version: number
  updated: number
  conversationId?: string
  conversationTitle?: string
  /** The words around the match inside it (not for a title match). */
  snippet?: string
  deletedAt?: number
  starred?: true
}

export interface FoundConversation {
  id: string
  title: string
  updated: number
  count: number
  source?: ConversationSource
  current?: true
  topic?: string
  pinned?: true
  archived?: true
}

export interface FoundLine {
  conversationId: string
  conversationTitle: string
  lineId: string
  who: 'me' | 'dan'
  at: number
  snippet: string
}

/** The `tray.found` frame's body. */
export interface TrayFound {
  query: string
  kind?: TrayKind
  artifacts: FoundArtifact[]
  conversations: FoundConversation[]
  lines: FoundLine[]
  /** Every live artefact by kind (the Artefacts tab's headings). */
  counts: Partial<Record<TrayKind, number>>
}

/** An artefact's or note's content as plain words: tags, scripts and styles out, entities decoded. */
export function plainText(type: string, content: string): string {
  let t = content
  if (type === 'html' || type === 'svg') {
    t = t.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ')
  } else if (type === 'react') {
    // The words a person sees are in the JSX text and the strings; tags and braces are noise.
    t = t.replace(/<\/?[A-Za-z][^>]*>/g, ' ').replace(/[{}()[\];=<>]/g, ' ')
  } else if (type === 'markdown' || type === 'note') {
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#*_`>|~-]{1,}/g, ' ')
  }
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  return t.replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_CHARS)
}

/** True when every word of the query is in the title (the last may be a prefix of a word). */
export function titleMatches(title: string, query: string): boolean {
  const words = queryWords(query)
  if (words.length === 0) return false
  const have = queryWords(title)
  return words.every((w, i) => have.some(h => (i === words.length - 1 ? h.startsWith(w) : h === w || h.startsWith(w))))
}

export class TrayIndex {
  readonly path: string
  private readonly db: DatabaseSync
  private building = false

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.path = join(dir, 'search.db')
    this.db = TrayIndex.open(this.path)
    if (this.layout() !== LAYOUT) {
      // An index from another layout: start it again (it is only an index).
      this.db.close()
      for (const f of [this.path, `${this.path}-wal`, `${this.path}-shm`]) rmSync(f, { force: true })
      this.db = TrayIndex.open(this.path)
    }
  }

  private static open(path: string): DatabaseSync {
    const db = new DatabaseSync(path)
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS lines USING fts5(
        text, line_id UNINDEXED, conv UNINDEXED, who UNINDEXED, at UNINDEXED, tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
      CREATE VIRTUAL TABLE IF NOT EXISTS items USING fts5(text, item_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');
    `)
    return db
  }

  private layout(): string | undefined {
    try {
      return (this.db.prepare('SELECT v FROM meta WHERE k = ?').get('layout') as { v: string } | undefined)?.v
    } catch { return undefined }
  }

  /** False until the index has been built from the files once (and while it is being built). */
  get ready(): boolean {
    return !this.building && (this.db.prepare('SELECT v FROM meta WHERE k = ?').get('built') as { v: string } | undefined)?.v === LAYOUT
  }

  close(): void { this.db.close() }

  /** One chat line of conversation `conv` (each line once, whatever calls it twice). */
  addLine(conv: string, line: ChatLine): void {
    if (typeof line.text !== 'string' || line.text.trim() === '') return
    if (Number(this.db.prepare('INSERT OR IGNORE INTO seen (id) VALUES (?)').run(line.id).changes) === 0) return
    this.db.prepare('INSERT INTO lines (text, line_id, conv, who, at) VALUES (?, ?, ?, ?, ?)')
      .run(line.text.slice(0, MAX_LINE_CHARS), line.id, conv, line.who === 'me' ? 'me' : 'dan', line.at)
  }

  /** An artefact's or note's latest text, in place of what was indexed for it. */
  setItem(id: string, text: string): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM items WHERE item_id = ?').run(id)
      if (text.trim() !== '') this.db.prepare('INSERT INTO items (text, item_id) VALUES (?, ?)').run(text.slice(0, MAX_ITEM_CHARS), id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  removeItem(id: string): void {
    this.db.prepare('DELETE FROM items WHERE item_id = ?').run(id)
  }

  /**
   * Build the index from the files: every conversation's lines and every item's text. Yields to
   * the event loop between conversations and items, so a big build never stalls Dan.
   */
  async rebuild(src: { conversations: () => Iterable<{ id: string; lines: () => readonly ChatLine[] }>; items: () => Iterable<string>; text: (id: string) => string | undefined }): Promise<{ lines: number; items: number }> {
    this.building = true
    const pause = () => new Promise<void>(r => setImmediate(r))
    let lines = 0, items = 0
    try {
      this.db.exec('DELETE FROM lines; DELETE FROM seen; DELETE FROM items; DELETE FROM meta;')
      this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('layout', LAYOUT)
      for (const c of src.conversations()) {
        this.db.exec('BEGIN')
        try {
          for (const l of c.lines()) { this.addLine(c.id, l); lines += 1 }
          this.db.exec('COMMIT')
        } catch (error) {
          this.db.exec('ROLLBACK')
          throw error
        }
        await pause()
      }
      let n = 0
      for (const id of src.items()) {
        const t = src.text(id)
        if (t !== undefined) { this.setItem(id, t); items += 1 }
        if (++n % 10 === 0) await pause()
      }
      this.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('built', LAYOUT)
    } finally {
      this.building = false
    }
    return { lines, items }
  }

  /** Chat lines with every word of the query, best match first, then newest. */
  matchLines(query: string, limit = MAX_FOUND_LINES): Array<{ lineId: string; conv: string; who: 'me' | 'dan'; at: number; text: string }> {
    const match = toMatch(query)
    if (match === undefined) return []
    const rows = this.db.prepare(`
      SELECT text, line_id, conv, who, at FROM lines WHERE lines MATCH ? ORDER BY bm25(lines) ASC, at DESC LIMIT ?
    `).all(match, limit) as Array<{ text: string; line_id: string; conv: string; who: string; at: number }>
    return rows.map(r => ({ lineId: r.line_id, conv: r.conv, who: r.who === 'me' ? 'me' : 'dan', at: Number(r.at), text: r.text }))
  }

  /** Items whose text has every word of the query, best match first. */
  matchItems(query: string, limit = MAX_FOUND_ARTIFACTS): Array<{ id: string; text: string }> {
    const match = toMatch(query)
    if (match === undefined) return []
    const rows = this.db.prepare('SELECT text, item_id FROM items WHERE items MATCH ? ORDER BY bm25(items) ASC LIMIT ?')
      .all(match, limit) as Array<{ text: string; item_id: string }>
    return rows.map(r => ({ id: r.item_id, text: r.text }))
  }

  size(): { lines: number; items: number } {
    const n = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n)
    return { lines: n('SELECT COUNT(*) AS n FROM lines'), items: n('SELECT COUNT(*) AS n FROM items') }
  }
}

/** What `find` needs to know of the rest of the relay. */
export interface FindSources {
  index: TrayIndex
  conversations: () => readonly ConversationMeta[]
  currentId: () => string
  /** Every tray item (artefact or note) with the conversation it belongs to. */
  items: () => Iterable<{ artifactId: string; title: string; type: string; kind: TrayKind; version: number; updated: number; conversationId?: string; deletedAt?: number; starred?: true }>
  /** Live artefacts per conversation, as the tray counts them. */
  count: (conversationId: string) => number
  /** True when a conversation is in the Archive. */
  archived?: (c: ConversationMeta) => boolean
}

/**
 * The tray's search. With words: artefacts (title matches first, then matches inside), the
 * conversations whose title or chat has them, and the lines that said them. With no words: the
 * newest artefacts (the Artefacts tab), of one kind when `kind` is given.
 */
export function find(src: FindSources, rawQuery: string, kind?: TrayKind): TrayFound {
  const query = String(rawQuery ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS)
  const convs = new Map(src.conversations().map(c => [c.id, c]))
  const cur = src.currentId()
  const all = [...src.items()]
  const counts: Partial<Record<TrayKind, number>> = {}
  for (const a of all) if (a.deletedAt === undefined) counts[a.kind] = (counts[a.kind] ?? 0) + 1
  const ofKind = all.filter(a => kind === undefined || a.kind === kind)
  const withConv = (a: (typeof all)[number], snippet?: string): FoundArtifact => {
    const c = a.conversationId === undefined ? undefined : convs.get(a.conversationId)
    return {
      artifactId: a.artifactId, title: a.title, type: a.type, kind: a.kind, version: a.version, updated: a.updated,
      ...(c === undefined ? {} : { conversationId: c.id, conversationTitle: c.title }),
      ...(snippet === undefined ? {} : { snippet }),
      ...(a.deletedAt === undefined ? {} : { deletedAt: a.deletedAt }),
      ...(a.starred === undefined ? {} : { starred: true as const }),
    }
  }
  const base = { query, ...(kind === undefined ? {} : { kind }), counts }
  if (queryWords(query).length === 0) {
    // Starred ones first, then the newest.
    const artifacts = ofKind.filter(a => a.deletedAt === undefined).sort((x, y) => Number(y.starred ?? 0) - Number(x.starred ?? 0) || y.updated - x.updated).slice(0, MAX_LIBRARY).map(a => withConv(a))
    return { ...base, artifacts, conversations: [], lines: [] }
  }
  // Artefacts: a title match first (newest first), then matches inside (best first).
  const byId = new Map(ofKind.map(a => [a.artifactId, a]))
  const found: FoundArtifact[] = []
  const taken = new Set<string>()
  for (const a of ofKind.filter(x => titleMatches(x.title, query)).sort((x, y) => y.updated - x.updated)) {
    found.push(withConv(a))
    taken.add(a.artifactId)
  }
  for (const hit of src.index.matchItems(query, MAX_FOUND_ARTIFACTS * 2)) {
    const a = byId.get(hit.id)
    if (a === undefined || taken.has(a.artifactId)) continue
    found.push(withConv(a, excerpt(hit.text, query, 140)))
    taken.add(a.artifactId)
  }
  // Lines, and the conversations they were said in.
  const lines: FoundLine[] = []
  const lineConvs = new Set<string>()
  for (const l of src.index.matchLines(query, MAX_FOUND_LINES * 2)) {
    const c = convs.get(l.conv)
    if (c === undefined) continue
    lineConvs.add(c.id)
    if (lines.length < MAX_FOUND_LINES) lines.push({ conversationId: c.id, conversationTitle: c.title, lineId: l.lineId, who: l.who, at: l.at, snippet: excerpt(l.text, query, 140) })
  }
  const asFound = (c: ConversationMeta): FoundConversation => ({
    id: c.id, title: c.title, updated: c.updated, count: src.count(c.id),
    ...(c.source === undefined ? {} : { source: c.source }), ...(c.id === cur ? { current: true as const } : {}),
    ...(c.topic === undefined ? {} : { topic: c.topic }), ...(c.pinned === undefined ? {} : { pinned: true as const }),
    ...(src.archived?.(c) ? { archived: true as const } : {}),
  })
  const titled = [...convs.values()].filter(c => titleMatches(c.title, query)).sort((x, y) => y.updated - x.updated)
  const said = [...lineConvs].map(id => convs.get(id)!).filter(c => !titleMatches(c.title, query)).sort((x, y) => y.updated - x.updated)
  const conversations = [...titled, ...said].slice(0, MAX_FOUND_CONVERSATIONS).map(asFound)
  return { ...base, artifacts: found.slice(0, MAX_FOUND_ARTIFACTS), conversations, lines }
}

/** The tray_search tool's answer: short lines Dan can act on (ids to open, titles to say). */
export function findText(f: TrayFound, zone?: string): string {
  const day = (ms: number) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short', year: 'numeric' }).format(ms)
  if (f.artifacts.length === 0 && f.conversations.length === 0 && f.lines.length === 0) {
    return f.query === '' ? 'There are no artefacts yet.' : `Nothing in the tray matches "${f.query}": no artefact, conversation or chat line.`
  }
  const out: string[] = []
  if (f.artifacts.length > 0) {
    out.push(`Artefacts (${f.artifacts.length}):`)
    for (const a of f.artifacts.slice(0, 12)) {
      out.push(`- ${a.artifactId} "${a.title}" (${a.kind}, v${a.version}, ${day(a.updated)}${a.conversationTitle ? `, in "${a.conversationTitle}"` : ''}${a.deletedAt ? ', deleted by the user' : ''})${a.snippet ? `: …${a.snippet}…` : ''}`)
    }
  }
  if (f.conversations.length > 0) {
    out.push(`Conversations (${f.conversations.length}):`)
    for (const c of f.conversations.slice(0, 8)) out.push(`- "${c.title}" (${day(c.updated)}, ${c.count} artefact${c.count === 1 ? '' : 's'}${c.topic ? `, ${c.topic}` : ''}${c.archived ? ', archived' : ''}${c.current ? ', the current one' : ''})`)
  }
  if (f.lines.length > 0) {
    out.push(`Said in chat (${f.lines.length}):`)
    for (const l of f.lines.slice(0, 8)) out.push(`- ${l.who === 'me' ? 'The user' : 'Dan'}, ${day(l.at)}, in "${l.conversationTitle}": ${l.snippet}`)
  }
  out.push('To open an artefact, call get_artifact with its id and show true. A conversation can only be reopened by the user, from the tray.')
  return out.join('\n')
}
