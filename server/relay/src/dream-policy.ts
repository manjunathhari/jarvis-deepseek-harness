/**
 * The rules of Dream's nightly pass, kept free of DSH imports so they can be
 * tested on their own. Nothing here writes: every function answers "what would
 * the pass suggest?", and the pass reports it to a file.
 *
 * Refile is a suggestion, never an action. It needs at least two independent
 * signals, one of them a phrase, none of them a word claimed by two folders, and
 * none from the source folder's own vocabulary. If the evidence is thin, the
 * memory is reported as "not suggested" with the reason, and left where it is.
 */

import { FOLDERS, ROOM_CONFLICT, ROOM_DIGEST, ROOM_DUPLICATES, ROOM_LOG, ROOM_QUARANTINE, ROOM_TRANSCRIPT, looksSecret } from './memory-policy.ts'

/** Where conversations older than the retention window would be moved (never deleted). */
export const ARCHIVE_ROOM = 'archive'
/** 90 days, the agreed raw-chat retention. */
export const ARCHIVE_AFTER_MS = 90 * 24 * 60 * 60 * 1000

/** Rooms the pass never reads as knowledge and never refiles. */
export const SYSTEM_ROOMS: readonly string[] = [
  ROOM_LOG, ROOM_QUARANTINE, ROOM_CONFLICT, ROOM_DUPLICATES, ROOM_DIGEST, ARCHIVE_ROOM,
]

// Per-run bounds. A night's work is bounded even when the palace is large.
export const MAX_SCAN = 1_000
export const MAX_CONVERSATIONS = 1_000
export const MAX_REFILE = 200
export const MAX_MERGE = 50
export const MAX_PROMOTE = 50
export const MAX_DIGEST = 8
export const MAX_ARCHIVE = 500
export const MAX_REPORTED = 5_000
export const MAX_REJECTED = 50
export const DEADLINE_MS = 5 * 60 * 1000

/** A sentence must be at least this long to be worth promoting. */
const MIN_PROMOTION_CHARS = 10
const MAX_PROMOTION_CHARS = 300

/** Refile evidence: two signals, one phrase, a real score, and a margin. */
export const MIN_REFILE_SIGNALS = 2
export const MIN_REFILE_SCORE = 3
export const MIN_REFILE_MARGIN = 2

// ── folders: which one does a memory belong in? ──────────────────────────────

export type TermKind = 'phrase' | 'word'

export interface TermDef {
  /** Lower-case literal text. Phrases and words are matched case-insensitively. */
  text: string
  kind: TermKind
  /** 2 for a phrase, 1 for a single word. */
  weight: number
  /** The human label printed in the report. */
  label: string
}

function phrase(text: string, label: string): TermDef { return { text, kind: 'phrase', weight: 2, label } }
function word(text: string, label: string, weight = 1): TermDef { return { text, kind: 'word', weight, label } }

/**
 * The folder definitions. Words that appear in more than one folder are derived
 * from this table and count for neither; nothing about that is hand-typed below.
 */
const DEFINITIONS: Record<string, TermDef[]> = {
  people: [
    phrase('my sister', 'sister'), phrase('my brother', 'brother'), phrase('my mother', 'mother'),
    phrase('my father', 'father'), phrase('my wife', 'wife'), phrase('my husband', 'husband'),
    phrase('my son', 'son'), phrase('my daughter', 'daughter'), phrase('my friend', 'friend'),
    phrase('my boss', 'boss'), phrase('my colleague', 'colleague'),
    phrase('my neighbour', 'neighbour'), phrase('my neighbor', 'neighbor'),
    phrase('birthday is', 'birthday'), phrase('anniversary is', 'anniversary'),
    word('called', 'name'), word('named', 'name'), word('family', 'family'),
  ],
  work: [
    phrase('i work at', 'employer'), phrase('i work for', 'employer'), phrase('my job', 'job'),
    phrase('my employer', 'employer'), phrase('my salary', 'salary'), phrase('my shift', 'shift'),
    phrase('my team', 'team'), phrase('my office', 'office'), phrase('my client', 'client'),
    phrase('my boss', 'boss'), phrase('at work', 'at work'),
    word('meeting', 'meeting'), word('deadline', 'deadline'), word('invoice', 'invoice'),
    word('overtime', 'overtime'), word('task', 'task'), word('note', 'note'),
  ],
  projects: [
    phrase('the project', 'project'), phrase('this project', 'project'), phrase('the repo', 'repo'),
    phrase('the repository', 'repo'), phrase('the deploy', 'deploy'), phrase('the roadmap', 'roadmap'),
    phrase('the milestone', 'milestone'), phrase('the sprint', 'sprint'), phrase('the release', 'release'),
    phrase('the build', 'build'), phrase('the feature', 'feature'),
    word('project', 'project'), word('repo', 'repo'), word('repository', 'repo'),
    word('roadmap', 'roadmap'), word('milestone', 'milestone'), word('sprint', 'sprint'),
    word('prototype', 'prototype'), word('release', 'release'), word('feature', 'feature'),
    word('backend', 'backend'), word('frontend', 'frontend'),
    word('task', 'task'), word('note', 'note'), word('plan', 'plan'),
    word('decision', 'decision'), word('decisions', 'decision'),
  ],
  decisions: [
    phrase('decided to', 'decision'), phrase('the decision', 'decision'), phrase('we agreed', 'agreement'),
    phrase('agreed to', 'agreement'), phrase('from now on', 'from now on'), phrase('approved the', 'approval'),
    phrase('we chose', 'choice'), phrase('the policy', 'policy'),
    word('cancel', 'cancel'), word('canceled', 'cancel'), word('cancelled', 'cancel'),
    word('approved', 'approval'), word('decision', 'decision'), word('decisions', 'decision'),
    word('policy', 'policy'), word('plan', 'plan'),
  ],
  health: [
    phrase('allergic to', 'allergy'), phrase('allergy to', 'allergy'),
    phrase('blood group', 'blood'), phrase('blood type', 'blood'),
    phrase('on medication', 'medication'), phrase('my medication', 'medication'),
    phrase('my prescription', 'prescription'), phrase('diagnosed with', 'diagnosis'),
    phrase('my doctor', 'doctor'), phrase('my dentist', 'dentist'), phrase('the pharmacy', 'pharmacy'),
    phrase('take daily', 'routine'),
    word('penicillin', 'penicillin', 2), word('asthma', 'asthma', 2), word('diabetes', 'diabetes', 2),
    word('vaccine', 'vaccine'), word('doctor', 'doctor'), word('dentist', 'dentist'),
    word('hospital', 'hospital'), word('surgery', 'surgery'), word('symptom', 'symptom'),
    word('condition', 'condition'),
  ],
  home: [
    phrase('spare key', 'key'), phrase('my address', 'address'), phrase('my house', 'house'),
    phrase('my flat', 'flat'), phrase('my apartment', 'apartment'), phrase('the landlord', 'landlord'),
    phrase('the rent', 'rent'), phrase('my kitchen', 'kitchen'), phrase('the garden', 'garden'),
    phrase('electricity bill', 'electricity'), phrase('the broadband', 'broadband'), phrase('the wifi', 'wifi'),
    word('landlord', 'landlord'), word('rent', 'rent'), word('furniture', 'furniture'),
    word('electricity', 'electricity'), word('broadband', 'broadband'), word('wifi', 'wifi'),
    word('keys', 'keys'), word('cleaner', 'cleaner'), word('condition', 'condition'),
  ],
  preferences: [
    phrase('i prefer', 'preference'), phrase('my favourite', 'favourite'), phrase('my favorite', 'favourite'),
    phrase('i like', 'taste'), phrase('i love', 'taste'), phrase('i hate', 'taste'),
    phrase("i don't like", 'taste'), phrase('masala chai', 'masala chai'), phrase('green tea', 'green tea'),
    word('favourite', 'favourite'), word('favorite', 'favourite'), word('coffee', 'coffee'),
    word('tea', 'tea'), word('music', 'music'), word('film', 'film'), word('book', 'book'),
  ],
}

// ── derived vocabulary: shared words and source-room words ───────────────────

const OWNERS = new Map<string, Set<string>>()
for (const [folder, terms] of Object.entries(DEFINITIONS)) {
  for (const term of terms) {
    const owners = OWNERS.get(term.text) ?? new Set<string>()
    owners.add(folder)
    OWNERS.set(term.text, owners)
  }
}

/** Terms claimed by more than one folder: they count for none of them. */
export const SHARED_TERMS: ReadonlySet<string> = new Set(
  [...OWNERS.entries()].filter(([, folders]) => folders.size > 1).map(([term]) => term),
)

/** A term's folders, for explaining a shared word in the report. */
export function foldersForTerm(term: string): string[] {
  return [...(OWNERS.get(term) ?? [])].sort()
}

/** The words a room's own name contributes, so a task is not evidence for "work". */
export function sourceVocabulary(room: string): Set<string> {
  const tokens = room.toLowerCase().split(/[^a-z0-9]+/).filter(token => token.length > 1)
  const words = new Set<string>()
  for (const token of tokens) {
    words.add(token)
    if (token.endsWith('s') && token.length > 3) words.add(token.slice(0, -1))
    else words.add(`${token}s`)
  }
  return words
}

// ── matching one memory against the definitions ──────────────────────────────

export interface TopicSignal {
  folder: string
  term: string
  label: string
  weight: number
  kind: TermKind
  /** The term in its sentence, with a little context either side. */
  snippet: string
}

export interface IgnoredSignal {
  folder: string
  term: string
  why: 'shared word' | 'source folder'
}

export interface TopicMatch {
  /** The one folder with enough evidence, or null when the memory stays put. */
  folder: string | null
  score: number
  signals: TopicSignal[]
  ignored: IgnoredSignal[]
  ambiguous: boolean
  reason: string
  scores: Record<string, number>
}

interface RawSignal extends TopicSignal { start: number; end: number }

const regexCache = new Map<string, RegExp>()

function termRegex(term: TermDef): RegExp {
  const key = `${term.kind}:${term.text}`
  const cached = regexCache.get(key)
  if (cached !== undefined) return cached
  const escaped = term.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  const built = term.kind === 'word' ? new RegExp(`\\b${escaped}\\b`, 'i') : new RegExp(escaped, 'i')
  regexCache.set(key, built)
  return built
}

function snippetAt(text: string, start: number, end: number, radius = 45): string {
  const from = Math.max(0, start - radius)
  const to = Math.min(text.length, end + radius)
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim()
  return `${from > 0 ? '…' : ''}${body}${to < text.length ? '…' : ''}`
}

/**
 * Which folder a memory belongs in, by fixed vocabulary, with the evidence.
 * `sourceRoom` keeps a room's own words from counting as evidence to leave it.
 */
export function classifyTopic(text: string, options: { sourceRoom?: string } = {}): TopicMatch {
  const sourceWords = options.sourceRoom === undefined ? new Set<string>() : sourceVocabulary(options.sourceRoom)
  const byFolder = new Map<string, RawSignal[]>()
  const ignored: IgnoredSignal[] = []

  for (const [folder, terms] of Object.entries(DEFINITIONS)) {
    for (const term of terms) {
      if (term.kind === 'word' && term.text.length < 3) continue
      const match = termRegex(term).exec(text)
      if (match === null) continue
      if (SHARED_TERMS.has(term.text)) {
        ignored.push({ folder, term: term.text, why: 'shared word' })
        continue
      }
      if (sourceWords.has(term.text)) {
        ignored.push({ folder, term: term.text, why: 'source folder' })
        continue
      }
      const signal: RawSignal = {
        folder, term: term.text, label: term.label, weight: term.weight, kind: term.kind,
        snippet: snippetAt(text, match.index, match.index + match[0].length),
        start: match.index, end: match.index + match[0].length,
      }
      const list = byFolder.get(folder) ?? []
      list.push(signal)
      byFolder.set(folder, list)
    }
  }

  // One span counts once: keep the strongest, then the longest, then the earliest.
  for (const [folder, list] of byFolder) {
    const ranked = [...list].sort((a, b) =>
      b.weight - a.weight || (b.end - b.start) - (a.end - a.start) || a.start - b.start)
    const kept: RawSignal[] = []
    for (const signal of ranked) {
      if (kept.some(other => signal.start < other.end && other.start < signal.end)) continue
      kept.push(signal)
    }
    kept.sort((a, b) => a.start - b.start)
    byFolder.set(folder, kept)
  }

  // One ignored term is one line in the report, even when two folders claim it.
  const uniqueIgnored = [...new Map(ignored.map(signal => [`${signal.term}|${signal.why}`, signal])).values()]

  const scores: Record<string, number> = {}
  for (const [folder, list] of byFolder) scores[folder] = list.reduce((sum, signal) => sum + signal.weight, 0)
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  if (ranked.length === 0) {
    return {
      folder: null, score: 0, signals: [], ignored: uniqueIgnored,
      ambiguous: false,
      reason: uniqueIgnored.length > 0 ? 'no counted evidence; only shared or source-folder words' : 'no evidence',
      scores,
    }
  }

  const [topFolder, topScore] = ranked[0]
  const top = byFolder.get(topFolder) ?? []
  const phrases = top.filter(signal => signal.kind === 'phrase').length
  const publicSignals: TopicSignal[] = top.map(({ start: _start, end: _end, ...signal }) => signal)
  const base = { score: topScore, signals: publicSignals, ignored: uniqueIgnored, scores }

  if (top.length < MIN_REFILE_SIGNALS) {
    return { ...base, folder: null, ambiguous: false, reason: 'only one signal' }
  }
  if (phrases === 0) {
    return { ...base, folder: null, ambiguous: false, reason: 'no phrase-level evidence' }
  }
  if (topScore < MIN_REFILE_SCORE) {
    return { ...base, folder: null, ambiguous: false, reason: `below the score threshold (${topScore} < ${MIN_REFILE_SCORE})` }
  }
  const second = ranked[1]
  if (second !== undefined && topScore - second[1] < MIN_REFILE_MARGIN) {
    return { ...base, folder: null, ambiguous: true, reason: `two folders are close (${topFolder} ${topScore}, ${second[0]} ${second[1]})` }
  }
  return { ...base, folder: topFolder, ambiguous: false, reason: `score ${topScore} from ${top.length} signals` }
}

/** True when a room is one of the agreed folders. */
export function isFolder(room: string): boolean {
  return FOLDERS.includes(room)
}

// ── text: exact, comparable, split ───────────────────────────────────────────

/** A copy used only for comparing: case, width, whitespace and trailing punctuation do not matter. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '')
    .replace(/[.!?;:,]+$/, '')
    .trim()
}

/** One sentence per line, keeping the words and their punctuation. */
export function splitSentences(text: string): string[] {
  return text
    .split(/\r?\n+/)
    .flatMap(line => line.split(/(?<=[.!?])\s+/))
    .map(sentence => sentence.trim())
    .filter(sentence => sentence !== '')
}

/** Pull the user's typed words out of a filed exchange, ignoring Dan's reply and voice. */
export function parseUserTyped(content: string): string | null {
  const match = /\u2014\s*the user (said|typed):\s*([\s\S]*?)\r?\nDan replied:/.exec(content)
  if (match !== null) return match[1] === 'typed' ? match[2].trim() : null
  const loose = /the user typed:\s*([\s\S]*?)\r?\nDan replied:/.exec(content)
  return loose === null ? null : loose[1].trim()
}

// ── promotion: did the user clearly state something lasting? ─────────────────

interface PromotionPattern { re: RegExp; label: string }

/**
 * A short whitelist of "this is meant to last" patterns. It is intentionally
 * not a general first-person detector: a sentence must look like one of these.
 */
const PROMOTION_PATTERNS: PromotionPattern[] = [
  { re: /^remember\b/i, label: 'remember' },
  { re: /^(?:please )?note that\b/i, label: 'note that' },
  { re: /^for future reference\b/i, label: 'future reference' },
  { re: /^from now on\b/i, label: 'from now on' },
  { re: /^i'?m allergic to\b/i, label: 'allergy' },
  { re: /^i am allergic to\b/i, label: 'allergy' },
  { re: /^i'?m intolerant to\b/i, label: 'intolerance' },
  { re: /^i (?:don'?t|do not|never) (?:eat|drink|take)\b/i, label: 'avoids' },
  { re: /^i prefer\b/i, label: 'preference' },
  { re: /^i'?d rather\b/i, label: 'preference' },
  { re: /^my (?:birthday|address|phone|mobile|email|blood (?:group|type)|passport|licence|license) is\b/i, label: 'personal detail' },
  { re: /^i live (?:in|at)\b/i, label: 'address' },
  { re: /^i work (?:at|for|in)\b/i, label: 'employer' },
  { re: /^i take .+ (?:daily|every day|each morning|each night)\b/i, label: 'routine' },
  { re: /^i (?:always|never)\b/i, label: 'always or never' },
]

/** Why a sentence must not be promoted, or null when it may be. */
export function promotionReject(text: string): string | null {
  const quote = text.trim()
  if (quote.length < MIN_PROMOTION_CHARS) return 'too short'
  if (quote.length > MAX_PROMOTION_CHARS) return 'too long'
  if (/\?/.test(quote)) return 'a question'
  if (/\b(?:if|would|could|might|maybe|perhaps|suppose|supposing|joking|kidding)\b/i.test(quote)) return 'conditional or hypothetical'
  if (/\bmy (?:sister|brother|mother|father|wife|husband|son|daughter|friend|boss|manager|colleague|neighbou?r|dog|cat)\b/i.test(quote)) return 'about someone else'
  if (/\b(?:he|she|they|his|her|their)\b/i.test(quote)) return 'about someone else'
  if (looksSecret(quote)) return 'looks like a secret'
  return null
}

/** The quote and the pattern it matched, or null when it does not look lasting. */
export function detectPromotion(text: string): { quote: string; matched: string } | null {
  const quote = text.trim()
  for (const pattern of PROMOTION_PATTERNS) {
    if (pattern.re.test(quote)) return { quote, matched: pattern.label }
  }
  return null
}

/** Every sentence in the user's message that looks lasting, in order. */
export function promotionCandidates(userText: string): Array<{ quote: string; matched: string }> {
  const found: Array<{ quote: string; matched: string }> = []
  for (const sentence of splitSentences(userText)) {
    if (promotionReject(sentence) !== null) continue
    const hit = detectPromotion(sentence)
    if (hit !== null) found.push(hit)
  }
  return found
}

// ── comparison and display ───────────────────────────────────────────────────

/** Two memories are "the same" for merging only when this key is equal. */
export function mergeKey(text: string): string {
  return normalizeText(text)
}

/** A short, single-line view of a memory for the report. */
export function preview(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** A stable key for "this promotion was already reported". */
export function promotionKey(quote: string): string {
  return normalizeText(quote)
}

export interface DreamCounts {
  scanned: number
  refiled: number
  merged: number
  promoted: number
  digests: number
  archived: number
  skipped: number
}

/** The one line the report uses. Stage 1 suggests; it never acts. */
export function dreamNote(counts: DreamCounts): string {
  const parts: string[] = []
  if (counts.refiled > 0) parts.push(`${counts.refiled} refile${counts.refiled === 1 ? '' : 's'}`)
  if (counts.merged > 0) parts.push(`${counts.merged} duplicate${counts.merged === 1 ? '' : 's'} merged`)
  if (counts.promoted > 0) parts.push(`${counts.promoted} promoted`)
  if (counts.digests > 0) parts.push(`${counts.digests} folder digest${counts.digests === 1 ? '' : 's'}`)
  if (counts.archived > 0) parts.push(`${counts.archived} archived`)
  if (parts.length === 0) return 'Nothing to suggest.'
  return `Would suggest: ${parts.join(', ')}.`
}
