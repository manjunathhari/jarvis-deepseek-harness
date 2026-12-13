// The skill-pool audit plan and arithmetic (OC-2026-W50-3): no agent, no files touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatAudit, planAudit, summariseAudit } from '../src/skill-audit.ts'

const tasks = n => Array.from({ length: n }, (_, i) => ({ id: `t${i}` }))
const skills = (...names) => names.map(name => ({ name }))

function outcomes({ baseline = 20, bySkill = {}, n = 20 }) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    out.push({ skill: null, task: `t${i}`, pass: i < baseline })
    for (const [skill, pass] of Object.entries(bySkill)) out.push({ skill, task: `t${i}`, pass: i < pass })
  }
  return out
}

test('the plan is a baseline plus one omission per skill, paired by task', () => {
  const plan = planAudit(skills('a', 'b', 'c'), tasks(20))
  assert.equal(plan.runs.length, 4)
  assert.equal(plan.totalRuns, 80)
  assert.equal(plan.runs[0].skill, null)
  assert.deepEqual(plan.runs[0].omit, [])
  assert.deepEqual(plan.runs[1].omit, ['a'])
  assert.deepEqual(plan.runs[1].tasks, plan.tasks)
  assert.match(plan.note, /compare per task/)
})

test('a large pool is sampled, and the note says so', () => {
  const plan = planAudit(skills(...Array.from({ length: 25 }, (_, i) => `s${i}`)), tasks(60), { maxSkills: 2, maxTasks: 5 })
  assert.equal(plan.skills.length, 2)
  assert.equal(plan.tasks.length, 5)
  assert.equal(plan.totalRuns, 15)
  assert.match(plan.note, /Sampled/)
})

test('a skill whose removal halves the pass rate is kept; three inert skills are prune candidates', () => {
  const plan = planAudit(skills('a', 'b', 'c', 'd'), tasks(20))
  // Two tasks fail with the full pool, so the tasks are not at ceiling.
  const summary = summariseAudit(plan, outcomes({ baseline: 18, bySkill: { a: 10, b: 18, c: 18, d: 18 } }))
  const by = Object.fromEntries(summary.skills.map(v => [v.skill, v]))
  assert.equal(by.a.verdict, 'keep')
  assert.ok(by.a.marginal >= 0.4)
  for (const name of ['b', 'c', 'd']) assert.equal(by[name].verdict, 'prune-candidate')
  assert.deepEqual(summary.pruneCandidates, ['b', 'c', 'd'])
  assert.match(summary.recommendation, /Prune b, c, d/)
})

test('a pool where every skill contributes is not contaminated', () => {
  const plan = planAudit(skills('a', 'b', 'c'), tasks(20))
  const summary = summariseAudit(plan, outcomes({ bySkill: { a: 10, b: 10, c: 10 } }))
  assert.equal(summary.pruneCandidates.length, 0)
  assert.match(summary.recommendation, /No contamination detected/)
})

test('fewer than ten paired tasks is more data, not a verdict', () => {
  const plan = planAudit(skills('a'), tasks(4))
  const summary = summariseAudit(plan, outcomes({ n: 4, baseline: 4, bySkill: { a: 2 } }))
  assert.equal(summary.skills[0].verdict, 'more-data')
  assert.match(summary.recommendation, /more paired tasks/)
})

test('one prune candidate is not enough to justify a gate', () => {
  const plan = planAudit(skills('a', 'b', 'c'), tasks(20))
  const summary = summariseAudit(plan, outcomes({ baseline: 18, bySkill: { a: 10, b: 10, c: 18 } }))
  assert.deepEqual(summary.pruneCandidates, ['c'])
  assert.match(summary.recommendation, /not enough to justify a gate/)
})

test('the text names every skill and the recommendation', () => {
  const plan = planAudit(skills('a', 'b'), tasks(20))
  const summary = summariseAudit(plan, outcomes({ bySkill: { a: 10, b: 10 } }))
  const text = formatAudit(summary)
  assert.match(text, /Skill audit: 2 skills/)
  assert.match(text, /- a: keep/)
  assert.match(text, /Recommendation:/)
})

test('tasks every run passes are a ceiling, never a reason to prune', () => {
  const plan = planAudit(skills('a', 'b', 'c', 'd'), tasks(20))
  const summary = summariseAudit(plan, outcomes({ bySkill: { a: 20, b: 20, c: 20, d: 20 } }))
  assert.ok(summary.skills.every(v => v.verdict === 'ceiling'))
  assert.deepEqual(summary.pruneCandidates, [])
  assert.match(summary.recommendation, /harder tasks/)
  // A skill whose omission does hurt is still seen at a full-pool ceiling.
  const mixed = summariseAudit(plan, outcomes({ bySkill: { a: 10, b: 20, c: 20, d: 20 } }))
  assert.equal(mixed.skills.find(v => v.skill === 'a').verdict, 'keep')
  assert.deepEqual(mixed.pruneCandidates, [])
})

test('a task the full pool fails only once is unstable and left out, not counted against every skill', () => {
  const plan = planAudit(skills('a', 'b', 'c'), tasks(20))
  const out = outcomes({ baseline: 18, bySkill: { a: 18, b: 18, c: 18 } })
  // Second full-pool run: t0 fails this time (a flake).
  for (let i = 0; i < 20; i += 1) out.push({ skill: null, task: `t${i}`, pass: i > 0 && i < 18 })
  const summary = summariseAudit(plan, out)
  assert.deepEqual(summary.unstable, ['t0'])
  assert.ok(summary.skills.every(v => v.n === 19))
  assert.match(summary.recommendation, /unstable.*t0/)
})

test('keep needs the exact test too, not only a narrow bootstrap interval', () => {
  // Five fixes in ten: the bootstrap interval leaves out zero but McNemar p = 0.0625.
  const plan = planAudit(skills('a'), tasks(10))
  const summary = summariseAudit(plan, outcomes({ n: 10, baseline: 10, bySkill: { a: 5 } }))
  assert.equal(summary.skills[0].verdict, 'inconclusive')
})
