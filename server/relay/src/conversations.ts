/**
 * Conversations and the artefact tray (docs/conversations.md).
 *
 * A conversation is one thread of work with Dan: an id, a title (its first request, cut to
 * 40 characters, which the user may rename), when it started, its chat lines and the
 * artefacts made in it. There is one current conversation, shared by the PC and the phone
 * (Dan has one brain); each device still shows only its own lines of it (docs/history.md).
 *
 * The tray on each device answers "what came out of this conversation?": the current
 * conversation's artefacts (children one level under their parent), then the earlier
 * conversations, newest first: the newest few hundred in the frame (the app folds them by day,
 * month and year), and only a count per month for older ones, fetched when a month is opened.
 * When nothing has been said for the quiet gap (3 hours unless the user picks another in the
 * tray), the next thing said starts a new conversation by itself. A conversation that Dan's own
 * announcements started (a reminder, Alfred finishing, a helper finishing) carries that source
 * until the user says something in it; the app lists those as one row per source. "New conversation" starts an empty one, and Dan starts a fresh
 * brain conversation at his next turn; reopening an earlier one brings back its lines and tray.
 *
 * Stored in $DSH_HOME/jarvis-conversations:
 *   index.json      the conversations, which is current, and which conversation made each
 *                   artefact (its parent, and when the user deleted it). The artefact files
 *                   themselves (jarvis-artifacts) are never changed by this module.
 *   <id>.jsonl      the chat lines of one conversation (all devices), oldest first.
 *
 * Only the user changes the tray: there is no tool for Dan to delete, move or rename a tray
 * item, and a delete only marks the artefact (its versions stay, and Restore brings it back).
 *
 * No DSH imports, so it is unit-tested as is.
 */

import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatLine } from './chat-log.ts'
import { DEFAULT_LIMIT, MAX_HISTORY_BYTES, MAX_LIMIT } from './chat-log.ts'

export const TITLE_CHARS = 40
export const NEW_TITLE = 'New conversation'
/** Lines kept in one conversation's file (and in memory for the current one). */
export const KEEP_CONVERSATION_LINES = 2_000
/** The tray's "from" line: the request's words, at most this many characters. */
export const REQUEST_CHARS = 80
/** Later requests remembered per artefact. */
export const MAX_UPDATED_BY = 5
/** Old chat is split into separate conversations where nothing was said for this long. */
export const MIGRATION_GAP_MS = 3 * 60 * 60 * 1000
/** Earlier conversations sent in the tray frame; older ones go as a count per month. */
export const RECENT_ROWS = 300
/** Conversations sent for one month when the user opens it. */
export const MAX_FOLD_ROWS = 500
/** The quiet gaps the user can pick (hours; 0 = never start one by itself). */
export const GAP_CHOICES = [0, 1, 3, 6, 12] as const
export const DEFAULT_GAP_HOURS = 3
/** Who started a conversation that the user has not spoken in yet. */
export const CONVERSATION_SOURCES = ['reminder', 'alfred', 'helper'] as const
export type ConversationSource = typeof CONVERSATION_SOURCES[number]
/** The topics a conversation can have until the user edits the list. */
export const DEFAULT_TOPICS = ['Work', 'Health', 'Projects', 'Home', 'Research', 'People'] as const
export const MAX_TOPICS = 12
export const TOPIC_CHARS = 24
/** A conversation started by one of Dan's announcements gets its source's topic (no model call). */
export const SOURCE_TOPIC: Record<ConversationSource, string> = { reminder: 'Home', alfred: 'Projects', helper: 'Research' }
/** Conversations untouched this long fold into the Archive (nothing is deleted). */
export const ARCHIVE_AFTER_MS = 90 * 86_400_000
/** Conversations sent when the user opens the Archive. */
export const MAX_ARCHIVE_ROWS = 500
/** Dan's title and topic suggestion is tried at most this many times per conversation. */
export const MAX_SUGGEST_TRIES = 3

export interface ConversationMeta {
  id: string
  title: string
  /** The user renamed it: the first request no longer sets the title. */
  named?: true
  created: number
  updated: number
  /** Made when conversations began, from older chat or artefacts. */
  migrated?: true
  /** Started by Dan's own announcement, and the user has said nothing in it yet. */
  source?: ConversationSource
  /** Its topic (one of the user's topics), and who chose it: the user's choice is never overwritten. */
  topic?: string
  topicBy?: 'user' | 'dan' | 'source'
  /** Dan suggested its title and topic (ms); `tries` counts failed attempts. */
  suggested?: number
  tries?: number
  /** Pinned to the top of the tray by the user (ms). */
  pinned?: number
  /** Archived by the user (ms). Untouched for 90 days also archives it. */
  archived?: number
  /** Last reopened or taken out of the Archive (ms): resets the 90 days. */
  opened?: number
}

export interface ArtifactLink {
  /** The conversation that made it. */
  c: string
  /** The artefact it was built inside, if any. */
  p?: string
  /** When the user deleted it from the tray (ms); its versions are kept. */
  d?: number
  /** The request (chat turn id) that made it, when one did. */
  r?: string
  /** Later requests that made a new version of it, oldest first (the last few). */
  u?: string[]
  /** Starred by the user (ms): heads the Artefacts tab. */
  s?: number
}

/** What the tray needs to know of an artefact (artifacts.ts keeps these without the content). */
export interface ArtifactSummary {
  artifactId: string
  title: string
  type: string
  source?: string
  created: number
  updated: number
  versions: number[]
}

export type TrayKind = 'app' | 'document' | 'picture' | 'diagram' | 'code' | 'note'

export interface TrayArtifact {
  artifactId: string
  title: string
  type: string
  kind: TrayKind
  version: number
  versions: number
  created: number
  updated: number
  parentId?: string
  deletedAt?: number
  /** The request that made it: its chat lines are `<requestId>:me` / `:dan`. */
  requestId?: string
  /** That request's words (shortened), when the conversation still has the line. */
  request?: string
  /** Later requests that changed it, oldest first. */
  updatedBy?: string[]
  starred?: true
}

export interface TrayConversation {
  id: string; title: string; created: number; updated: number; count: number; source?: ConversationSource
  topic?: string; pinned?: true; archived?: true
}

/** Older conversations not in the frame: how many in each month ("YYYY-MM", the user's time zone). */
export interface TrayMonth { month: string; count: number }

/** The `tray` frame's body. */
export interface Tray {
  conversation: { id: string; title: string; created: number }
  artifacts: TrayArtifact[]
  conversations: TrayConversation[]
  older: TrayMonth[]
  /** Hours of quiet before a new conversation starts by itself (0: never). */
  gapHours: number
  /** The current conversation's topic, if it has one. */
  topic?: string
  /** The user's topic list. */
  topics: string[]
  /** Pinned earlier conversations, most recently pinned first (not in `conversations`). */
  pinned: TrayConversation[]
  /** How many are in the Archive (not in `conversations`); `tray.do archived` lists them. */
  archivedCount: number
}

interface IndexFile { v: 1; current: string; conversations: ConversationMeta[]; links: Record<string, ArtifactLink>; gapHours?: number; topics?: string[] }

/** A topic name the user typed: one line, 1 to 24 characters, or undefined. */
export function cleanTopic(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const one = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return one === '' ? undefined : one.slice(0, TOPIC_CHARS)
}

/** What the user sees an artefact as. An Archify page is a diagram even though it is html. */
export function kindOf(type: string, source?: string): TrayKind {
  if (source?.startsWith('.archify/')) return 'diagram'
  switch (type) {
    case 'markdown': return 'document'
    case 'svg': return 'picture'
    case 'mermaid': return 'diagram'
    case 'code': return 'code'
    // Dan's notes (notes.ts) are listed beside the artefacts and open in a note window.
    case 'note': return 'note'
    default: return 'app'
  }
}

/** A conversation's title from its first request: one line, at most 40 characters. */
export function titleFrom(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  if (one === '') return NEW_TITLE
  return one.length <= TITLE_CHARS ? one : `${one.slice(0, TITLE_CHARS - 1).trimEnd()}…`
}

/** A request's words for the tray's "from" line: one line, at most 80 characters. */
export function shorten(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= REQUEST_CHARS ? one : `${one.slice(0, REQUEST_CHARS - 1).trimEnd()}…`
}

/** A title the user typed: one line, 1 to 40 characters, or undefined. */
export function cleanTitle(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const one = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return one === '' ? undefined : one.slice(0, TITLE_CHARS)
}

export function newConversationId(at = Date.now()): string {
  const d = new Date(at).toISOString().slice(0, 10).replace(/-/g, '')
  return `c-${d}-${randomBytes(4).toString('hex')}`
}

const ID_RE = /^c-\d{8}-[a-z0-9]{1,16}$/

export class ConversationStore {
  private readonly dir: string
  private readonly warn: (m: string) => void
  private index: IndexFile
  /** The current conversation's lines. */
  private lines: ChatLine[] = []
  /** Which conversation a request began in, so Dan's reply joins it even after a switch. */
  private readonly requestConv = new Map<string, string>()
  /** When the current conversation became current (a reopened one is not "quiet" at once). */
  private activeSince = Date.now()

  /**
   * @param seed  used once, when there is no index yet: the chat lines kept so far and the
   *              artefacts made so far, grouped into conversations (see migrate).
   */
  constructor(dir: string, seed: () => { lines: ChatLine[]; artifacts: ArtifactSummary[] }, warn: (m: string) => void = () => {}) {
    this.dir = dir
    this.warn = warn
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const loaded = this.load()
    if (loaded) {
      this.index = loaded
    } else {
      const { lines, artifacts } = seed()
      const m = migrate(lines, artifacts)
      this.index = { v: 1, current: m.current, conversations: m.conversations, links: m.links }
      for (const [id, ls] of m.lines) this.writeLines(id, ls)
      this.save()
      if (m.conversations.length > 1 || artifacts.length > 0) warn(`conversations: grouped ${lines.length} chat lines and ${artifacts.length} artefacts into ${m.conversations.length} conversations`)
    }
    if (!this.meta(this.index.current)) {
      const c = this.fresh()
      this.index.conversations.push(c)
      this.index.current = c.id
      this.save()
    }
    this.lines = this.readLines(this.index.current)
  }

  get currentId(): string { return this.index.current }
  current(): ConversationMeta { return this.meta(this.index.current)! }
  meta(id: string): ConversationMeta | undefined { return this.index.conversations.find(c => c.id === id) }
  link(artifactId: string): ArtifactLink | undefined { return this.index.links[artifactId] }
  /** Lines of the current conversation, oldest first. */
  currentLines(): readonly ChatLine[] { return this.lines }

  /** The conversation a new artefact belongs to (the request's, when it is still running). */
  addArtifact(artifactId: string, parentId?: string, requestId?: string, conversationId?: string): void {
    if (this.index.links[artifactId]) return
    const c = (conversationId && this.meta(conversationId) ? conversationId : undefined) || (requestId && this.requestConv.get(requestId)) || this.index.current
    const parent = parentId !== undefined && this.index.links[parentId]?.c === c ? parentId : undefined
    // The caller says which request: the running one for Dan's own, the starting one for a helper's.
    const r = requestId || undefined
    this.index.links[artifactId] = { c, ...(parent ? { p: parent } : {}), ...(r ? { r } : {}) }
    this.touch(c)
    this.save()
  }

  /** A request made a new version of an artefact: its reply gets a chip for it too. */
  updatedBy(artifactId: string, requestId: string | undefined): boolean {
    const l = this.index.links[artifactId]
    if (!l || !requestId || l.r === requestId || l.u?.includes(requestId)) return false
    l.u = [...(l.u ?? []), requestId].slice(-MAX_UPDATED_BY)
    this.save()
    return true
  }

  /** A chat line as the chat log kept it: into the conversation its request began in (returned). */
  addLine(line: ChatLine): string {
    const requestId = line.id.replace(/:(me|dan)$/, '')
    let c = this.requestConv.get(requestId)
    if (c === undefined || !this.meta(c)) {
      c = this.index.current
      this.requestConv.set(requestId, c)
      if (this.requestConv.size > 200) this.requestConv.delete(this.requestConv.keys().next().value!)
    }
    const m = this.meta(c)!
    m.updated = Math.max(m.updated, line.at)
    if (line.who === 'me' && !m.named && m.title === NEW_TITLE) m.title = titleFrom(line.text.trim() === '' && line.files !== undefined && line.files.length > 0 ? line.files.map(f => f.name).join(', ') : line.text)
    // The user spoke in it: an ordinary conversation from now on, not one of Dan's announcements.
    if (line.who === 'me' && m.source !== undefined) delete m.source
    try {
      appendFileSync(this.file(c), JSON.stringify(line) + '\n', { mode: 0o600 })
    } catch (error) {
      this.warn(`conversation line not written: ${String(error)}`)
    }
    if (c === this.index.current) {
      this.lines.push(line)
      if (this.lines.length > KEEP_CONVERSATION_LINES * 1.5) this.compact()
    }
    this.save()
    return c
  }

  /** Every tray item (artefact or note id) and where it belongs. */
  links(): Array<[string, ArtifactLink]> { return Object.entries(this.index.links) }

  /** Remember which conversation a request belongs to before any line of it is written. */
  beginRequest(requestId: string): void {
    if (!this.requestConv.has(requestId)) this.requestConv.set(requestId, this.index.current)
  }

  /**
   * One device's lines of the current conversation after `afterSeq`, like ChatLog.since. A
   * device that was showing another conversation gets the whole of this one (reset).
   */
  since(device: string | undefined, afterSeq: number | undefined, latestSeq: number, limit = DEFAULT_LIMIT, conversationId?: string): { lines: ChatLine[]; reset: boolean } {
    const n = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))
    // Another conversation on the device, or a number this server never reached (the files were removed).
    const reset = (conversationId !== undefined && conversationId !== this.index.current) || (afterSeq !== undefined && afterSeq > latestSeq)
    const from = afterSeq === undefined || reset ? 0 : afterSeq
    let lines = this.lines.filter(l => l.seq > from && (device === undefined || l.device === device)).slice(-n)
    let bytes = lines.reduce((sum, l) => sum + JSON.stringify(l).length + 1, 0)
    while (bytes > MAX_HISTORY_BYTES && lines.length > 1) {
      bytes -= JSON.stringify(lines[0]).length + 1
      lines = lines.slice(1)
    }
    return { lines, reset }
  }

  /**
   * Start a new conversation and make it current. An empty current one (nothing said, nothing
   * made) is reused rather than leaving a blank behind.
   */
  start(source?: ConversationSource): ConversationMeta {
    const cur = this.current()
    this.activeSince = Date.now()
    if (this.lines.length === 0 && !this.hasArtifacts(cur.id) && !cur.named) {
      cur.created = cur.updated = Date.now()
      if (source !== undefined) this.sourced(cur, source)
      else {
        delete cur.source
        if (cur.topicBy === 'source') { delete cur.topic; delete cur.topicBy }
      }
      this.save()
      return cur
    }
    const c = this.fresh()
    if (source !== undefined) this.sourced(c, source)
    this.index.conversations.push(c)
    this.index.current = c.id
    this.lines = []
    this.save()
    return c
  }

  /**
   * Dan is about to speak up on his own into the current conversation: if nothing is in it yet,
   * it is marked as his announcement's (until the user says something in it).
   */
  markSource(source: ConversationSource): void {
    const cur = this.current()
    if (this.lines.length > 0 || this.hasArtifacts(cur.id) || cur.named || cur.source === source) return
    this.sourced(cur, source)
    this.save()
  }

  /** Mark a conversation as an announcement's, with that source's topic unless the user chose one. */
  private sourced(m: ConversationMeta, source: ConversationSource): void {
    m.source = source
    const t = SOURCE_TOPIC[source]
    if (m.topicBy !== 'user' && this.topics.includes(t)) { m.topic = t; m.topicBy = 'source' }
  }

  // ── topics, pins, the Archive (Phase 2) ───────────────────────────────

  /** The user's topic list. */
  get topics(): string[] {
    const t = this.index.topics
    return Array.isArray(t) ? [...t] : [...DEFAULT_TOPICS]
  }

  /** The user edited the topic list: 1 to 12 names, duplicates dropped. False when nothing is left. */
  setTopics(raw: unknown): boolean {
    if (!Array.isArray(raw)) return false
    const out: string[] = []
    for (const r of raw) {
      const t = cleanTopic(r)
      if (t !== undefined && !out.some(o => o.toLowerCase() === t.toLowerCase())) out.push(t)
    }
    if (out.length === 0) return false
    const before = this.topics
    const next = out.slice(0, MAX_TOPICS)
    // The app saves one change at a time: a list of the same length is a rename (in place), so
    // conversations follow the new name; a topic that left the list leaves its conversations.
    const renamed = new Map<string, string>()
    if (next.length === before.length) before.forEach((b, i) => { if (b !== next[i]) renamed.set(b.toLowerCase(), next[i]) })
    for (const c of this.index.conversations) {
      if (c.topic === undefined) continue
      const to = renamed.get(c.topic.toLowerCase()) ?? next.find(t => t.toLowerCase() === c.topic!.toLowerCase())
      if (to === undefined) delete c.topic
      else c.topic = to
    }
    this.index.topics = next
    this.save()
    return true
  }

  /** The user set a conversation's topic ('' clears it). Never overwritten by Dan afterwards. */
  setTopic(id: string, raw: unknown): ConversationMeta | undefined {
    const m = this.meta(id)
    if (!m || typeof raw !== 'string') return undefined
    const t = raw === '' ? '' : this.topics.find(x => x.toLowerCase() === cleanTopic(raw)?.toLowerCase())
    if (t === undefined) return undefined
    if (t === '') delete m.topic
    else m.topic = t
    m.topicBy = 'user'
    this.save()
    return m
  }

  setPinned(id: string, on: boolean): ConversationMeta | undefined {
    const m = this.meta(id)
    if (!m) return undefined
    if (on) { m.pinned ??= Date.now(); delete m.archived }
    else delete m.pinned
    this.save()
    return m
  }

  /** The user archived a conversation, or took it out (which restarts its 90 days). */
  setArchived(id: string, on: boolean, now = Date.now()): ConversationMeta | undefined {
    const m = this.meta(id)
    if (!m) return undefined
    if (on) { m.archived ??= now; delete m.pinned }
    else { delete m.archived; m.opened = now }
    this.save()
    return m
  }

  /** In the Archive: archived by the user, or untouched for 90 days (never a pinned one). */
  isArchived(m: ConversationMeta, now = Date.now()): boolean {
    if (m.pinned !== undefined) return false
    if (m.archived !== undefined) return true
    return now - Math.max(m.updated, m.opened ?? 0) >= ARCHIVE_AFTER_MS
  }

  /** The user starred or unstarred an artefact. */
  setStarred(artifactId: string, on: boolean): ArtifactLink | undefined {
    const l = this.index.links[artifactId]
    if (!l) return undefined
    if (on) l.s ??= Date.now()
    else delete l.s
    this.save()
    return l
  }

  /**
   * The next conversation Dan should suggest a title and topic for: one the user started (not an
   * announcement's), with something said in it, not current unless quiet, not already suggested,
   * and where the user has not both renamed it and chosen its topic. Newest first.
   */
  nextToSuggest(now = Date.now()): ConversationMeta | undefined {
    const cur = this.index.current
    const quietNow = this.quiet(now)
    return [...this.index.conversations]
      .filter(c => c.suggested === undefined && (c.tries ?? 0) < MAX_SUGGEST_TRIES && c.source === undefined
        && !(c.named && c.topicBy === 'user') && (c.id !== cur || quietNow) && c.title !== NEW_TITLE && !c.title.startsWith('Earlier work · '))
      .sort((a, b) => b.updated - a.updated)[0]
  }

  /**
   * Dan's suggestion arrived: the title replaces the first-request title unless the user renamed
   * it; the topic is set unless the user chose one. A topic not on the list is left out.
   */
  applySuggestion(id: string, s: { title?: string; topic?: string } | undefined, now = Date.now()): ConversationMeta | undefined {
    const m = this.meta(id)
    if (!m) return undefined
    if (s === undefined) {
      m.tries = (m.tries ?? 0) + 1
      this.save()
      return m
    }
    m.suggested = now
    const title = cleanTitle(s.title)
    if (title !== undefined && !m.named) m.title = title
    const topic = s.topic === undefined ? undefined : this.topics.find(t => t.toLowerCase() === s.topic!.trim().toLowerCase())
    if (topic !== undefined && m.topicBy !== 'user') { m.topic = topic; m.topicBy = 'dan' }
    this.save()
    return m
  }

  /** Hours of quiet before a new conversation starts by itself (0: never). */
  get gapHours(): number {
    const g = this.index.gapHours
    return typeof g === 'number' && (GAP_CHOICES as readonly number[]).includes(g) ? g : DEFAULT_GAP_HOURS
  }

  /** The user picked another quiet gap in the tray. False when it is not one of the choices. */
  setGapHours(hours: unknown): boolean {
    if (typeof hours !== 'number' || !(GAP_CHOICES as readonly number[]).includes(hours)) return false
    this.index.gapHours = hours
    this.save()
    return true
  }

  /**
   * True when the current conversation has something in it and nothing has happened in it for
   * the quiet gap: the next thing said should start a new one.
   */
  quiet(now = Date.now()): boolean {
    const gap = this.gapHours
    if (gap <= 0) return false
    const cur = this.current()
    if (this.lines.length === 0 && !this.hasArtifacts(cur.id)) return false
    return now - Math.max(cur.updated, this.activeSince) >= gap * 3_600_000
  }

  /** Make an earlier conversation current again (its lines and tray come back). */
  open(id: string): ConversationMeta | undefined {
    const m = this.meta(id)
    if (!m) return undefined
    if (id === this.index.current) return m
    const cur = this.current()
    // A blank conversation left behind is dropped, so "New conversation" then back leaves no trace.
    if (this.lines.length === 0 && !this.hasArtifacts(cur.id) && !cur.named) {
      this.index.conversations = this.index.conversations.filter(c => c.id !== cur.id)
    }
    this.index.current = id
    this.lines = this.readLines(id)
    this.activeSince = Date.now()
    // Reopened: out of the Archive, and its 90 days start again.
    delete m.archived
    m.opened = Date.now()
    this.save()
    return m
  }

  rename(id: string, title: unknown): ConversationMeta | undefined {
    const m = this.meta(id)
    const t = cleanTitle(title)
    if (!m || t === undefined) return undefined
    m.title = t
    m.named = true
    this.save()
    return m
  }

  /** The user deleted an artefact from the tray: marked only, so it can be found and restored. */
  setDeleted(artifactId: string, deleted: boolean): ArtifactLink | undefined {
    const l = this.index.links[artifactId]
    if (!l) return undefined
    if (deleted) l.d ??= Date.now()
    else delete l.d
    this.save()
    return l
  }

  /** Artefact ids of one conversation (default: the current one). */
  artifactsOf(id = this.index.current, includeDeleted = false): string[] {
    return Object.entries(this.index.links).filter(([, l]) => l.c === id && (includeDeleted || l.d === undefined)).map(([a]) => a)
  }

  /** Every conversation's lines from `since` on (ms), oldest first: for counting (work-rates.ts). */
  linesSince(since: number): ChatLine[] {
    const out: ChatLine[] = []
    for (const c of this.index.conversations) if (c.updated >= since) out.push(...this.linesOf(c.id).filter(l => l.at >= since))
    return out.sort((a, b) => a.at - b.at)
  }

  /** The lines of any conversation (the current one from memory). */
  linesOf(id: string): ChatLine[] {
    return id === this.index.current ? [...this.lines] : this.readLines(id)
  }

  /**
   * The tray for the current conversation. `summary` looks an artefact up (undefined when its
   * file is gone, e.g. a stopped helper's half-made one).
   */
  tray(summary: (artifactId: string) => ArtifactSummary | undefined): Tray {
    const counts = this.counts(summary)
    const cur = this.current()
    // What each request of this conversation asked, for the tray's "from" line.
    const asked = new Map<string, string>()
    for (const line of this.lines) if (line.who === 'me') asked.set(line.id.slice(0, -3), shorten(line.text))
    const artifacts: TrayArtifact[] = []
    for (const [a, l] of Object.entries(this.index.links)) {
      if (l.c !== cur.id) continue
      const s = summary(a)
      if (!s) continue
      artifacts.push({
        artifactId: a, title: s.title, type: s.type, kind: kindOf(s.type, s.source),
        version: s.versions[s.versions.length - 1] ?? 1, versions: s.versions.length,
        created: s.created, updated: s.updated,
        ...(l.p !== undefined ? { parentId: l.p } : {}), ...(l.d !== undefined ? { deletedAt: l.d } : {}),
        ...(l.r !== undefined ? { requestId: l.r } : {}),
        ...(l.r !== undefined && asked.has(l.r) ? { request: asked.get(l.r) } : {}),
        ...(l.u?.length ? { updatedBy: [...l.u] } : {}),
        ...(l.s !== undefined ? { starred: true as const } : {}),
      })
    }
    artifacts.sort((x, y) => x.created - y.created)
    // A child whose parent is gone or deleted stands on its own.
    const shown = new Set(artifacts.filter(x => x.deletedAt === undefined).map(x => x.artifactId))
    for (const x of artifacts) if (x.parentId !== undefined && !shown.has(x.parentId)) delete x.parentId
    const now = Date.now()
    const every = this.earlier(counts, now)
    const pinned = every.filter(c => c.pinned).sort((x, y) => (this.meta(y.id)!.pinned ?? 0) - (this.meta(x.id)!.pinned ?? 0))
    const all = every.filter(c => !c.pinned && !c.archived)
    const older = new Map<string, number>()
    for (const c of all.slice(RECENT_ROWS)) older.set(monthKey(c.updated), (older.get(monthKey(c.updated)) ?? 0) + 1)
    return {
      conversation: { id: cur.id, title: cur.title, created: cur.created },
      artifacts,
      conversations: all.slice(0, RECENT_ROWS),
      older: [...older].map(([month, count]) => ({ month, count })),
      gapHours: this.gapHours,
      ...(cur.topic !== undefined ? { topic: cur.topic } : {}),
      topics: this.topics,
      pinned,
      archivedCount: every.filter(c => c.archived).length,
    }
  }

  /** The Archive's conversations, newest first (the app asks when the user opens it). */
  archivedList(summary: (artifactId: string) => ArtifactSummary | undefined): TrayConversation[] {
    return this.earlier(this.counts(summary)).filter(c => c.archived).slice(0, MAX_ARCHIVE_ROWS)
  }

  /**
   * One month's earlier conversations ("YYYY-MM", the user's time zone), newest first: the app
   * asks when the user opens a month the tray frame only counted.
   */
  month(month: string, summary: (artifactId: string) => ArtifactSummary | undefined): TrayConversation[] {
    return this.earlier(this.counts(summary)).filter(c => !c.pinned && !c.archived && monthKey(c.updated) === month).slice(0, MAX_FOLD_ROWS)
  }

  /** Every conversation but the current one, as the tray lists it, newest first. */
  private earlier(counts: Map<string, number>, now = Date.now()): TrayConversation[] {
    const cur = this.index.current
    return this.index.conversations
      .filter(c => c.id !== cur && ((counts.get(c.id) ?? 0) > 0 || c.updated > c.created || c.named))
      .map(c => this.row(c, counts.get(c.id) ?? 0, now))
      .sort((x, y) => y.updated - x.updated)
  }

  /** One conversation as the tray lists it. */
  row(c: ConversationMeta, count: number, now = Date.now()): TrayConversation {
    return {
      id: c.id, title: c.title, created: c.created, updated: c.updated, count,
      ...(c.source === undefined ? {} : { source: c.source }),
      ...(c.topic === undefined ? {} : { topic: c.topic }),
      ...(c.pinned === undefined ? {} : { pinned: true as const }),
      ...(this.isArchived(c, now) ? { archived: true as const } : {}),
    }
  }

  /** Live (not deleted, file still there) artefacts per conversation. */
  private counts(summary: (artifactId: string) => ArtifactSummary | undefined): Map<string, number> {
    const counts = new Map<string, number>()
    for (const [a, l] of Object.entries(this.index.links)) {
      if (l.d !== undefined || !summary(a)) continue
      counts.set(l.c, (counts.get(l.c) ?? 0) + 1)
    }
    return counts
  }

  /** Every conversation's id, title and when it was last used (search, tray_search). */
  all(): readonly ConversationMeta[] { return this.index.conversations }

  private hasArtifacts(id: string): boolean {
    return Object.values(this.index.links).some(l => l.c === id)
  }

  private fresh(): ConversationMeta {
    const now = Date.now()
    return { id: newConversationId(now), title: NEW_TITLE, created: now, updated: now }
  }

  private touch(id: string): void {
    const m = this.meta(id)
    if (m) m.updated = Math.max(m.updated, Date.now())
  }

  private file(id: string): string {
    if (!ID_RE.test(id)) throw new Error(`bad conversation id ${id}`)
    return join(this.dir, `${id}.jsonl`)
  }

  private readLines(id: string): ChatLine[] {
    const out: ChatLine[] = []
    let raw = ''
    try { raw = readFileSync(this.file(id), 'utf8') } catch { return out }
    for (const row of raw.split('\n')) {
      if (!row.trim()) continue
      try {
        const l = JSON.parse(row) as ChatLine
        if (typeof l.seq === 'number' && typeof l.id === 'string' && typeof l.text === 'string') out.push(l)
      } catch { /* a torn last line after a crash */ }
    }
    return out.slice(-KEEP_CONVERSATION_LINES)
  }

  private writeLines(id: string, lines: readonly ChatLine[]): void {
    try {
      writeFileSync(this.file(id), lines.map(l => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 })
    } catch (error) {
      this.warn(`conversation not written: ${String(error)}`)
    }
  }

  private compact(): void {
    this.lines = this.lines.slice(-KEEP_CONVERSATION_LINES)
    this.writeLines(this.index.current, this.lines)
  }

  private load(): IndexFile | undefined {
    let raw: string
    try { raw = readFileSync(join(this.dir, 'index.json'), 'utf8') } catch { return undefined }
    try {
      const f = JSON.parse(raw) as IndexFile
      if (f.v !== 1 || typeof f.current !== 'string' || !Array.isArray(f.conversations) || typeof f.links !== 'object' || f.links === null) throw new Error('bad shape')
      f.conversations = f.conversations.filter(c => c && typeof c.id === 'string' && ID_RE.test(c.id) && typeof c.title === 'string')
      return f
    } catch (error) {
      // Never start over on a broken index: that would lose the grouping. Keep it aside and say so.
      const aside = join(this.dir, `index.broken-${Date.now()}.json`)
      try { renameSync(join(this.dir, 'index.json'), aside) } catch { /* ignore */ }
      this.warn(`conversations index unreadable (${String(error)}); kept as ${aside}, starting a new one`)
      return undefined
    }
  }

  private save(): void {
    const target = join(this.dir, 'index.json')
    const tmp = `${target}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(this.index), { mode: 0o600 })
      renameSync(tmp, target)
    } catch (error) {
      this.warn(`conversations index not saved: ${String(error)}`)
    }
  }
}

const DAY_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: process.env.JARVIS_TIMEZONE ?? 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })
const DAY_KEY = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.JARVIS_TIMEZONE ?? 'Asia/Kolkata' })

/** "YYYY-MM" of a time, in the user's time zone (the tray's month folds). */
export function monthKey(at: number): string {
  return DAY_KEY.format(at).slice(0, 7)
}

/**
 * Group what existed before conversations: the chat lines are split where nothing was said
 * for 3 hours, each part titled from its first request; every artefact joins the part it was
 * made in (by the time of its first version). Artefacts older than the oldest chat line go
 * into one "Earlier work · <date>" conversation per day. Nothing is dropped.
 */
export function migrate(lines: readonly ChatLine[], artifacts: readonly ArtifactSummary[]): {
  current: string; conversations: ConversationMeta[]; links: Record<string, ArtifactLink>; lines: Map<string, ChatLine[]>
} {
  const sorted = [...lines].sort((a, b) => a.at - b.at || a.seq - b.seq)
  const parts: Array<{ meta: ConversationMeta; lines: ChatLine[] }> = []
  for (const l of sorted) {
    const last = parts[parts.length - 1]
    if (!last || l.at - last.meta.updated >= MIGRATION_GAP_MS) {
      parts.push({ meta: { id: newConversationId(l.at), title: NEW_TITLE, created: l.at, updated: l.at, migrated: true }, lines: [l] })
    } else {
      last.lines.push(l)
      last.meta.updated = l.at
    }
  }
  for (const p of parts) {
    const first = p.lines.find(l => l.who === 'me')
    p.meta.title = first ? titleFrom(first.text) : `Earlier chat · ${DAY_FMT.format(p.meta.created)}`
  }
  const links: Record<string, ArtifactLink> = {}
  const earlier = new Map<string, ConversationMeta>()
  for (const a of [...artifacts].sort((x, y) => x.created - y.created)) {
    // The part that was running when it was made: the last one that began before it.
    let home: ConversationMeta | undefined
    for (const p of parts) if (p.meta.created <= a.created + 60_000) home = p.meta
    if (!home) {
      const key = DAY_KEY.format(a.created)
      home = earlier.get(key)
      if (!home) {
        home = { id: newConversationId(a.created), title: `Earlier work · ${DAY_FMT.format(a.created)}`, created: a.created, updated: a.created, migrated: true }
        earlier.set(key, home)
      }
    }
    home.updated = Math.max(home.updated, a.created)
    links[a.artifactId] = { c: home.id }
  }
  const conversations = [...earlier.values(), ...parts.map(p => p.meta)]
  let current: string
  if (parts.length > 0) {
    current = parts[parts.length - 1]!.meta.id
  } else {
    const now = Date.now()
    const c: ConversationMeta = { id: newConversationId(now), title: NEW_TITLE, created: now, updated: now }
    conversations.push(c)
    current = c.id
  }
  return { current, conversations, links, lines: new Map(parts.map(p => [p.meta.id, p.lines])) }
}
