/**
 * missions (docs/missions.md): an objective that outlives the conversation.
 *
 * A mission has a title, a why, a short plan of steps, a due date, and one status. A step is
 * closed only with evidence — a verify verdict, or the user saying it is done — so "done" is a
 * record, not a feeling. The prompt section lists the open ones at the start of each
 * conversation; nothing here starts a turn on its own.
 *
 * Store: one JSON file, 0600, atomic writes, at `$DSH_HOME/jarvis-missions/missions.json`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { dateTagsOn, relationTag } from './date-relation.ts'

export const MAX_TITLE = 120
export const MAX_WHY = 500
export const MAX_STEP = 200
export const MAX_STEPS = 40
export const MAX_EVIDENCE = 400
export const MAX_NOTE = 300
export const MAX_MISSIONS = 50
export const MAX_LISTED = 5
export const MAX_FILE_BYTES = 2_000_000

export type MissionStatus = 'active' | 'paused' | 'done' | 'abandoned'

export interface Step {
  text: string
  done: boolean
  doneAt?: number
  /** A verify verdict line, or "the user said it is done". Never empty. */
  evidence?: string
}

export interface Mission {
  id: string
  title: string
  why: string
  steps: Step[]
  /** YYYY-MM-DD, in the user's time zone. */
  due?: string
  status: MissionStatus
  createdAt: number
  updatedAt: number
  closedAt?: number
  note?: string
}

export interface MissionStore {
  version: 1
  missions: Mission[]
}

export const MISSION_RULES = 'Use missions for an objective that spans more than one conversation: mission_save creates one or '
  + 'rewrites its plan. mission_step closes a step only with evidence about that step: the whole verify verdict line for a claim '
  + 'about it (every check passed, in the last day), or the user confirming that step in their own words in this reply. '
  + 'mission_close ends a mission only when the user says so. mission_status says where each one is. A mission whose steps '
  + 'are all done closes itself. '
  + 'Do not use a mission for a one-off task: the to-do list is for those.'

const DATE = /^\d{4}-\d{2}-\d{2}$/
const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

export function isDate(text: string): boolean {
  if (!DATE.test(text)) return false
  const at = Date.parse(`${text}T00:00:00Z`)
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === text
}

/* ------------------------------------------------------------------ store */

export function storeFile(dir: string): string {
  return join(dir, 'missions.json')
}

/**
 * A file that exists but cannot be used is moved aside (missions.damaged-<time>.json) before the
 * empty store is returned, so the next save cannot write over the missions in it.
 */
function setAside(dir: string): void {
  try {
    renameSync(storeFile(dir), join(dir, `missions.damaged-${Date.now()}-${randomUUID().slice(0, 6)}.json`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    // The file could not be preserved: refuse to load rather than offer an empty store a save would write over it.
    throw new Error(`The missions file is damaged and could not be moved aside (${(error as Error).message}); nothing was changed.`)
  }
}

/** Read the store; a missing, unreadable or malformed file is an empty store, never a throw. */
export function loadStore(dir: string): MissionStore {
  let raw = ''
  try {
    const file = storeFile(dir)
    if (statSync(file).size > MAX_FILE_BYTES) { setAside(dir); return { version: 1, missions: [] } }
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') setAside(dir)
    return { version: 1, missions: [] }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<MissionStore>
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.missions)) throw new SyntaxError('not a missions store')
    const missions = parsed.missions
    const clean: Mission[] = []
    for (const m of missions) {
      if (typeof m?.id !== 'string' || typeof m.title !== 'string' || !Array.isArray(m.steps)) continue
      const steps: Step[] = m.steps
        .filter((s): s is Step => typeof s?.text === 'string' && typeof s.done === 'boolean')
        .map(s => ({ text: s.text, done: s.done, ...(typeof s.doneAt === 'number' ? { doneAt: s.doneAt } : {}), ...(typeof s.evidence === 'string' ? { evidence: s.evidence } : {}) }))
      clean.push({
        id: m.id,
        title: m.title,
        why: typeof m.why === 'string' ? m.why : '',
        steps,
        ...(typeof m.due === 'string' && isDate(m.due) ? { due: m.due } : {}),
        status: m.status === 'paused' || m.status === 'done' || m.status === 'abandoned' ? m.status : 'active',
        createdAt: typeof m.createdAt === 'number' ? m.createdAt : 0,
        updatedAt: typeof m.updatedAt === 'number' ? m.updatedAt : 0,
        ...(typeof m.closedAt === 'number' ? { closedAt: m.closedAt } : {}),
        ...(typeof m.note === 'string' ? { note: m.note } : {}),
      })
    }
    const store: MissionStore = { version: 1, missions: clean }
    // Entries that could not be read would vanish at the next save: move the file aside whole,
    // then write the readable ones back, so missions.json and the damaged copy hold everything.
    if (clean.length < missions.length) {
      setAside(dir)
      saveStore(dir, store)
    }
    return store
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('The missions file is damaged')) throw error
    setAside(dir)
    return { version: 1, missions: [] }
  }
}

/** Write the store atomically: temp file, then rename; 0600; the folder 0700. */
export function saveStore(dir: string, store: MissionStore): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = storeFile(dir)
  const tmp = join(dir, `.missions.${randomUUID().slice(0, 8)}.tmp`)
  try {
    writeFileSync(tmp, `${JSON.stringify(store, null, 1)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/** m1, m2…: the next free number, never reused. */
export function nextId(store: MissionStore): string {
  let max = 0
  for (const m of store.missions) {
    const match = /^m(\d+)$/.exec(m.id)
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  return `m${max + 1}`
}

/* -------------------------------------------------------------- the plan */

export interface Draft {
  title: string
  why: string
  steps: string[]
  due?: string
}

export function checkSave(input: { title?: unknown; why?: unknown; steps?: unknown; due?: unknown }): { draft: Draft } | { error: string } {
  const title = trimmed(input.title)
  const why = trimmed(input.why)
  const due = trimmed(input.due)
  if (title === '') return { error: 'title: one line saying what the mission is' }
  if (title.length > MAX_TITLE) return { error: `title: at most ${MAX_TITLE} characters` }
  if (why === '') return { error: 'why: one line on what it is for, so a later day knows when to stop' }
  if (why.length > MAX_WHY) return { error: `why: at most ${MAX_WHY} characters` }
  if (!Array.isArray(input.steps)) return { error: 'steps: a list of short steps' }
  const seen = new Set<string>()
  const steps: string[] = []
  for (const raw of input.steps) {
    if (typeof raw !== 'string') return { error: 'steps: every step must be text' }
    const step = raw.trim()
    if (step === '') return { error: 'steps: a step cannot be empty' }
    if (step.length > MAX_STEP) return { error: `steps: a step is at most ${MAX_STEP} characters` }
    const key = step.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    steps.push(step)
  }
  if (steps.length === 0) return { error: 'steps: at least one step' }
  if (steps.length > MAX_STEPS) return { error: `steps: at most ${MAX_STEPS}` }
  if (due !== '' && !isDate(due)) return { error: `due: a date as YYYY-MM-DD, or nothing; "${due}" is not one` }
  return { draft: { title, why, steps, ...(due === '' ? {} : { due }) } }
}

/** Keep what is done: a step whose text is unchanged keeps its done flag, evidence and date. */
export function mergeSteps(existing: Step[], texts: string[]): Step[] {
  const byText = new Map(existing.map(s => [s.text.toLowerCase(), s]))
  return texts.map(text => {
    const old = byText.get(text.toLowerCase())
    return old === undefined ? { text, done: false } : { text, done: old.done, ...(old.doneAt === undefined ? {} : { doneAt: old.doneAt }), ...(old.evidence === undefined ? {} : { evidence: old.evidence }) }
  })
}

export function progress(mission: Mission): { done: number; total: number; next?: Step; all: boolean } {
  const done = mission.steps.filter(s => s.done).length
  const next = mission.steps.find(s => !s.done)
  return { done, total: mission.steps.length, ...(next === undefined ? {} : { next }), all: done === mission.steps.length }
}

export function dueMark(due: string | undefined, today: string): string {
  if (due === undefined) return ''
  if (due < today) return ` (overdue, due ${due})`
  if (due === today) return ' (due today)'
  return ` (due ${due})`
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The prompt section: the rules, then the open missions (bounded), oldest due first. */
export function missionPrompt(dir: string, today: string): string {
  let loaded: MissionStore
  try { loaded = loadStore(dir) } catch (error) { return `${MISSION_RULES}\n(The missions file could not be read: ${(error as Error).message})` }
  const open = loaded.missions
    .filter(m => m.status === 'active' || m.status === 'paused')
    .sort((a, b) => (a.due ?? '9999-12-31').localeCompare(b.due ?? '9999-12-31') || b.updatedAt - a.updatedAt)
  if (open.length === 0) return MISSION_RULES
  const shown = open.slice(0, MAX_LISTED)
  const lines = shown.map(m => {
    const p = progress(m)
    const next = p.next === undefined ? 'every step is done' : `next: "${oneLine(p.next.text, 80)}"`
    return `- ${m.id}${m.status === 'paused' ? ' (paused)' : ''} ${oneLine(m.title, 100)} — ${p.done}/${p.total} steps, ${next}${dueMark(m.due, today)}`
  })
  const more = open.length > MAX_LISTED ? `\n(and ${open.length - MAX_LISTED} more: mission_status lists them)` : ''
  return `${MISSION_RULES}\nYour missions:\n${lines.join('\n')}${more}`
}

/* ------------------------------------------------------ the morning brief */

/** How far ahead the brief looks: due today, or in the next two days. */
export const SOON_DAYS = 2
/** At most this many missions are read out; the rest are counted. */
export const MAX_BRIEFED = 3

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const dayNumber = (date: string): number => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000)

/** "10 December" for a past or far date; "tomorrow" or the weekday for one in the next days. */
export function spokenDate(date: string, today: string): string {
  const diff = dayNumber(date) - dayNumber(today)
  if (diff === 1) return 'tomorrow'
  const d = new Date(`${date}T00:00:00Z`)
  if (diff > 1 && diff < 7) return WEEKDAYS[d.getUTCDay()]!
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}

/**
 * The spoken lines for the morning brief: active missions that are overdue, due today or due
 * in the next SOON_DAYS days, most urgent first (at most MAX_BRIEFED, the rest counted). Paused,
 * done and undated missions are left out, and nothing at all is said when none is due: the
 * brief stays the news unless something needs the user's eye.
 */
export function missionDueLines(store: MissionStore, today: string): string[] {
  const horizon = dayNumber(today) + SOON_DAYS
  const due = store.missions
    .filter(m => m.status === 'active' && m.due !== undefined && dayNumber(m.due) <= horizon && !progress(m).all)
    .sort((a, b) => a.due!.localeCompare(b.due!) || b.updatedAt - a.updatedAt)
  if (due.length === 0) return []
  const lines = due.slice(0, MAX_BRIEFED).map(m => {
    const p = progress(m)
    const title = oneLine(m.title, 80)
    const when = m.due! < today ? `was due on ${spokenDate(m.due!, today)} and is still open`
      : m.due === today ? 'is due today' : `is due ${spokenDate(m.due!, today)}`
    const next = p.next === undefined ? '' : ` Next: ${oneLine(p.next.text, 80)}.`
    return `${title} ${when}, with ${p.done} of ${p.total} steps done.${next}`
  })
  const more = due.length - MAX_BRIEFED
  const head = due.length === 1 ? 'One mission needs your eye.' : `${due.length} missions need your eye.`
  return [head, ...lines, ...(more > 0 ? [`And ${more} more; ask me for your missions to hear them.`] : [])]
}

/** The same, read from the store on disk; an unreadable store says nothing (the prompt reports it). */
export function missionDueLinesFrom(dir: string, today: string): string[] {
  try { return missionDueLines(loadStore(dir), today) } catch { return [] }
}

/* ----------------------------------------------------------------- tools */

export interface MissionHost {
  /** $DSH_HOME/jarvis-missions */
  dir: string
  isDan(agent: unknown): boolean
  /** The user's local date, YYYY-MM-DD, for the due markers. */
  today(): string
  /** The user's time zone and the clock, for the date relation tags (date-relation.ts); no tags without them. */
  zone?(): string
  now?(): number
  /** Date relation tags on (default JARVIS_DATE_TAGS, on). */
  tags?: boolean
  /** Passing and failing verify verdicts from the log (newest first); undefined when verify is off. */
  verdicts?(): Promise<Array<{ t: number; claim: string; verified: boolean; passed?: number; total?: number }>>
  /** The user's own words in the reply being made now; undefined in a turn the user did not start. */
  userWords(): string | undefined
}

/** How long a verify verdict stays good evidence for a step (the verdict log is read for one day). */
export const VERDICT_WINDOW_MS = 24 * 3_600_000

const STOP = new Set(['this', 'that', 'with', 'from', 'have', 'your', 'their', 'them', 'they', 'what', 'when', 'then',
  'than', 'there', 'here', 'into', 'onto', 'over', 'about', 'after', 'before', 'just', 'some', 'step', 'steps', 'done',
  'mission', 'make', 'sure', 'will', 'would', 'should', 'could', 'been', 'being', 'were', 'does', 'did', 'it\'s'])

/** The words that say what a step (or claim, or sentence) is about: 4+ letters, not filler. */
export function keyWords(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^a-z0-9']+/).filter(w => w.length >= 4 && !STOP.has(w)))]
}

/** Two texts are about the same thing when they share a key word (by its first 4 letters: write/written). */
export function sameSubject(a: string, b: string): boolean {
  const x = keyWords(a).map(w => w.slice(0, 4))
  const y = new Set(keyWords(b).map(w => w.slice(0, 4)))
  return x.some(w => y.has(w))
}

const CONFIRM = /\b(yes|yeah|yep|yup|done|finished|complete|completed|signed off|sign off|works|working|fixed|ok|okay|approved|written|ready|passed|sorted|shipped|saved|tested|good to go)\b/i
const NEGATION = /\b(not|no|never|isn't|isnt|hasn't|hasnt|don't|dont|doesn't|doesnt|didn't|didnt|won't|cannot|can't|yet)\b/i

/** "step 2", "#2", or a mission id such as "m1", as a whole word. */
function named(sentence: string, n: string): boolean {
  const id = n.toLowerCase()
  if (/^m\d+$/.test(id)) return new RegExp(`\\b${id}\\b`, 'i').test(sentence)
  return new RegExp(`(?:\\bstep\\s*#?\\s*|#)${id}\\b`, 'i').test(sentence)
}

/**
 * The sentence in the user's own words that confirms this one thing: a yes-word, no negation, and
 * either the thing's number ("step 2", "#2", "m1") or one of its key words. Undefined when none does.
 */
export function confirmingSentence(words: string, subject: string, numbers: readonly string[] = []): string | undefined {
  const sentences = words.split(/(?<=[.!?;\n])\s+|\s+(?:and|but)\s+(?=\S)/i).map(t => t.trim()).filter(Boolean)
  return sentences.find(t => CONFIRM.test(t) && !NEGATION.test(t)
    && (numbers.some(n => named(t, n)) || sameSubject(t, subject)))
}

/** A verify verdict line: "VERIFIED: 2/2 checks passed for "claim"" (or NOT VERIFIED). */
const VERDICT_LINE = /^\s*(NOT\s+)?VERIFIED\b[^\n]*?(?:(\d+)\s*\/\s*(\d+)\s+checks?\s+passed)?(?:[^\n]*?\bfor\s+"([^"]+)")?/i

/**
 * The evidence rule, checked against the record rather than Dan's word. Evidence shaped like a
 * verify verdict line must be all-passed, quote its claim, match a passing verdict in the log from
 * the last day with every check passed, and that claim must be about this step. Anything else is
 * the user's say-so: a sentence in the user's own words, in a reply they started, that confirms this
 * step; only that sentence is kept. Nothing falls back to another verdict or another message.
 */
export async function checkEvidence(evidence: string, step: { text: string; number: number }, host: Pick<MissionHost, 'verdicts' | 'userWords'>, now = Date.now()): Promise<{ record: string } | { error: string }> {
  const verdict = VERDICT_LINE.exec(evidence)
  const looksLikeVerdict = verdict !== null && /^\s*(NOT\s+)?VERIFIED\b/i.test(evidence) || /\b\d+\s*\/\s*\d+\s+checks?\s+passed\b/i.test(evidence)
  if (looksLikeVerdict) {
    const counts = /(\d+)\s*\/\s*(\d+)\s+checks?\s+passed/i.exec(evidence)
    if (/\bNOT\s+VERIFIED\b/i.test(evidence) || (counts !== null && counts[1] !== counts[2])) {
      return { error: 'That verdict did not pass every check, so the step stays open. Fix it and verify again.' }
    }
    const claim = /\bfor\s+"([^"]+)"/i.exec(evidence)?.[1]?.trim()
    if (claim === undefined || claim === '') return { error: 'Quote the verdict line whole, with its claim (VERIFIED: n/n checks passed for "…"), so it can be found in the log.' }
    if (host.verdicts === undefined) return { error: 'verify is off here, so a verdict cannot be the evidence; ask the user to confirm the step instead.' }
    const logged = (await host.verdicts()).find(v => v.verified && now - v.t <= VERDICT_WINDOW_MS
      && v.claim.trim().toLowerCase() === claim.toLowerCase()
      && (v.passed === undefined || v.total === undefined || (v.total > 0 && v.passed === v.total)))
    if (logged === undefined) return { error: `No verdict in the log from the last day passed every check for "${oneLine(claim, 100)}". Run verify on this step's claim first.` }
    if (!sameSubject(claim, step.text)) return { error: `The verdict is about "${oneLine(claim, 80)}", not step ${step.number} ("${oneLine(step.text, 80)}"). Verify a claim about this step.` }
    return { record: `VERIFIED "${oneLine(logged.claim, 160)}" [logged ${new Date(logged.t).toISOString().slice(0, 16)}Z${logged.total === undefined ? '' : `, ${logged.passed}/${logged.total} checks`}]` }
  }
  const words = host.userWords()
  if (words === undefined || words.trim() === '') {
    return { error: `Only a verify verdict or the user's own word closes a step, and the user has not spoken in this reply. Ask them to confirm step ${step.number} ("${oneLine(step.text, 80)}").` }
  }
  const sentence = confirmingSentence(words, step.text, [String(step.number)])
  if (sentence === undefined) {
    return { error: `What the user said does not confirm step ${step.number} ("${oneLine(step.text, 80)}"). Ask them to confirm that step.` }
  }
  return { record: `the user said: "${oneLine(sentence, 200)}"` }
}

const output = {
  schema: {
    type: 'object' as const, additionalProperties: false as const,
    properties: {
      ok: { type: 'boolean' as const, required: true as const },
      message: { type: 'string' as const, required: true as const },
    },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
}

function findMission(store: MissionStore, id: string): Mission | undefined {
  return store.missions.find(m => m.id === id.trim().toLowerCase())
}

/**
 * The tagged due part of a mission (date-relation.ts): " (due [Mon 2026-12-01 · 12 days ago ·
 * passed · still open, outcome not recorded])". A closed mission says how it closed.
 */
export function dueTag(mission: Pick<Mission, 'due' | 'status'>, now: number, zone: string): string {
  if (mission.due === undefined) return ''
  const closed = mission.status === 'done' || mission.status === 'abandoned'
  return ` (due ${relationTag(mission.due, undefined, now, zone, closed ? { outcome: `mission ${mission.status}` } : { passedNote: 'still open' })})`
}

/** A mission as mission_status shows it (date-test.ts replays it in both formats). */
export function describeMission(mission: Mission, today: string, tag?: { now: number; zone: string }): string { return describe(mission, today, tag) }

function describe(mission: Mission, today: string, tag?: { now: number; zone: string }): string {
  const p = progress(mission)
  const due = tag === undefined ? dueMark(mission.due, today) : dueTag(mission, tag.now, tag.zone)
  const lines = [
    `${mission.id} ${mission.status}${due}: ${mission.title}`,
    `why: ${oneLine(mission.why, 300)}`,
    `${p.done}/${p.total} steps done${p.next === undefined ? '' : `; next: ${p.next.text}`}`,
  ]
  mission.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s.done ? 'done' : 'open'} — ${oneLine(s.text, 160)}${s.evidence === undefined ? '' : `  [${oneLine(s.evidence, 120)}]`}`))
  if (mission.note !== undefined) lines.push(`note: ${oneLine(mission.note, 200)}`)
  return lines.join('\n')
}

export function registerMissionTools(ctx: Context, host: MissionHost): void {
  ctx.tools.register(defineTool({
    name: 'mission_save',
    description: 'Create a mission — an objective spanning several conversations — or rewrite the plan of an existing one. '
      + 'A mission needs a title, a one-line why, and 1 to 40 short steps; a due date is optional. Steps whose text is unchanged '
      + 'keep their done mark when the plan is rewritten. Use it when the user starts something that will take more than one sitting.',
    parameters: {
      id: { type: 'string', description: 'An existing mission to rewrite (m1, m2…); omit to create a new one.' },
      title: { type: 'string', required: true, description: `One line, at most ${MAX_TITLE} characters.` },
      why: { type: 'string', required: true, description: `What it is for, so a later day knows when to stop (at most ${MAX_WHY}).` },
      steps: { type: 'array', items: { type: 'string' }, required: true, description: `The plan: 1 to ${MAX_STEPS} short steps, in order.` },
      due: { type: 'string', description: 'A date as YYYY-MM-DD, or nothing.' },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const checked = checkSave(args)
      if ('error' in checked) return { ok: false, message: checked.error }
      const draft = checked.draft
      const store = loadStore(host.dir)
      const now = Date.now()
      if (args.id !== undefined && args.id.trim() !== '') {
        const mission = findMission(store, args.id)
        if (mission === undefined) return { ok: false, message: `There is no mission "${args.id}". mission_status lists them.` }
        if (mission.status === 'done' || mission.status === 'abandoned') return { ok: false, message: `${mission.id} is closed (${mission.status}); a new mission would be a new objective.` }
        mission.title = draft.title
        mission.why = draft.why
        mission.steps = mergeSteps(mission.steps, draft.steps)
        if (draft.due === undefined) delete mission.due
        else mission.due = draft.due
        mission.updatedAt = now
        const p = progress(mission)
        // A rewrite that leaves only done steps finishes the mission, as the last step would.
        if (p.all) { mission.status = 'done'; mission.closedAt = now }
        saveStore(host.dir, store)
        if (p.all) return { ok: true, message: `Updated ${mission.id}: every step is done, so it is closed as done.` }
        return { ok: true, message: `Updated ${mission.id} (${p.done}/${p.total} steps done)${p.next === undefined ? '' : `; next: ${p.next.text}`}.` }
      }
      const open = store.missions.filter(m => m.status === 'active' || m.status === 'paused')
      if (open.length >= MAX_MISSIONS) return { ok: false, message: `There are already ${open.length} open missions; close one before starting another.` }
      const mission: Mission = {
        id: nextId(store),
        title: draft.title,
        why: draft.why,
        steps: draft.steps.map(text => ({ text, done: false })),
        ...(draft.due === undefined ? {} : { due: draft.due }),
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }
      store.missions.push(mission)
      saveStore(host.dir, store)
      return { ok: true, message: `Started ${mission.id}: ${mission.title} (${mission.steps.length} steps)${dueMark(mission.due, host.today())}.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mission_step',
    description: 'Close one step of a mission, with evidence about that step: the whole verdict line from verify '
      + '(VERIFIED: n/n checks passed for "a claim about this step"), or a note that the user confirmed it, which counts only '
      + 'when the user\'s own words in this reply confirm that step. '
      + 'Without a step, closes the first open one. When every step is done the mission closes itself. Never close a step on '
      + 'your own impression; if the evidence does not exist yet, the step stays open.',
    parameters: {
      id: { type: 'string', required: true, description: 'The mission (m1, m2…).' },
      step: { type: 'string', description: 'A step number ("2") or words from the step; omit for the first open one.' },
      evidence: { type: 'string', required: true, description: `What proves it: a verify verdict line, or "the user said it is done" (at most ${MAX_EVIDENCE}).` },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const evidence = trimmed(args.evidence)
      if (evidence.length < 3) return { ok: false, message: 'evidence: say what proves the step, not just "done"' }
      if (evidence.length > MAX_EVIDENCE) return { ok: false, message: `evidence: at most ${MAX_EVIDENCE} characters` }
      const resolve = (store: MissionStore): { mission: Mission; index: number } | { error: string } => {
        const mission = findMission(store, trimmed(args.id))
        if (mission === undefined) return { error: `There is no mission "${args.id}". mission_status lists them.` }
        if (mission.status !== 'active' && mission.status !== 'paused') return { error: `${mission.id} is ${mission.status}; there is nothing to close.` }
        const wanted = trimmed(args.step)
        let index = mission.steps.findIndex(s => !s.done)
        if (wanted !== '') {
          if (/^\d+$/.test(wanted)) {
            index = Number(wanted) - 1
          } else {
            const hits = mission.steps.map((s, i) => ({ s, i })).filter(({ s }) => s.text.toLowerCase().includes(wanted.toLowerCase()))
            const open = hits.filter(({ s }) => !s.done)
            // Words that name more than one open step are ambiguous: say which, rather than guess.
            if (open.length > 1) return { error: `"${wanted}" matches steps ${open.map(h => h.i + 1).join(', ')} of ${mission.id}; give the number.` }
            index = (open[0] ?? hits[0])?.i ?? -1
          }
          if (index < 0 || index >= mission.steps.length) return { error: `"${wanted}" does not name a step of ${mission.id}.` }
        }
        if (index < 0) return { error: `${mission.id} has no open step left.` }
        if (mission.steps[index]!.done) return { error: `That step of ${mission.id} is already done.` }
        return { mission, index }
      }
      const first = resolve(loadStore(host.dir))
      if ('error' in first) return { ok: false, message: first.error }
      const stepText = first.mission.steps[first.index]!.text
      const checked = await checkEvidence(evidence, { text: stepText, number: first.index + 1 }, host)
      if ('error' in checked) return { ok: false, message: checked.error }
      // Read the store again after the await, and find the same step by its text: nothing between
      // here and the save waits, so no update is lost, and a plan rewritten meanwhile is respected.
      const store = loadStore(host.dir)
      const again = resolve(store)
      if ('error' in again) return { ok: false, message: again.error }
      const { mission } = again
      const index = mission.steps.findIndex(s => s.text === stepText && !s.done)
      if (index < 0) return { ok: false, message: `The plan of ${mission.id} changed while checking; look at mission_status and try again.` }
      const step = mission.steps[index]!
      step.done = true
      step.doneAt = Date.now()
      step.evidence = checked.record
      mission.updatedAt = Date.now()
      const p = progress(mission)
      if (p.all) {
        mission.status = 'done'
        mission.closedAt = Date.now()
      }
      saveStore(host.dir, store)
      return { ok: true, message: p.all
        ? `${mission.id} is done: all ${p.total} steps recorded.`
        : `Closed step ${index + 1} of ${mission.id} (${p.done}/${p.total})${p.next === undefined ? '' : `; next: ${p.next.text}`}.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mission_status',
    description: 'Where the missions are: without an id, the open ones (and the last few closed); with an id, one mission, '
      + 'its steps, its evidence and its due date. Use it before a step, and when the user asks what is outstanding.',
    parameters: {
      id: { type: 'string', description: 'One mission (m1, m2…) to show in full.' },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const store = loadStore(host.dir)
      const today = host.today()
      const tag = (host.tags ?? dateTagsOn()) && host.zone !== undefined ? { now: (host.now ?? Date.now)(), zone: host.zone() } : undefined
      if (args.id !== undefined && args.id.trim() !== '') {
        const mission = findMission(store, args.id)
        return mission === undefined ? { ok: false, message: `There is no mission "${args.id}".` } : { ok: true, message: describe(mission, today, tag) }
      }
      const open = store.missions.filter(m => m.status === 'active' || m.status === 'paused')
        .sort((a, b) => (a.due ?? '9999-12-31').localeCompare(b.due ?? '9999-12-31') || b.updatedAt - a.updatedAt)
      const closed = store.missions.filter(m => m.status === 'done' || m.status === 'abandoned').sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, 3)
      if (open.length === 0 && closed.length === 0) return { ok: true, message: 'No missions yet.' }
      const lines: string[] = []
      if (open.length > 0) {
        lines.push(`${open.length} open mission${open.length === 1 ? '' : 's'}:`)
        for (const m of open.slice(0, 20)) {
          const p = progress(m)
          lines.push(`- ${describe(m, today, tag).split('\n')[0]} — ${p.done}/${p.total} steps${p.next === undefined ? '' : `, next: ${oneLine(p.next.text, 80)}`}`)
        }
      }
      if (closed.length > 0) lines.push(`Recently closed: ${closed.map(m => `${m.id} (${m.status})`).join(', ')}.`)
      return { ok: true, message: lines.join('\n') }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mission_close',
    description: 'Close a mission: done if its objective was reached, abandoned if it was dropped. Only when the user says so, '
      + 'or when the last step was closed. It is not deleted; mission_status still shows it as closed.',
    parameters: {
      id: { type: 'string', required: true, description: 'The mission (m1, m2…).' },
      outcome: { type: 'string', required: true, enum: ['done', 'abandoned'], description: 'done or abandoned.' },
      note: { type: 'string', description: `Why it ended, in one line (at most ${MAX_NOTE}).` },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const note = trimmed(args.note)
      if (note.length > MAX_NOTE) return { ok: false, message: `note: at most ${MAX_NOTE} characters` }
      const store = loadStore(host.dir)
      const mission = findMission(store, trimmed(args.id))
      if (mission === undefined) return { ok: false, message: `There is no mission "${args.id}". mission_status lists them.` }
      if (mission.status === 'done' || mission.status === 'abandoned') return { ok: true, message: `${mission.id} was already ${mission.status}.` }
      const outcome = args.outcome === 'abandoned' ? 'abandoned' : 'done'
      // Closing is the user's call, as a step is: their own words in this reply must confirm it
      // (their sentence is kept), unless every step already has its evidence and it closes as done.
      let said: string | undefined
      if (!(outcome === 'done' && progress(mission).all)) {
        const words = host.userWords()
        const yes = outcome === 'abandoned'
          ? (words === undefined ? undefined : words.split(/(?<=[.!?;\n])\s+/).find(t => /\b(drop|abandon|abandoned|cancel|stop|forget|scrap|give up|close)\b/i.test(t)
              && (sameSubject(t, mission.title) || new RegExp(`\\b${mission.id}\\b`, 'i').test(t))))
          : (words === undefined ? undefined : confirmingSentence(words, mission.title, [mission.id]))
        if (yes === undefined) {
          return { ok: false, message: `Closing ${mission.id} as ${outcome} needs the user's own word in this reply. Ask them.` }
        }
        said = yes.trim()
      }
      mission.status = outcome
      mission.closedAt = Date.now()
      mission.updatedAt = Date.now()
      const record = [note, said === undefined ? '' : `the user said: "${oneLine(said, 200)}"`].filter(Boolean).join(' ')
      if (record !== '') mission.note = record
      saveStore(host.dir, store)
      const p = progress(mission)
      return { ok: true, message: `Closed ${mission.id} as ${outcome} (${p.done}/${p.total} steps done)${note === '' ? '' : `: ${note}`}.` }
    },
  }))
}
