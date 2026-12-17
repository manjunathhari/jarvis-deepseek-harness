/**
 * Listing mode (Manj's turn-taking rules, 11 Dec 2026, rule 6): "When the user says they are
 * listing problems, take them all down without comment or question, and read the list back
 * only when they have finished."
 *
 * A prompt alone cannot do this: every turn the brain gets, it answers. So the relay keeps the
 * list itself. Once the user says they are listing ("I'm going to list some problems", "take
 * these down"), each thing they say is noted with no model call and nothing spoken (a tick in
 * the chat), until they say they are done ("that's all", "that's it", "read it back"). Then
 * Dan gets the whole list in one turn and reads it back. Per device; a list nobody adds to for
 * LIST_IDLE_MS is read back the next time the user speaks, as if they had said "that's all".
 *
 * Pure: index.ts feeds it what the user said and acts on what it returns.
 */

export const LIST_IDLE_MS = 15 * 60_000
export const MAX_ITEMS = 60
export const MAX_ITEM_CHARS = 600

const NOUNS = '(?:problems?|issues?|bugs?|things?|points?|items?|complaints?|changes?|fixes?|ideas?|tasks?|notes?)'
const STARTS: RegExp[] = [
  // "I'm going to list some problems", "let me list the bugs", "I want to list a few things"
  // ("list" as something the user will do, not "a list of ideas" or "list my reminders")
  new RegExp(`\\b(?:(?:i'?m|i\\s+am)\\s+(?:going\\s+to|gonna|about\\s+to)\\s+list|i'?ll\\s+list|i\\s+will\\s+list|let\\s+me\\s+list|i\\s+(?:want|need|would\\s+like)\\s+to\\s+list|listing)\\b(?:\\s+\\w+){0,3}?\\s+${NOUNS}\\b`, 'i'),
  // "I have a list of problems", "here's a list of issues" (not "write me a list of ideas")
  new RegExp(`\\b(?:i\\s+have|i'?ve\\s+got|here'?s|here\\s+is)\\s+a\\s+list\\s+of\\s+${NOUNS}\\b`, 'i'),
  // "take these down", "note this down", "write them down", "jot these down"
  /\b(?:take|note|write|jot|put)\s+(?:these|this|them|it|all\s+this|all\s+of\s+this)\s+down\b/i,
  // "here are some problems", "here are the issues"
  new RegExp(`\\bhere\\s+(?:are|is)\\s+(?:some|a\\s+few|the|my|a\\s+couple\\s+of)\\s+${NOUNS}\\b`, 'i'),
]
// Said at the end of what the user says: the list is finished.
const DONE = /(?:^|[\s,.;:!?-])(?:that'?s\s+(?:all|it|everything|the\s+lot|the\s+list)|that\s+is\s+(?:all|it|everything)|i'?m\s+(?:done|finished)|i\s+am\s+(?:done|finished)|(?:that'?s\s+)?(?:the\s+)?end\s+of\s+(?:the\s+)?list|read\s+(?:it|them|that|the\s+list|those|these)\s+back|nothing\s+(?:else|more)|done|finished)\s*[.!]*\s*$/i

export interface ListState { items: string[]; at: number }

export type ListStep =
  | { kind: 'none' }                                   // not a list: answer as usual
  | { kind: 'started'; first?: string }               // the list began (maybe with its first item)
  | { kind: 'noted'; count: number }                  // one more item, nothing to say
  | { kind: 'finished'; items: string[]; rest?: string } // read these back (then answer rest, if any)

const tidy = (t: string) => t.replace(/\s+/g, ' ').trim()
const hasWords = (t: string) => /[\p{L}\p{N}]/u.test(t) && tidy(t).split(' ').length >= 1

/** True when the user is starting a list ("I'm going to list some problems"). */
export function startsList(text: string): boolean {
  return STARTS.some(re => re.test(text))
}

/** What follows the opening words, if it holds an item of its own ("..., first the fan is noisy"). */
function afterOpening(text: string): string | undefined {
  for (const re of STARTS) {
    const m = re.exec(text)
    if (m === null) continue
    let rest = text.slice(m.index + m[0].length)
    rest = rest.replace(/^\s*(?:to\s+(?:you|report|tell\s+you)|for\s+you|now)?\s*[,.:;!?-]*\s*/i, '')
    rest = rest.replace(/^(?:ok(?:ay)?|right|so|first(?:ly)?|one|number\s+one|the\s+first\s+(?:one|is))\b[\s,.:;-]*/i, '')
    return tidy(rest).split(' ').length >= 3 ? tidy(rest) : undefined
  }
  return undefined
}

/** The item without the "that's all" at its end; undefined when nothing else was said. */
function beforeDone(text: string): string | undefined {
  const m = DONE.exec(text)
  if (m === null) return tidy(text) || undefined
  const item = tidy(text.slice(0, m.index)).replace(/[\s,.;:-]*(?:and|so|ok(?:ay)?)?$/i, '').trim()
  return item && hasWords(item) ? item : undefined
}

export class Listing {
  private lists = new Map<string, ListState>()
  private now: () => number

  constructor(now: () => number = Date.now) { this.now = now }

  active(device: string): boolean {
    const l = this.lists.get(device)
    return l !== undefined
  }

  count(device: string): number { return this.lists.get(device)?.items.length ?? 0 }

  /** Drop a list unread ("stop", "cancel"). */
  drop(device: string): void { this.lists.delete(device) }

  /** Feed one thing the user said (voice or typed) on `device`. */
  step(device: string, said: string): ListStep {
    const text = tidy(said)
    const list = this.lists.get(device)
    if (list === undefined) {
      if (!startsList(text)) return { kind: 'none' }
      const first = afterOpening(text)
      if (first !== undefined && DONE.test(first)) {
        // Opened and closed in one breath: a list of one.
        const item = beforeDone(first)
        return { kind: 'finished', items: item ? [item] : [] }
      }
      this.lists.set(device, { items: first ? [first.slice(0, MAX_ITEM_CHARS)] : [], at: this.now() })
      return first ? { kind: 'started', first } : { kind: 'started' }
    }
    if (this.now() - list.at > LIST_IDLE_MS) {
      // Left for a long time: read back what there was, then answer what was just said.
      this.lists.delete(device)
      return { kind: 'finished', items: list.items, rest: text }
    }
    list.at = this.now()
    if (DONE.test(text)) {
      const item = beforeDone(text)
      if (item) list.items.push(item.slice(0, MAX_ITEM_CHARS))
      this.lists.delete(device)
      return { kind: 'finished', items: list.items }
    }
    if (hasWords(text) && list.items.length < MAX_ITEMS) list.items.push(text.slice(0, MAX_ITEM_CHARS))
    return { kind: 'noted', count: list.items.length }
  }
}

/** The turn Dan gets when the list is finished: read it back, nothing more. */
export function readBackRequest(items: string[]): string {
  if (items.length === 0) {
    return '[The user said they would list some problems, then said they were done without listing any. Say in one short line that the list is empty and ask what they wanted to note.]'
  }
  const numbered = items.map((t, i) => `${i + 1}. ${t}`).join('\n')
  return '[The user has finished listing problems; you took them down without comment. Now read the list back to them in order, numbered, in plain spoken sentences, close to their own words. Do not comment on, solve or ask about any item yet. Then ask in one short line whether anything is missing.]\n'
    + `The list (${items.length} item${items.length === 1 ? '' : 's'}):\n${numbered}`
}

/** What appears in the chat for each item noted: a tick with no letters or digits, so the
 * apps have nothing to say aloud. */
export const NOTED_MARK = '✓'

/** "stop" while listing ends the list and reads it back (nothing said is lost). */
export function finishNow(listing: Listing, device: string): ListStep {
  return listing.step(device, "that's all")
}

/** Spoken once when the list starts. */
export const LIST_OPEN_LINE = "Go ahead, I'm listening."

/**
 * Rules for spoken turns (Manj's turn-taking rules 3 and 5): a prompt section of its own, so
 * it does not start a fresh conversation the way a persona change does.
 */
export const VOICE_TURN_RULES = `Spoken requests reach you as text from speech recognition, which can mishear or catch a fragment. If what you were given is a fragment (no verb, cut off mid-word or mid-thought) or cannot be made sense of, do not guess what it meant and do not act on it: say so in one short line and ask the user to say it again. Never treat a few stray words as a request to open, change or delete anything. Words that look like background speech (a television or radio line plainly not addressed to you) get the same one-line answer: ask whether they meant to speak to you. A one-word spoken turn that does not plainly fit the task in hand (say "love" while you are booking a metro) is most likely misheard: do not act on it or answer it as if it were meant; repeat back what you heard and ask, in one line, e.g. "I heard 'love'. Did you mean that, or something else?" (Jeeves R-10).`
