/**
 * The chat as the devices show it: what the user said and what Dan answered, in order,
 * so a phone or PC that was closed can show the conversation again (`history.get`, see
 * docs/relay-protocol.md). This is a display log, not Dan's memory: the DSH session and
 * MemPalace keep their own records.
 *
 * - Each line gets a sequence number; a device asks only for lines after the last one it
 *   has, so the frequent reconnects cost almost nothing.
 * - Ids are `<requestId>:me` and `<requestId>:dan`, the same ids the apps give the
 *   messages they show live, so a device merges without showing anything twice.
 * - Text is redacted (the same patterns as the activity log) before it is kept.
 * - It is written after the reply is out, never in the live path; a failed write only
 *   costs history, never a turn.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ActionChip } from './actions.ts'
import type { FileChip } from './uploads.ts'
import { redact } from './activity.ts'

export type ChatWho = 'me' | 'dan'
export type ChatStatus = 'completed' | 'cancelled' | 'failed'

export interface ChatLine {
  seq: number
  id: string
  who: ChatWho
  text: string
  /** Server time, ms. */
  at: number
  /** The device that asked (pc, phone...). */
  device: string
  /** Dan's lines only, when the reply did not complete. */
  status?: Exclude<ChatStatus, 'completed'>
  /** Dan spoke up unasked (a helper or Alfred finished). */
  origin?: 'helper'
  /** Dan's lines only: what he did in that reply besides artefacts (actions.ts). */
  actions?: ActionChip[]
  /** The user's lines only: the files they attached (uploads.ts), names and kinds. */
  files?: FileChip[]
}

/** Lines kept on the server. */
export const KEEP_LINES = 500
/** Lines in one `history` frame: the default and the most a device may ask for. */
export const DEFAULT_LIMIT = 200
export const MAX_LIMIT = 300
/** One line's text at most (Dan's streamed reply is already capped at 20,000). */
const MAX_LINE_TEXT = 20_000
/** The history frame must stay well under the gate's 2 MB limit for frames from the brain. */
export const MAX_HISTORY_BYTES = 1_200_000

export class ChatLog {
  private lines: ChatLine[] = []
  private seq = 0
  private written = 0
  private readonly file: string | undefined
  private readonly warn: (message: string) => void

  constructor(file: string | undefined, warn: (message: string) => void = () => {}) {
    this.file = file
    this.warn = warn
    if (file === undefined) return
    try {
      for (const row of readFileSync(file, 'utf8').split('\n')) {
        if (!row.trim()) continue
        try {
          const line = JSON.parse(row) as ChatLine
          if (typeof line.seq === 'number' && typeof line.id === 'string' && typeof line.text === 'string') {
            this.lines.push(line)
            this.seq = Math.max(this.seq, line.seq)
          }
        } catch { /* a torn last line after a crash */ }
      }
      this.written = this.lines.length
      this.lines = this.lines.slice(-KEEP_LINES)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(`chat log not read: ${String(error)}`)
    }
  }

  get latestSeq(): number { return this.seq }

  /** Every line kept here, oldest first (conversations.ts groups them once, when it starts). */
  all(): ChatLine[] { return [...this.lines] }

  /** Called with each line once it is kept (conversations.ts files it under its conversation). */
  onAdd: ((line: ChatLine) => void) | undefined

  add(line: Omit<ChatLine, 'seq' | 'at' | 'text'> & { text: string; at?: number }): ChatLine {
    const entry: ChatLine = {
      seq: ++this.seq,
      id: line.id,
      who: line.who,
      text: redact(line.text).slice(0, MAX_LINE_TEXT),
      at: line.at ?? Date.now(),
      device: line.device,
      ...(line.status === undefined ? {} : { status: line.status }),
      ...(line.origin === undefined ? {} : { origin: line.origin }),
      ...(line.actions === undefined || line.actions.length === 0 ? {} : { actions: line.actions }),
      ...(line.files === undefined || line.files.length === 0 ? {} : { files: line.files }),
    }
    this.lines.push(entry)
    if (this.lines.length > KEEP_LINES) this.lines.splice(0, this.lines.length - KEEP_LINES)
    this.persist(entry)
    try { this.onAdd?.(entry) } catch (error) { this.warn(`chat line not filed: ${String(error)}`) }
    return entry
  }

  /**
   * One device's lines (each device shows only its own chat) after `afterSeq` (the newest
   * `limit` when it is missing, or when the device holds a number this log never reached,
   * e.g. after the file was removed), oldest first, trimmed from the old end to fit the frame.
   */
  since(device: string | undefined, afterSeq: number | undefined, limit = DEFAULT_LIMIT): { lines: ChatLine[]; reset: boolean } {
    const n = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))
    const reset = afterSeq !== undefined && afterSeq > this.seq
    const from = afterSeq === undefined || reset ? 0 : afterSeq
    let lines = this.lines.filter(l => l.seq > from && (device === undefined || l.device === device)).slice(-n)
    let bytes = lines.reduce((sum, l) => sum + JSON.stringify(l).length + 1, 0)
    while (bytes > MAX_HISTORY_BYTES && lines.length > 1) {
      bytes -= JSON.stringify(lines[0]).length + 1
      lines = lines.slice(1)
    }
    return { lines, reset }
  }

  private persist(entry: ChatLine): void {
    if (this.file === undefined) return
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      // Rewrite now and then so the file never grows past twice what is kept.
      if (this.written >= KEEP_LINES * 2) {
        writeFileSync(this.file, this.lines.map(l => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 })
        this.written = this.lines.length
      } else {
        appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 })
        this.written++
      }
    } catch (error) {
      this.warn(`chat log not written: ${String(error)}`)
    }
  }
}
