// J-26: where the first word goes, server clock only (activity.ts turnLegs / legStats / legsLine).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { legStats, legsLine, summarize, turnLegs } from '../src/activity.ts'
import { report, summarise } from '../src/performance.ts'

test('turnLegs measures from the relay receiving the request; missing legs are null', () => {
  assert.deepEqual(turnLegs(1000, { firstStart: 1200, firstChunk: 2900, textStart: 4000, steps: 2 }), { ask: 200, token: 1900, textStep: 3000, steps: 2 })
  assert.deepEqual(turnLegs(1000, { steps: 0 }), { ask: null, token: null, textStep: null, steps: 0 })
})

test('legStats splits the first word into our side, provider, tools and the last step', () => {
  const turns = [
    { firstTextMs: 5000, legs: { ask: 100, token: 1100, textStep: 3100, steps: 2 } }, // tools and earlier steps 3000, last step 1900
    { firstTextMs: 1500, legs: { ask: 200, token: 900, textStep: 200, steps: 1 } }, // no tools, last 1300
    { firstTextMs: 900 }, // older line: no legs, ignored
    { firstTextMs: null, legs: { ask: 300, token: null, textStep: null, steps: 1 } }, // no first word: only ask counts
  ]
  const s = Object.fromEntries(legStats(turns).map(x => [x.name, x]))
  assert.equal(s.ask.n, 3)
  assert.equal(s.token.n, 2)
  assert.equal(s.token.p95Ms, 1000)
  assert.equal(s.before.n, 2)
  assert.equal(s.before.p95Ms, 3000)
  assert.equal(s.last.n, 2)
  const line = legsLine(legStats(turns))
  assert.match(line, /Where the first word went/)
  assert.match(line, /provider/)
  assert.equal(legsLine(legStats([{ firstTextMs: 900 }])), undefined)
})

test('summaries carry the legs: dan_activity and performance', () => {
  const t = Date.now()
  const events = [
    { t, kind: 'turn', device: 'pc', via: 'voice', status: 'completed', firstTextMs: 5000, totalMs: 7000, legs: { ask: 100, token: 1100, textStep: 3100, steps: 2 } },
  ]
  const s = summarize(events.map((event, i) => ({ ref: `log:x#${i}`, event })), 24)
  assert.equal(s.legs.find(l => l.name === 'token').p50Ms, 1000)
  assert.deepEqual(s.slowTurns[0].legs, events[0].legs)
  const now = summarise(events, t - 1, t + 1)
  const before = summarise([], 0, 1)
  assert.match(report(now, before, 1), /Where the first word went .*model's first token \(provider\) 1000\/1000/)
})
