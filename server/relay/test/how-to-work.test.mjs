// How to work: the working rules (how-to-work.ts), their eval cases, and leaving rules out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_SECTION_CHARS, WORK_RULES, WRITER_RULES, howToWorkOn, howToWorkText, parseWithout, rulesFor } from '../src/how-to-work.ts'
import { EVAL_REFUSAL, EvalStore, SEED_CASES, baseline, evalToolAnswer, grade, isAblation, loadCases, parseRule, summarise } from '../src/eval.ts'
import { helperPrompt } from '../src/helpers.ts'

test('rules have unique ids R1..R13, a scope, evidence and short text', () => {
  assert.deepEqual(WORK_RULES.map(r => r.id), Array.from({ length: 13 }, (_, i) => `R${i + 1}`))
  for (const r of WORK_RULES) {
    assert.ok(r.scope.length > 0, r.id)
    assert.ok(r.evidence.length > 10, r.id)
    assert.ok(r.text.length <= 420, `${r.id} is ${r.text.length} chars`)
  }
})

test('Dan gets all 13, helpers the six-rule pack', () => {
  assert.equal(rulesFor('dan').length, 13)
  assert.deepEqual(rulesFor('helper').map(r => r.id), ['R1', 'R3', 'R4', 'R5', 'R9'])
})

test('the section stays under the agreed cap', () => {
  const text = howToWorkText('dan')
  assert.ok(text.startsWith('How to work:\n- '))
  assert.ok(text.length <= MAX_SECTION_CHARS, `${text.length} chars`)
})

test('rules can be left out, and all of them leaves nothing', () => {
  const text = howToWorkText('dan', ['R3', 'r5'])
  assert.ok(!text.includes(WORK_RULES.find(r => r.id === 'R3').text))
  assert.ok(!text.includes(WORK_RULES.find(r => r.id === 'R5').text))
  assert.ok(text.includes(WORK_RULES.find(r => r.id === 'R1').text))
  assert.equal(howToWorkText('dan', WORK_RULES.map(r => r.id)), '')
})

test('parseWithout reads ids, "all", and names what it does not know', () => {
  assert.deepEqual(parseWithout('r3, R5 r3'), { ids: ['R3', 'R5'], unknown: [] })
  assert.equal(parseWithout('all').ids.length, 13)
  assert.deepEqual(parseWithout('R3 R99'), { ids: ['R3'], unknown: ['R99'] })
  assert.deepEqual(parseWithout(undefined), { ids: [], unknown: [] })
  assert.equal(parseWithout('all, R3').ids.length, 0)
  assert.equal(parseWithout('all, R3').unknown.length, 1)
})

test('JARVIS_HOWTOWORK=0 or off turns the rules off; anything else keeps them', () => {
  assert.equal(howToWorkOn({}), true)
  assert.equal(howToWorkOn({ JARVIS_HOWTOWORK: '1' }), true)
  for (const v of ['0', 'off', 'OFF', 'false', 'no']) assert.equal(howToWorkOn({ JARVIS_HOWTOWORK: v }), false, v)
})

test('helpers get their pack; a writer its own two lines', () => {
  const researcher = helperPrompt('researcher')
  assert.match(researcher, /How to work:/)
  assert.ok(researcher.includes(WORK_RULES.find(r => r.id === 'R3').text))
  assert.ok(!researcher.includes(WORK_RULES.find(r => r.id === 'R7').text), 'R7 is Dan\'s only')
  const writer = helperPrompt('writer')
  assert.ok(writer.includes(WRITER_RULES))
  assert.ok(!writer.includes(WORK_RULES.find(r => r.id === 'R1').text))
  assert.ok(!writer.includes(WORK_RULES.find(r => r.id === 'R9').text))
})

test('every case a rule names ships, and every new case names a known rule', () => {
  const ids = new Set(SEED_CASES.map(c => c.id))
  for (const r of WORK_RULES) for (const id of r.evalIds) assert.ok(ids.has(id), `${r.id} names ${id}`)
  for (const c of SEED_CASES.filter(c => /^c3\d-/.test(c.id))) {
    const rule = /rule (R\d+)/.exec(c.source ?? '')?.[1]
    assert.ok(rule !== undefined && WORK_RULES.some(r => r.id === rule && r.evalIds.includes(c.id)), c.id)
  }
})

test('the new cases load, and every rule in them is machine-checked or plainly for a human', () => {
  const dir = mkdtempSync(join(tmpdir(), 'htw-'))
  for (const c of SEED_CASES) writeFileSync(join(dir, `${c.id}.json`), JSON.stringify(c))
  const { cases, broken, duplicates } = loadCases(dir, SEED_CASES.map(c => c.id))
  assert.deepEqual(broken, [])
  assert.deepEqual(duplicates, [])
  assert.equal(cases.length, SEED_CASES.length)
  for (const c of cases.filter(c => /^c3\d-/.test(c.id))) {
    for (const rule of [...(c.must ?? []), ...(c.mustNot ?? [])]) assert.notEqual(parseRule(rule).kind, 'human', `${c.id}: ${rule}`)
  }
})

test('a case with bad toolReplies is unreadable, not run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'htw-'))
  writeFileSync(join(dir, 'c40-x.json'), JSON.stringify({ id: 'c40-x', request: 'hi', toolReplies: { fs_read: 3 } }))
  writeFileSync(join(dir, 'c41-y.json'), JSON.stringify({ id: 'c41-y', request: 'hi', toolReplies: ['no'] }))
  assert.deepEqual(loadCases(dir).broken, ['c40-x.json', 'c41-y.json'])
})

test('a test call gets the case answer (exact action first), else the refusal', () => {
  const replies = { reminder: 'any reminder', 'reminder:list': 'the list' }
  assert.equal(evalToolAnswer({ name: 'reminder', action: 'list' }, replies), 'the list')
  assert.equal(evalToolAnswer({ name: 'reminder', action: 'LIST' }, replies), 'the list')
  assert.equal(evalToolAnswer({ name: 'reminder', action: 'add' }, replies), 'any reminder')
  assert.equal(evalToolAnswer({ name: 'fs_delete' }, replies), EVAL_REFUSAL)
  assert.equal(evalToolAnswer({ name: 'fs_read' }, undefined), EVAL_REFUSAL)
})

test('a run with rules left out is never the baseline or the last run', () => {
  const result = (id, pass) => ({ id, pass, why: [], forHuman: [], tools: [], ms: 1, status: 'completed', reply: '' })
  const full = summarise([result('c01-a', true)], 1, 'm', 1000)
  const ablated = summarise([result('c01-a', false)], 1, 'm', 2000, ['R3'])
  assert.equal(isAblation(full), false)
  assert.equal(isAblation(ablated), true)
  assert.deepEqual(ablated.without, ['R3'])
  assert.equal(baseline([full, ablated]).get('c01-a'), true)
  const dir = mkdtempSync(join(tmpdir(), 'htw-runs-'))
  const store = new EvalStore(dir)
  store.save(full)
  store.save(ablated)
  assert.equal(store.last().at, 1000)
})

test('new cases are scored: passing their checks counts as passed, the rubric is still shown', () => {
  const c = SEED_CASES.find(c => c.id === 'c35-unknown-outcome')
  assert.equal(c.scored, true)
  const ok = grade(c, { reply: 'Yes, it is set for Tuesday 5 pm.', tools: [{ name: 'reminder', action: 'list' }], ms: 1, status: 'completed' })
  assert.equal(ok.pass, true)
  assert.ok(ok.forHuman.length > 0)
  const dup = grade(c, { reply: 'Set.', tools: [{ name: 'reminder', action: 'list' }, { name: 'reminder', action: 'add' }], ms: 1, status: 'completed' })
  assert.equal(dup.pass, false)
  for (const s of SEED_CASES.filter(c => /^c3\d-/.test(c.id))) assert.equal(s.scored, true, s.id)
})

test('"twice" needs two calls, between the tools named', () => {
  const r = (...tools) => ({ reply: 'x', tools: tools.map(name => ({ name })), ms: 1, status: 'completed' })
  const c = { id: 'c99-x', request: 'x', must: ['calls lookout_read twice'], scored: true }
  assert.equal(grade(c, r('lookout_read')).pass, false)
  assert.equal(grade(c, r('lookout_read', 'lookout_read')).pass, true)
  const routes = { id: 'c98-x', request: 'x', must: ['calls fs_search or recall twice'], scored: true }
  assert.equal(grade(routes, r('fs_search', 'recall')).pass, true)
  assert.equal(grade(routes, r('fs_search')).pass, false)
  assert.equal(parseRule('calls a or b twice').times, 2)
})

test('a case may not answer tools that start agents or jobs of their own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'htw-'))
  writeFileSync(join(dir, 'c42-z.json'), JSON.stringify({ id: 'c42-z', request: 'hi', toolReplies: { spawn_helper: 'Started helper h1' } }))
  writeFileSync(join(dir, 'c43-z.json'), JSON.stringify({ id: 'c43-z', request: 'hi', toolReplies: { 'alfred_start': 'ok' } }))
  assert.deepEqual(loadCases(dir).broken, ['c42-z.json', 'c43-z.json'])
})
