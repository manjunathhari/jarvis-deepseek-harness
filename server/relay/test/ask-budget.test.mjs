// J-31 (Jeeves's brief of 13 Dec 2026): jeeves_ask has a stated budget and a labelled partial answer.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ASK_BUDGET_MS, ASK_WRAP_MS, WRAP_NOTE, partialAnswer, stepLine, withAskClock } from '../src/ask-budget.ts'

test('the wrap-up comes well inside the budget', () => {
  assert.ok(ASK_WRAP_MS < ASK_BUDGET_MS - 20_000)
  assert.equal(ASK_BUDGET_MS, 120_000)
})

test('a tool under the clock runs and is noted, and after the wrap-up time it does not run', async () => {
  let t = 0
  let ran = 0
  const tool = { name: 'lookout_search', execute: async () => { ran++; return { ok: true, message: 'results' } } }
  const trail = { steps: [] }
  const clocked = withAskClock(tool, 0, trail, () => t)
  assert.equal((await clocked.execute({ query: 'new voice models' })).ok, true)
  t = ASK_WRAP_MS
  const late = await clocked.execute({ query: 'more' })
  assert.deepEqual(late, { ok: false, message: WRAP_NOTE })
  assert.equal(ran, 1)
  assert.deepEqual(trail.steps, ['lookout_search "new voice models"'])
  assert.equal(clocked.name, 'lookout_search')
})

test('steps say what was looked at, and mark failures', () => {
  assert.equal(stepLine('lookout_read', { url: 'https://arxiv.org/abs/1' }, true), 'lookout_read https://arxiv.org/abs/1')
  assert.equal(stepLine('alfred_ask', { question: 'how does x work?' }, false), 'alfred_ask "how does x work?" (failed)')
  assert.equal(stepLine('dan_activity', {}, true), 'dan_activity')
})

test('a partial answer is labelled partial and says what is still open', () => {
  const p = partialAnswer('what new tools from research?', { steps: ['lookout_search "agent tools"', 'lookout_read https://a.example'] }, 'Two candidates so far: X and Y.')
  assert.match(p, /^PARTIAL ANSWER: Jeeves stopped at his 120-second limit\. This is not a finished view/)
  assert.match(p, /do not quote it later as Jeeves's answer/)
  assert.match(p, /- lookout_read https:\/\/a\.example/)
  assert.match(p, /His notes so far: Two candidates so far/)
  assert.match(p, /Still open: a full answer to "what new tools from research\?"/)
})

test('nothing read and nothing written is no partial answer at all', () => {
  assert.equal(partialAnswer('q', { steps: [] }, '  '), undefined)
  assert.match(partialAnswer('q', { steps: [] }, 'a note'), /What he looked at:\nnothing yet/)
})

test('a stop for money is labelled partial too, with its reason', () => {
  const p = partialAnswer('q', { steps: ['lookout_search "x"'] }, '', 120_000, 'over the day\'s budget')
  assert.match(p, /^PARTIAL ANSWER: Jeeves stopped early \(over the day's budget\)/)
})
