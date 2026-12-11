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

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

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
  + 'rewrites its plan; mission_step closes a step only after verify passes (in the last two hours) or the user confirms in '
  + 'their own words, and takes the verdict line or what the user said as evidence; mission_close ends it. mission_status says where each one is. A mission whose steps are all done closes itself. '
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
  try { renameSync(storeFile(dir), join(dir, `missions.damaged-${Date.now()}-${randomUUID().slice(0, 6)}.json`)) } catch { /* gone already */ }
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
    const missions = Array.isArray(parsed?.missions) ? parsed.missions : []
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
    // Entries that could not be read would vanish at the next save: keep a copy of the file first.
    if (clean.length < missions.length) {
      try { copyFileSync(storeFile(dir), join(dir, `missions.damaged-${Date.now()}-${randomUUID().slice(0, 6)}.json`)) } catch { /* best effort */ }
    }
    return { version: 1, missions: clean }
  } catch {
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
  const open = loadStore(dir).missions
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

/* ----------------------------------------------------------------- tools */

export interface MissionHost {
  /** $DSH_HOME/jarvis-missions */
  dir: string
  isDan(agent: unknown): boolean
  /** The user's local date, YYYY-MM-DD, for the due markers. */
  today(): string
  /** Passing and failing verify verdicts from the log (newest first); undefined when verify is off. */
  verdicts?(): Promise<Array<{ t: number; claim: string; verified: boolean }>>
  /** The user's own words in the reply being made now; undefined in a turn the user did not start. */
  userWords(): string | undefined
}

/** How long a verify verdict stays good evidence for a step. */
export const VERDICT_WINDOW_MS = 2 * 3_600_000

/**
 * The evidence rule, checked against the record rather than Dan's word: a verify claim needs a
 * passing verdict in the log (the last two hours), a failed verdict never closes a step, and
 * anything else counts as the user's say-so only in a turn the user started, with their words kept.
 */
export async function checkEvidence(evidence: string, host: Pick<MissionHost, 'verdicts' | 'userWords'>, now = Date.now()): Promise<{ record: string } | { error: string }> {
  if (/\bNOT VERIFIED\b|\b0\/\d+ checks? passed\b/i.test(evidence)) {
    return { error: 'That verdict failed, so the step stays open. Fix it and verify again.' }
  }
  if (/\bverif(?:y|ied)\b|\bchecks? passed\b/i.test(evidence)) {
    if (host.verdicts === undefined) return { error: 'verify is off here, so a verdict cannot be the evidence; ask the user instead.' }
    const recent = (await host.verdicts()).filter(v => v.verified && now - v.t <= VERDICT_WINDOW_MS)
    if (recent.length === 0) return { error: 'There is no passing verify verdict in the last two hours. Run verify first, then close the step with its verdict.' }
    const quoted = recent.find(v => v.claim !== '' && evidence.toLowerCase().includes(v.claim.toLowerCase().slice(0, 60)))
    const v = quoted ?? recent[0]!
    return { record: `${evidence} [logged: VERIFIED "${oneLine(v.claim, 120)}" at ${new Date(v.t).toISOString().slice(0, 16)}Z]` }
  }
  const words = host.userWords()
  if (words === undefined || words.trim() === '') {
    return { error: 'Only a verify verdict or the user\'s own word closes a step, and the user has not spoken in this reply. Ask them.' }
  }
  return { record: `${evidence} [the user said: "${oneLine(words, 160)}"]` }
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

function describe(mission: Mission, today: string): string {
  const p = progress(mission)
  const lines = [
    `${mission.id} ${mission.status}${dueMark(mission.due, today)}: ${mission.title}`,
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
    description: 'Close one step of a mission, with evidence: the verdict line from verify, or "the user said it is done". '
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
      const checked = await checkEvidence(evidence, host)
      if ('error' in checked) return { ok: false, message: checked.error }
      // Read the store after the await: nothing between here and the save waits, so no update is lost.
      const store = loadStore(host.dir)
      const mission = findMission(store, trimmed(args.id))
      if (mission === undefined) return { ok: false, message: `There is no mission "${args.id}". mission_status lists them.` }
      if (mission.status !== 'active' && mission.status !== 'paused') return { ok: false, message: `${mission.id} is ${mission.status}; there is nothing to close.` }
      const wanted = trimmed(args.step)
      let index = mission.steps.findIndex(s => !s.done)
      if (wanted !== '') {
        if (/^\d+$/.test(wanted)) {
          index = Number(wanted) - 1
        } else {
          const hits = mission.steps.map((s, i) => ({ s, i })).filter(({ s }) => s.text.toLowerCase().includes(wanted.toLowerCase()))
          const open = hits.filter(({ s }) => !s.done)
          // Words that name more than one open step are ambiguous: say which, rather than guess.
          if (open.length > 1) return { ok: false, message: `"${wanted}" matches steps ${open.map(h => h.i + 1).join(', ')} of ${mission.id}; give the number.` }
          index = (open[0] ?? hits[0])?.i ?? -1
        }
        if (index < 0 || index >= mission.steps.length) return { ok: false, message: `"${wanted}" does not name a step of ${mission.id}.` }
      }
      if (index < 0) return { ok: false, message: `${mission.id} has no open step left.` }
      const step = mission.steps[index]!
      if (step.done) return { ok: false, message: `That step of ${mission.id} is already done.` }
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
      if (args.id !== undefined && args.id.trim() !== '') {
        const mission = findMission(store, args.id)
        return mission === undefined ? { ok: false, message: `There is no mission "${args.id}".` } : { ok: true, message: describe(mission, today) }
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
          lines.push(`- ${describe(m, today).split('\n')[0]} — ${p.done}/${p.total} steps${p.next === undefined ? '' : `, next: ${oneLine(p.next.text, 80)}`}`)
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
      mission.status = outcome
      mission.closedAt = Date.now()
      mission.updatedAt = Date.now()
      if (note !== '') mission.note = note
      saveStore(host.dir, store)
      const p = progress(mission)
      return { ok: true, message: `Closed ${mission.id} as ${outcome} (${p.done}/${p.total} steps done)${note === '' ? '' : `: ${note}`}.` }
    },
  }))
}
