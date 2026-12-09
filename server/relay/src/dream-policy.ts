/**
 * The rules of Dream's nightly pass, kept free of DSH imports so they can be
 * tested on their own. Nothing here writes: every function answers "what would
 * the pass do?", and the pass reports it to a file.
 *
 * The rules are deliberately narrow. A memory is only proposed for refiling when
 * one folder wins clearly; a sentence is only proposed for promotion when it is
 * typed, in the user's own words, about the user, and matches a short list of
 * durability patterns. Anything else is left alone and counted as skipped.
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
export const DEADLINE_MS = 5 * 60 * 1000

/** A sentence must be at least this long to be worth promoting. */
const MIN_PROMOTION_CHARS = 10
const MAX_PROMOTION_CHARS = 300
/** Below this, the folder a memory belongs in is not clear enough to propose. */
const MIN_TOPIC_SCORE = 2

// ── folders: which one does a memory belong in? ──────────────────────────────

interface Term {
  re: RegExp
  weight: number
  label: string
}

/**
 * Fixed vocabulary per folder. A term is checked literally against the memory;
 * there is no model and no inference. Strong terms carry weight 2, weak ones 1.
 */
const TOPIC_TERMS: Record<string, Term[]> = {
  health: [
    { re: /\ballerg(?:y|ic|ies)\b/i, weight: 2, label: 'allergy' },
    { re: /\bpenicillin\b/i, weight: 2, label: 'penicillin' },
    { re: /\b(?:medication|medicine|prescription|dosage|pharmacy)\b/i, weight: 2, label: 'medication' },
    { re: /\b(?:blood (?:group|type|pressure)|asthma|diabet\w*|vaccin\w*|surgery|diagnos\w*)\b/i, weight: 2, label: 'condition' },
    { re: /\b(?:doctor|dentist|hospital|clinic|surgeon|physio\w*|therapist)\b/i, weight: 1, label: 'medical' },
    { re: /\b(?:pain|sick|ill|symptom\w*|diet|exercise|gym|sleep)\b/i, weight: 1, label: 'wellbeing' },
  ],
  preferences: [
    { re: /\b(?:prefer|prefers|preferred|favourite|favorite|rather)\b/i, weight: 2, label: 'preference' },
    { re: /\b(?:i (?:like|love|hate|dislike)|i don'?t like)\b/i, weight: 2, label: 'taste' },
    { re: /\b(?:vegetarian|vegan|teetotal)\b/i, weight: 2, label: 'diet' },
    { re: /\b(?:masala chai|cappuccino|coffee|tea|music|film|book)\b/i, weight: 1, label: 'taste' },
  ],
  people: [
    { re: /\bmy (?:sister|brother|mother|father|wife|husband|son|daughter|family|friend|boss|manager|colleague|neighbou?r|doctor|dentist|gardener|cleaner)\b/i, weight: 2, label: 'relative' },
    { re: /\b(?:birthday|anniversary)\b/i, weight: 1, label: 'date' },
    { re: /\b(?:named|called)\b/i, weight: 1, label: 'name' },
  ],
  work: [
    { re: /\bmy (?:job|work|office|employer|salary|shift|team|client|colleague|boss|manager)\b/i, weight: 2, label: 'job' },
    { re: /\bi work (?:at|for|in)\b/i, weight: 3, label: 'employer' },
    { re: /\b(?:meeting|deadline|email|invoice|salary|promotion)\b/i, weight: 1, label: 'work' },
  ],
  projects: [
    { re: /\b(?:project|repo|repository|deploy\w*|roadmap|milestone|prototype|sprint|release)\b/i, weight: 2, label: 'project' },
    { re: /\b(?:app|feature|build|backend|frontend|api)\b/i, weight: 1, label: 'build' },
  ],
  decisions: [
    { re: /\b(?:decided|decision|agreed|approved|cancelled|canceled|from now on)\b/i, weight: 2, label: 'decision' },
    { re: /\b(?:policy|rule|we will|we won'?t|we chose)\b/i, weight: 1, label: 'decision' },
  ],
  home: [
    { re: /\bmy (?:home|house|flat|apartment|address|rent|landlord|kitchen|garden)\b/i, weight: 2, label: 'home' },
    { re: /\b(?:electricity|broadband|wifi|furniture|spare key|keys|cleaner)\b/i, weight: 2, label: 'home' },
    { re: /\b(?:moved?|move)\b/i, weight: 1, label: 'move' },
  ],
}

export interface TopicMatch {
  /** The one folder that clearly wins, or null when nothing or more than one does. */
  folder: string | null
  score: number
  matched: string[]
  ambiguous: boolean
  scores: Record<string, number>
}

/** Which folder a memory belongs in, by fixed vocabulary. Null means "leave it". */
export function classifyTopic(text: string): TopicMatch {
  const scores: Record<string, number> = {}
  const labels: Record<string, string[]> = {}
  for (const [folder, terms] of Object.entries(TOPIC_TERMS)) {
    for (const term of terms) {
      if (!term.re.test(text)) continue
      scores[folder] = (scores[folder] ?? 0) + term.weight
      labels[folder] = [...(labels[folder] ?? []), term.label]
    }
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1])
  if (ranked.length === 0) return { folder: null, score: 0, matched: [], ambiguous: false, scores }
  const [topFolder, topScore] = ranked[0]
  const second = ranked[1]
  if (topScore < MIN_TOPIC_SCORE) return { folder: null, score: topScore, matched: labels[topFolder] ?? [], ambiguous: false, scores }
  if (second !== undefined && second[1] === topScore) {
    return { folder: null, score: topScore, matched: [...(labels[topFolder] ?? []), ...(labels[second[0]] ?? [])], ambiguous: true, scores }
  }
  return { folder: topFolder, score: topScore, matched: labels[topFolder] ?? [], ambiguous: false, scores }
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

/** The one line the report and (later) the morning note use. */
export function dreamNote(counts: DreamCounts): string {
  const parts: string[] = []
  if (counts.refiled > 0) parts.push(`${counts.refiled} refiled`)
  if (counts.merged > 0) parts.push(`${counts.merged} duplicate${counts.merged === 1 ? '' : 's'} merged`)
  if (counts.promoted > 0) parts.push(`${counts.promoted} promoted`)
  if (counts.digests > 0) parts.push(`${counts.digests} folder digest${counts.digests === 1 ? '' : 's'}`)
  if (counts.archived > 0) parts.push(`${counts.archived} archived`)
  if (parts.length === 0) return 'Nothing to do.'
  return `Would have: ${parts.join(', ')}.`
}
