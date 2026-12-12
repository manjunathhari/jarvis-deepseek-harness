/**
 * The weekly "what moved" line of the Quality loop (docs/quality-loop.md), read in Monday's
 * morning review after the missions part: mission steps done and missions finished, how the
 * eval moved (cases fixed and regressed against the run of a week ago), and skills Dan saved.
 * Built by code from the stores on disk, no model call. Each module that is off is left out.
 */

import { currentId, type EvalRun } from './eval.ts'
import type { MissionStore } from './missions.js'
import type { LoopSwitches } from './quality-loop.js'

export const WEEK_MS = 7 * 24 * 3_600_000
/** Monday, as Date.getDay() and the scheduler count it. */
export const WEEK_DAY = 1
/** At most this many case or skill names are read out; the rest are counted. */
export const MAX_NAMED = 3

export interface WeekInput {
  now: number
  loop: Pick<LoopSwitches, 'eval' | 'apprentice' | 'missions'>
  missions?: MissionStore
  /** Eval runs, any order. */
  runs?: EvalRun[]
  /** Saved skills with the time their file was written. */
  skills?: { name: string; at: number }[]
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** "case 14" for "c14-player-one-to-top": the number is what a person can hear. */
export function caseName(id: string): string {
  const m = /^c(\d+)/.exec(id)
  return m ? `case ${Number(m[1])}` : id
}

function named(items: string[]): string {
  const shown = items.slice(0, MAX_NAMED)
  const rest = items.length - shown.length
  const list = shown.length <= 1 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
  return rest > 0 ? `${list} and ${rest} more` : list
}

const passing = (p: boolean | 'human' | undefined): boolean => p === true || p === 'human'

/** Results of one run by current case id (a renamed case is met under its new id). */
function byCase(run: EvalRun): Map<string, boolean | 'human'> {
  const out = new Map<string, boolean | 'human'>()
  for (const r of run.results) if (r.status === 'completed') out.set(currentId(r.id), r.pass)
  return out
}

/** The eval line: the newest run against the newest one at least a week older (else the oldest of the week). */
export function evalLine(runs: EvalRun[], now: number): string | undefined {
  const sorted = [...runs].filter(r => r.at <= now).sort((a, b) => b.at - a.at)
  const latest = sorted[0]
  if (latest === undefined || latest.at < now - WEEK_MS) return undefined
  const before = sorted.find(r => r.at <= now - WEEK_MS) ?? sorted.at(-1)
  const score = `${latest.passed} of ${latest.results.length} cases pass the checks${latest.human > 0 ? ` (${latest.human} of them for you to read)` : ''}`
  if (before === undefined || before === latest) return `Eval: ${score}.`
  const was = byCase(before)
  const now_ = byCase(latest)
  const fixed = [...now_].filter(([id, p]) => passing(p) && was.get(id) === false).map(([id]) => caseName(id))
  const regressed = [...now_].filter(([id, p]) => p === false && passing(was.get(id))).map(([id]) => caseName(id))
  const parts = [`Eval: ${score}, against ${before.passed} a week ago`]
  if (fixed.length > 0) parts.push(`fixed: ${named(fixed)}`)
  parts.push(regressed.length > 0 ? `regressed: ${named(regressed)}` : 'nothing regressed')
  return `${parts.join('; ')}.`
}

/** The missions line: steps done and missions finished or started in the last week. */
export function missionsLine(store: MissionStore, now: number): string | undefined {
  const since = now - WEEK_MS
  const steps = store.missions.flatMap(m => m.steps).filter(s => s.done && (s.doneAt ?? 0) >= since).length
  const finished = store.missions.filter(m => m.status === 'done' && (m.closedAt ?? 0) >= since).length
  const started = store.missions.filter(m => m.createdAt >= since).length
  if (steps === 0 && finished === 0 && started === 0) return undefined
  const bits = [
    ...(steps > 0 ? [`${plural(steps, 'step')} done`] : []),
    ...(finished > 0 ? [`${plural(finished, 'mission')} finished`] : []),
    ...(started > 0 ? [`${plural(started, 'mission')} started`] : []),
  ]
  return `Missions: ${bits.join(', ')}.`
}

export function skillsLine(skills: { name: string; at: number }[], now: number): string | undefined {
  const fresh = skills.filter(s => s.at >= now - WEEK_MS).sort((a, b) => a.at - b.at).map(s => s.name.replace(/[-_]+/g, ' '))
  if (fresh.length === 0) return undefined
  return `${fresh.length === 1 ? 'One skill' : `${fresh.length} skills`} saved: ${named(fresh)}.`
}

/** The spoken lines, or [] when no module that is on has anything to read from. */
export function weekLines(input: WeekInput): string[] {
  const lines = [
    ...(input.loop.missions && input.missions ? [missionsLine(input.missions, input.now)] : []),
    ...(input.loop.eval && input.runs ? [evalLine(input.runs, input.now)] : []),
    ...(input.loop.apprentice && input.skills ? [skillsLine(input.skills, input.now)] : []),
  ].filter((l): l is string => l !== undefined)
  if (!input.loop.missions && !input.loop.eval && !input.loop.apprentice) return []
  if (lines.length === 0) return ['The week in the Quality loop: nothing moved.']
  return ['The week in the Quality loop.', ...lines]
}
