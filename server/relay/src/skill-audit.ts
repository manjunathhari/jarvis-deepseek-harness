/**
 * The skill-pool audit (Outside Council, OC-2026-W50-3).
 *
 * The paper that motivates this says self-distilled skills can contaminate a pool irreversibly
 * once it grows. This project's skills are human-approved and few, so the first question is not
 * "build a gate" but "is the disease here at all?" The audit runs a representative task set with
 * the full pool, then with each skill left out, and measures that skill's marginal contribution.
 *
 * This module is the plan and the arithmetic only: it does not run an agent, touch a skill file,
 * or delete anything. A runner supplies the outcomes; the chair decides what to prune.
 */

import { pairedSummary, type PairedResult } from './eval-stats.ts'

export interface SkillRef {
  name: string
  description?: string
}

export interface AuditTask {
  id: string
}

export interface AuditRunSpec {
  /** The skill left out; `null` is the full-pool baseline. */
  skill: string | null
  omit: readonly string[]
  tasks: readonly string[]
}

export interface AuditPlan {
  skills: string[]
  tasks: string[]
  runs: AuditRunSpec[]
  totalRuns: number
  note: string
}

export interface AuditOutcome {
  /** The skill left out; `null` is the full-pool baseline. */
  skill: string | null
  task: string
  pass: boolean
}

export type SkillVerdictKind = 'keep' | 'prune-candidate' | 'inconclusive' | 'more-data' | 'ceiling'

export interface SkillVerdict {
  skill: string
  /** Cases completed in both the full pool and the run without this skill. */
  n: number
  /** Full-pool pass rate minus the run without this skill. Positive means the skill helps. */
  marginal: number
  ci: readonly [number, number]
  p: number
  verdict: SkillVerdictKind
}

export interface AuditSummary {
  skills: SkillVerdict[]
  pruneCandidates: string[]
  /** Tasks whose full-pool runs disagreed with each other: left out of every comparison. */
  unstable: string[]
  recommendation: string
}

/** At least this many paired tasks before a skill can be called a prune candidate. */
export const MIN_PAIRED = 10
/** Three or more zero-marginal skills is the report's threshold for pruning and a cap. */
export const PRUNE_THRESHOLD = 3

/**
 * Plan the audit. The baseline is always first; then one run per skill with that skill omitted.
 * A large pool is sampled rather than hidden, and the note says so.
 */
export function planAudit(
  skills: readonly SkillRef[],
  tasks: readonly AuditTask[],
  options: { maxSkills?: number; maxTasks?: number } = {},
): AuditPlan {
  const maxSkills = options.maxSkills ?? 20
  const maxTasks = options.maxTasks ?? 40
  if (!Number.isInteger(maxSkills) || maxSkills < 1) throw new Error('maxSkills must be a positive integer')
  if (!Number.isInteger(maxTasks) || maxTasks < 1) throw new Error('maxTasks must be a positive integer')
  const names = [...new Set(skills.map(s => s.name.trim()).filter(n => n !== ''))].slice(0, maxSkills)
  const ids = [...new Set(tasks.map(t => t.id.trim()).filter(id => id !== ''))].slice(0, maxTasks)
  if (names.length === 0) throw new Error('no skills to audit')
  if (ids.length === 0) throw new Error('no tasks to audit')
  const runs: AuditRunSpec[] = [{ skill: null, omit: [], tasks: ids }]
  for (const name of names) runs.push({ skill: name, omit: [name], tasks: ids })
  const truncated: string[] = []
  if (skills.length > names.length) truncated.push(`${skills.length - names.length} more skills`)
  if (tasks.length > ids.length) truncated.push(`${tasks.length - ids.length} more tasks`)
  return {
    skills: names,
    tasks: ids,
    runs,
    totalRuns: runs.length * ids.length,
    note: `Run the full pool once, then each omission; compare per task, never aggregate across skills.`
      + (truncated.length > 0 ? ` Sampled: ${truncated.join(' and ')} left out to keep the audit bounded.` : ''),
  }
}

const percent = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`

/**
 * Turn the outcomes into a verdict per skill. Direction: `before` is the run without the skill,
 * `after` is the full pool, so a positive delta means the skill contributes.
 */
export function summariseAudit(plan: AuditPlan, outcomes: readonly AuditOutcome[]): AuditSummary {
  const full = new Map<string, boolean>()
  const unstable = new Set<string>()
  const without = new Map<string, Map<string, boolean>>()
  for (const o of outcomes) {
    if (o.skill === null) {
      // The full pool may be run more than once. A task whose full-pool runs disagree is a
      // flaky task: one flake in the shared baseline would otherwise tilt every skill's verdict.
      const was = full.get(o.task)
      if (was !== undefined && was !== o.pass) unstable.add(o.task)
      full.set(o.task, o.pass)
    } else {
      let byTask = without.get(o.skill)
      if (byTask === undefined) {
        byTask = new Map()
        without.set(o.skill, byTask)
      }
      byTask.set(o.task, o.pass)
    }
  }
  const verdicts: SkillVerdict[] = []
  for (const skill of plan.skills) {
    const omitted = without.get(skill) ?? new Map<string, boolean>()
    const pairs: PairedResult[] = []
    for (const task of plan.tasks) {
      const b = omitted.get(task)
      const a = full.get(task)
      if (b === undefined || a === undefined || unstable.has(task)) continue
      pairs.push({ id: task, before: b, after: a })
    }
    if (pairs.length === 0) {
      verdicts.push({ skill, n: 0, marginal: 0, ci: [0, 0], p: 1, verdict: 'more-data' })
      continue
    }
    const s = pairedSummary(pairs)
    // Ceiling: the full pool and the run without this skill passed every task. That cannot tell
    // "the skill does nothing" from "the tasks are too easy to need it" (the one-turn eval cases
    // were at ceiling on 13 Dec), so it is never a prune candidate.
    const ceiling = pairs.every(p => p.before && p.after)
    let verdict: SkillVerdictKind
    if (s.n < MIN_PAIRED) verdict = 'more-data'
    else if (ceiling) verdict = 'ceiling'
    else if (s.ci[1] <= 0) verdict = 'prune-candidate'
    // The bootstrap interval is narrow at small n; "keep" also needs the exact test to agree.
    else if (s.ci[0] > 0 && s.p < 0.05) verdict = 'keep'
    else verdict = 'inconclusive'
    verdicts.push({ skill, n: s.n, marginal: s.delta, ci: s.ci, p: s.p, verdict })
  }
  const pruneCandidates = verdicts.filter(v => v.verdict === 'prune-candidate').map(v => v.skill)
  let recommendation: string
  if (verdicts.length > 0 && verdicts.every(v => v.verdict === 'ceiling')) {
    recommendation = 'Every task passed with and without each skill, so these tasks cannot show what a skill adds: audit again with harder tasks (ones that need the skills) before pruning anything.'
  } else if (pruneCandidates.length >= PRUNE_THRESHOLD) {
    recommendation = `Prune ${pruneCandidates.join(', ')} and add a cap with retirement. Build the three-critic admission gate only if the pool still degrades as it grows.`
  } else if (pruneCandidates.length === 0 && verdicts.some(v => v.verdict === 'keep')) {
    recommendation = 'No contamination detected in this sample: keep the pool and revisit quarterly.'
  } else if (verdicts.some(v => v.verdict === 'more-data' || v.verdict === 'inconclusive')) {
    recommendation = 'Inconclusive: gather more paired tasks (at least 10 per skill) before pruning or gating.'
  } else {
    recommendation = `Only ${pruneCandidates.length} prune candidate${pruneCandidates.length === 1 ? '' : 's'}: not enough to justify a gate; keep the pool and re-audit next quarter.`
  }
  if (unstable.size > 0) recommendation += ` Left out as unstable (the full pool disagreed with itself): ${[...unstable].join(', ')}.`
  return { skills: verdicts, pruneCandidates, unstable: [...unstable], recommendation }
}

/** Plain text for the chair: one line per skill, then the recommendation. */
export function formatAudit(summary: AuditSummary): string {
  const lines = [`Skill audit: ${summary.skills.length} skill${summary.skills.length === 1 ? '' : 's'}.`]
  for (const v of summary.skills) {
    const range = `95% CI ${percent(v.ci[0])} to ${percent(v.ci[1])}`
    lines.push(`- ${v.skill}: ${v.verdict} — marginal ${percent(v.marginal)} points over ${v.n} paired tasks (${range}), McNemar p=${v.p < 0.001 ? '<0.001' : v.p.toFixed(2)}`)
  }
  lines.push(`Recommendation: ${summary.recommendation}`)
  return lines.join('\n')
}
