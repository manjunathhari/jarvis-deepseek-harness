// The paired statistics behind OC-2026-W50-2: no model, no session, no disk.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatPaired, mcnemarExact, mdeFor, pairedResults, pairedSummary, pairsFor,
} from '../src/eval-stats.ts'

test('McNemar exact: five discordant one way is p=0.0625, not "better"', () => {
  assert.equal(mcnemarExact(0, 0), 1)
  assert.ok(Math.abs(mcnemarExact(0, 5) - 0.0625) < 1e-12)
  assert.ok(Math.abs(mcnemarExact(5, 0) - 0.0625) < 1e-12)
  assert.ok(Math.abs(mcnemarExact(0, 6) - 0.03125) < 1e-12)
  assert.equal(mcnemarExact(3, 3), 1)
})

test('a 5-point target costs about 1,570 pairs at worst-case discordance', () => {
  assert.equal(pairsFor(0.05), 1570)
  assert.equal(pairsFor(0.10), 393)
  assert.equal(pairsFor(0.05, 0.2), 628)
  assert.ok(Math.abs(mdeFor(20) - 0.4429) < 0.001)
  assert.ok(Math.abs(mdeFor(1570) - 0.05) < 0.001)
  assert.equal(mdeFor(0), 1)
})

test('only cases completed in both runs with a deterministic verdict are paired', () => {
  const before = {
    results: [
      { id: 'a', pass: false, status: 'completed' },
      { id: 'b', pass: true, status: 'completed' },
      { id: 'c', pass: 'human', status: 'completed' },
      { id: 'd', pass: true, status: 'timeout' },
    ],
  }
  const now = {
    results: [
      { id: 'a', pass: true, status: 'completed' },
      { id: 'b', pass: true, status: 'completed' },
      { id: 'c', pass: true, status: 'completed' },
      { id: 'd', pass: true, status: 'completed' },
      { id: 'e', pass: true, status: 'completed' },
    ],
  }
  assert.deepEqual(pairedResults(now, before).map(p => p.id), ['a', 'b'])
  assert.deepEqual(pairedResults(now, undefined), [])
})

test('five fixes and five passes are +50 points with a wide interval, not proof', () => {
  const pairs = Array.from({ length: 10 }, (_, i) => ({
    id: `c${i}`,
    before: i >= 5,
    after: true,
  }))
  const s = pairedSummary(pairs)
  assert.equal(s.n, 10)
  assert.equal(s.fixed, 5)
  assert.equal(s.regressed, 0)
  assert.equal(s.delta, 0.5)
  assert.ok(Math.abs(s.p - 0.0625) < 1e-9)
  assert.ok(s.ci[0] > 0.1)
  assert.ok(s.ci[0] <= s.delta && s.delta <= s.ci[1])
  assert.equal(s.mdeWorst, mdeFor(10, 0.5))
})

test('the interval is reproducible, because the seed comes from the data', () => {
  const pairs = Array.from({ length: 12 }, (_, i) => ({
    id: `c${i}`,
    before: i % 3 === 0,
    after: i % 4 === 0,
  }))
  assert.deepEqual(pairedSummary(pairs), pairedSummary(pairs))
})

test('the text states the comparison, the interval and the target', () => {
  const pairs = Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, before: i < 9, after: i < 12 }))
  const line = formatPaired(pairedSummary(pairs))
  assert.match(line, /Paired with the last run/)
  assert.match(line, /95% CI/)
  assert.match(line, /McNemar p=/)
  assert.match(line, /5-point target needs about 1570/)
})

test('when the interval and the exact test disagree, the line says to trust the test', () => {
  const pairs = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, before: i >= 5, after: true }))
  assert.match(formatPaired(pairedSummary(pairs)), /treat it as not shown/)
  const clear = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, before: i >= 15, after: true }))
  assert.doesNotMatch(formatPaired(pairedSummary(clear)), /treat it as not shown/)
})
