/**
 * Dan's own history, searchable: "when did we discuss the EV charging notes?" should be a
 * search, not a guess (docs/history.md).
 *
 * Written by Dan (DSH admin chat, history-search patch, 9 Dec 2026) and brought into the
 * repo with review fixes: the chat log is rewritten every 1,000 lines (it keeps 500), so a
 * byte cursor stopped reading after the first rewrite; lines are now taken by their id, once
 * each, whatever the file did. The turn log is not indexed (its turns are already in the chat,
 * so every hit came twice), and the index keeps lines for a set number of days
 * (JARVIS_HISTORY_DAYS) instead of for ever.
 *
 * One SQLite file with FTS5 (`node:sqlite`, no dependency), filled from the chat log the relay
 * already writes (redacted there): nothing new is recorded, the text is the text in
 * `jarvis-chat/chat.jsonl`, and the index lives beside it on the server.
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

const DAY_MS = 86_400_000

export interface HistoryHit {
  at: number
  who: string
  device: string
  text: string
}

/** The words of a query, lower case, punctuation dropped (never passed to FTS raw). */
export function queryWords(query: string): string[] {
  return String(query ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length > 1)
    .slice(0, 12)
}

/** An FTS5 query: every word must appear, each quoted, the last one may be a prefix. */
export function toMatch(query: string): string | undefined {
  const words = queryWords(query)
  if (words.length === 0) return undefined
  return words.map((w, i) => (i === words.length - 1 ? `"${w}"*` : `"${w}"`)).join(' AND ')
}

/** The one-line context around the first matched word, for the reply. */
export function excerpt(text: string, query: string, width = 120): string {
  const words = queryWords(query)
  const flat = text.replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  let at = -1
  for (const w of words) {
    const found = lower.indexOf(w)
    if (found >= 0 && (at < 0 || found < at)) at = found
  }
  if (at < 0) return flat.length > width ? `${flat.slice(0, width)}…` : flat
  const start = Math.max(0, at - Math.floor(width / 3))
  const piece = flat.slice(start, start + width).trim()
  return `${start > 0 ? '…' : ''}${piece}${start + width < flat.length ? '…' : ''}`
}

/** One line of chat.jsonl as an index row; anything else is skipped. */
export function rowOf(line: string): { id: string; at: number; who: string; device: string; text: string } | undefined {
  let e: Record<string, unknown>
  try { e = JSON.parse(line) as Record<string, unknown> } catch { return undefined }
  if (typeof e.id !== 'string' || e.id === '' || typeof e.at !== 'number' || typeof e.text !== 'string') return undefined
  if (e.text.trim() === '') return undefined
  return { id: e.id, at: e.at, who: e.who === 'me' ? 'the user' : 'Dan', device: typeof e.device === 'string' ? e.device : '', text: e.text }
}

/** The index: one file, filled from the chat log, trimmed by age. */
export class HistoryIndex {
  readonly path: string
  readonly keepDays: number
  private readonly db: DatabaseSync
  private readonly chatFile: string
  private readonly now: () => number

  constructor(dir: string, opts: { chatFile: string; keepDays?: number; now?: () => number }) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.path = join(dir, 'history.db')
    this.chatFile = opts.chatFile
    this.keepDays = Math.max(1, Math.min(3_650, Math.round(opts.keepDays ?? 90)))
    this.now = opts.now ?? Date.now
    this.db = new DatabaseSync(this.path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;
      CREATE VIRTUAL TABLE IF NOT EXISTS messages USING fts5(
        text, line_id UNINDEXED, who UNINDEXED, device UNINDEXED, at UNINDEXED, tokenize = 'unicode61'
      );
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `)
  }

  close(): void { this.db.close() }

  /** Index every chat line not seen before, then drop what is older than keepDays. */
  ingest(): number {
    let raw: string
    try { raw = readFileSync(this.chatFile, 'utf8') } catch { raw = '' }
    const seen = this.db.prepare('INSERT OR IGNORE INTO seen (id, at) VALUES (?, ?)')
    const insert = this.db.prepare('INSERT INTO messages (text, line_id, who, device, at) VALUES (?, ?, ?, ?, ?)')
    const cutoff = this.now() - this.keepDays * DAY_MS
    let added = 0
    this.db.exec('BEGIN')
    try {
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue
        const row = rowOf(line)
        if (row === undefined || row.at < cutoff) continue
        if (Number(seen.run(row.id, row.at).changes) === 0) continue
        insert.run(row.text.slice(0, 4_000), row.id, row.who, row.device, row.at)
        added += 1
      }
      this.db.prepare('DELETE FROM messages WHERE at < ?').run(cutoff)
      this.db.prepare('DELETE FROM seen WHERE at < ?').run(cutoff)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return added
  }

  /** Best match first, then newest. */
  search(query: string, opts: { days?: number; who?: string; limit?: number } = {}): HistoryHit[] {
    const match = toMatch(query)
    if (match === undefined) return []
    const limit = Math.max(1, Math.min(50, Math.round(opts.limit ?? 8)))
    const since = this.now() - Math.max(1, Math.min(this.keepDays, Math.round(opts.days ?? this.keepDays))) * DAY_MS
    const who = (opts.who ?? '').trim().toLowerCase()
    const whoIs = who === '' ? undefined : /dan/.test(who) ? 'Dan' : /user|me|manj/.test(who) ? 'the user' : undefined
    const rows = this.db.prepare(`
      SELECT text, who, device, at
      FROM messages
      WHERE messages MATCH ? AND at >= ? ${whoIs === undefined ? '' : 'AND who = ?'}
      ORDER BY bm25(messages) ASC, at DESC
      LIMIT ?
    `).all(...(whoIs === undefined ? [match, since, limit] : [match, since, whoIs, limit])) as Array<{ text: string; who: string; device: string; at: number }>
    return rows.map(r => ({ at: Number(r.at), who: r.who, device: r.device, text: r.text }))
  }

  /** How many lines are indexed. */
  size(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n)
  }
}

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`

export interface HistoryHost {
  dir: string
  chatFile: string
  keepDays?: number
  isDan(agent: unknown): boolean
}

const output = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  },
  render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
} as const

/** The tools: history_search and history_status. Returns the index (undefined when it could not open). */
export function registerHistoryTools(ctx: Context, host: HistoryHost): HistoryIndex | undefined {
  let index: HistoryIndex
  try {
    index = new HistoryIndex(host.dir, { chatFile: host.chatFile, ...(host.keepDays === undefined ? {} : { keepDays: host.keepDays }) })
  } catch (error) {
    ctx.logger.warn(`jarvis-relay: history search off (${error instanceof Error ? error.message : String(error)})`)
    return undefined
  }
  const refresh = () => {
    try { index.ingest() } catch (error) { ctx.logger.warn(`jarvis-relay: history index: ${error instanceof Error ? error.message : String(error)}`) }
  }
  setTimeout(refresh, 10_000).unref()
  setInterval(refresh, 5 * 60_000).unref()

  ctx.tools.register(defineTool({
    name: 'history_search',
    description: 'Search what was said before in the chat with the user (both sides, every device), for "when did we discuss X", "what did I tell you about Y", '
      + '"find where you said Z". Every word must appear (the last may be a prefix). Not long-term memory (use recall) and not files.',
    parameters: {
      query: { type: 'string', required: true, description: 'Words to look for, e.g. "EV charging notes".' },
      days: { type: 'integer', description: 'How far back, in days (default: all that is kept).' },
      who: { type: 'string', description: 'Only what the user said ("user") or only Dan ("Dan").' },
      limit: { type: 'integer', description: 'How many matches (default 8, at most 50).' },
    },
    output,
    async execute(args: { query: string; days?: number; who?: string; limit?: number }, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      refresh()
      const hits = index.search(args.query, {
        ...(args.days === undefined ? {} : { days: args.days }),
        ...(args.who === undefined ? {} : { who: args.who }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      })
      if (hits.length === 0) return { ok: true, message: `Nothing in the last ${index.keepDays} days of chat matches "${String(args.query).slice(0, 80)}" (${index.size()} lines kept).` }
      const lines = hits.map(h => `- ${when(h.at)} · ${h.who}${h.device === '' ? '' : ` on the ${h.device}`} · ${excerpt(h.text, args.query)}`)
      return { ok: true, message: `${hits.length} match${hits.length === 1 ? '' : 'es'} (searched ${index.size()} lines, the last ${index.keepDays} days):\n${lines.join('\n')}` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'history_status',
    description: 'How much of the chat is indexed for history_search, and for how long it is kept.',
    parameters: {},
    output,
    async execute(_args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      refresh()
      return { ok: true, message: `${index.size()} chat lines indexed, kept ${index.keepDays} days, refreshed every five minutes.` }
    },
  }))
  return index
}
