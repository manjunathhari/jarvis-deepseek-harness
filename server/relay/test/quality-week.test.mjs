import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WEEK_MS, caseName, evalLine, missionsLine, skillsLine, weekLines } from '../src/quality-week.ts'

const NOW = Date.parse('2026-12-14T02:00:00Z')
const DAY = 24 * 3_600_000
const res = (id, pass) => ({ id, pass, why: [], forHuman: [], tools: [], ms: 1, status: 'completed', reply: '' })
const run = (at, results) => ({ at, results, passed: results.filter(r => r.pass === true).length, failed: results.filter(r => r.pass === false).length, human: results.filter(r => r.pass === 'human').length, ms: 1 })
const on = { eval: true, apprentice: true, missions: true }

test('caseName speaks the number', () => {
  assert.equal(caseName('c14-player-one-to-top'), 'case 14')
  assert.equal(caseName('c06-top-story-tool'), 'case 6')
  assert.equal(caseName('odd'), 'odd')
})

test('evalLine: fixed and regressed against the run a week ago, renames followed', () => {
  const old = run(NOW - 8 * DAY, [res('c06-top-story', false), res('c11-verify-saved-claim', true), res('c12-verify-private-url', false)])
  const mid = run(NOW - 3 * DAY, [res('c06-top-story-tool', false)])
  const latest = run(NOW - DAY, [res('c06-top-story-tool', true), res('c11-verify-saved-claim', false), res('c12-verify-private-url', 'human')])
  assert.equal(evalLine([latest, old, mid], NOW), 'Eval: 1 of 3 cases pass the checks (1 of them for you to read), against 1 a week ago; fixed: case 6 and case 12; regressed: case 11.')
  // No run this week: nothing to say.
  assert.equal(evalLine([old], NOW), undefined)
  // Only one run: the score alone.
  assert.equal(evalLine([latest], NOW), 'Eval: 1 of 3 cases pass the checks (1 of them for you to read).')
  // Nothing regressed is said out loud.
  const same = run(NOW - DAY, [res('c11-verify-saved-claim', true)])
  assert.match(evalLine([same, old], NOW), /nothing regressed\.$/)
})

test('missionsLine counts the week only', () => {
  const store = { version: 1, missions: [
    { id: 'm1', title: 'a', why: '', status: 'active', createdAt: NOW - 30 * DAY, updatedAt: 1, steps: [{ text: 'x', done: true, doneAt: NOW - DAY }, { text: 'y', done: true, doneAt: NOW - 9 * DAY }, { text: 'z', done: false }] },
    { id: 'm2', title: 'b', why: '', status: 'done', createdAt: NOW - 2 * DAY, updatedAt: 1, closedAt: NOW - DAY, steps: [{ text: 'q', done: true, doneAt: NOW - DAY }] },
  ] }
  assert.equal(missionsLine(store, NOW), 'Missions: 2 steps done, 1 mission finished, 1 mission started.')
  assert.equal(missionsLine({ version: 1, missions: [] }, NOW), undefined)
})

test('skillsLine names this week\'s skills', () => {
  assert.equal(skillsLine([{ name: 'deploy-dan', at: NOW - DAY }, { name: 'old', at: NOW - WEEK_MS - 1 }], NOW), 'One skill saved: deploy dan.')
  assert.equal(skillsLine([{ name: 'a', at: NOW - 3 }, { name: 'b', at: NOW - 2 }, { name: 'c', at: NOW - 1 }, { name: 'd', at: NOW }], NOW), '4 skills saved: a, b and c and 1 more.')
  assert.equal(skillsLine([], NOW), undefined)
})

test('weekLines: a head line, a quiet week, and modules that are off are left out', () => {
  const runs = [run(NOW - DAY, [res('c01-x', true)])]
  assert.deepEqual(weekLines({ now: NOW, loop: on, runs, missions: { version: 1, missions: [] }, skills: [] }), ['The week in the Quality loop.', 'Eval: 1 of 1 cases pass the checks.'])
  assert.deepEqual(weekLines({ now: NOW, loop: on, runs: [], missions: { version: 1, missions: [] }, skills: [] }), ['The week in the Quality loop: nothing moved.'])
  assert.deepEqual(weekLines({ now: NOW, loop: { ...on, eval: false }, runs, skills: [] }), ['The week in the Quality loop: nothing moved.'])
  assert.deepEqual(weekLines({ now: NOW, loop: { eval: false, apprentice: false, missions: false }, runs }), [])
})
