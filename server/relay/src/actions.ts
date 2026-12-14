/**
 * Action chips: what Dan did in a reply besides making an artefact (those have their own
 * chips from the tray). Each successful tool call that the user would want to find again
 * (a page he read, a note he opened, a file he saved, a reminder he set) becomes one short
 * chip under that reply, e.g. "🌐 read bbc.co.uk" or "💾 saved report.pdf". The app picks the
 * icon from the kind; the label is plain text.
 *
 * Only Dan's own calls in a user's reply count (a helper's work shows in its own artefacts).
 * Arguments are read for a name or an address only; nothing else of a call is kept.
 * See docs/conversations.md ("Action chips").
 */

export const ACTION_KINDS = ['web', 'search', 'note', 'file', 'document', 'room', 'work', 'video', 'reminder', 'todo'] as const
export type ActionKind = typeof ACTION_KINDS[number]

export interface ActionChip { kind: ActionKind; label: string }

/** A label's length at most (the gate checks the same). */
export const MAX_ACTION_LABEL = 60
/** Chips under one reply at most (the gate checks the same). */
export const MAX_ACTIONS = 8

type Args = Record<string, unknown>

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

/** One plain line, control characters out, cut to fit after the verb. */
function plain(text: string, room: number): string {
  const one = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return one.length <= room ? one : `${one.slice(0, Math.max(1, room - 1)).trimEnd()}…`
}

function chip(kind: ActionKind, verb: string, what?: string): ActionChip {
  const label = what === undefined ? verb : `${verb} ${plain(what, MAX_ACTION_LABEL - verb.length - 1)}`
  return { kind, label: plain(label, MAX_ACTION_LABEL) }
}

/** The host of a web address without "www.", or undefined when it is not one. */
export function hostOf(url: unknown): string | undefined {
  const s = str(url)
  if (s === undefined) return undefined
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined
    return u.hostname.replace(/^www\./, '') || undefined
  } catch {
    return undefined
  }
}

/** A path's last part ("notes/report.pdf" -> "report.pdf"). */
export function baseName(path: unknown): string | undefined {
  const s = str(path)
  if (s === undefined) return undefined
  const parts = s.replace(/\\/g, '/').split('/').filter(p => p !== '')
  return parts.at(-1)
}

const quoted = (s: string | undefined): string | undefined => (s === undefined ? undefined : `“${plain(s, 36)}”`)

/** The chip for a successful tool call, or undefined when the call is not one the user would look for. */
export function actionOf(name: string, args: unknown): ActionChip | undefined {
  const a: Args = typeof args === 'object' && args !== null ? args as Args : {}
  switch (name) {
    // A note is kept (notes.ts) and listed in the tray: its chip comes from there and opens it.
    case 'open_window': return undefined
    case 'browse_open': { const h = hostOf(a.url); return h === undefined ? undefined : chip('web', 'opened', h) }
    case 'lookout_read': { const h = hostOf(a.url); return h === undefined ? undefined : chip('web', 'read', h) }
    case 'lookout_capture': { const h = hostOf(a.url); return h === undefined ? undefined : chip('web', 'captured', h) }
    case 'lookout_search':
    case 'web_search': { const q = quoted(str(a.query)); return q === undefined ? undefined : chip('search', 'searched', q) }
    case 'lookout_news': return chip('search', 'headlines', str(a.topic) ?? str(a.region))
    case 'fs_write': { const n = baseName(a.path); return n === undefined ? undefined : chip('file', 'saved', n) }
    case 'fs_append': { const n = baseName(a.path); return n === undefined ? undefined : chip('file', 'added to', n) }
    case 'fs_copy': { const n = baseName(a.dst); return n === undefined ? undefined : chip('file', 'copied to', n) }
    case 'fs_move': { const n = baseName(a.dst); return n === undefined ? undefined : chip('file', 'moved to', n) }
    case 'fs_mkdir': { const n = baseName(a.path); return n === undefined ? undefined : chip('file', 'made folder', n) }
    case 'fs_delete': { const n = baseName(a.path); return n === undefined ? undefined : chip('file', 'binned', n) }
    case 'evidence_save_pdf': return chip('file', 'saved', 'evidence PDF')
    case 'documents_save': { const t = str(a.title); return t === undefined ? undefined : chip('document', 'filed', t) }
    case 'morning_open': return chip('room', 'opened', 'Morning Room')
    case 'work_open': return chip('work', 'opened', 'Work board')
    case 'yt_play': {
      const what = str(a.channel) ?? (typeof a.result === 'number' ? `result ${a.result}` : str(a.videoId) === undefined ? undefined : 'a video')
      return chip('video', 'playing', what)
    }
    case 'reminder': {
      const verb = { add: 'reminder:', edit: 'reminder changed', cancel: 'reminder cancelled', done: 'reminder done' }[String(a.action)]
      if (verb === undefined) return undefined
      return chip('reminder', verb, a.action === 'add' || a.action === 'edit' ? str(a.text) : undefined)
    }
    case 'todo': {
      const verb = { add: 'to-do:', done: 'ticked off', undo: 'un-ticked', edit: 'to-do changed', remove: 'to-do removed', 'clear-done': 'cleared done to-dos' }[String(a.action)]
      if (verb === undefined) return undefined
      return chip('todo', verb, a.action === 'add' || a.action === 'edit' ? str(a.text) : undefined)
    }
    default: return undefined
  }
}

/** Adds a chip to a reply's list: no repeats, at most MAX_ACTIONS. True when the list changed. */
export function addAction(list: ActionChip[], c: ActionChip): boolean {
  if (list.length >= MAX_ACTIONS || list.some(x => x.kind === c.kind && x.label === c.label)) return false
  list.push(c)
  return true
}
