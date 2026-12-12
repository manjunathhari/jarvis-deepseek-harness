// J-27: run_eval names the closest cases when a name matches none, and never picks one itself.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { noMatch } from '../src/eval.ts'

const IDS = ['c01-typo', 'c12-verify-page', 'c14-move-player-one-top', 'c13-make-the-weather-tile-twice-as']

test('a renamed case: the closest come first, by number and by words', () => {
  const t = noMatch('c14-move-the-player-tile-up', IDS)
  assert.match(t, /^No case matches "c14-move-the-player-tile-up"\. Closest: c14-move-player-one-top/)
  assert.match(t, /Other cases: /)
  assert.match(t, /Ask the user which one/)
  assert.match(noMatch('weather tile', IDS), /Closest: c13-make-the-weather-tile-twice-as/)
})

test('no likeness: every case is listed, capped at 30', () => {
  assert.match(noMatch('zzz', IDS), /Cases: c01-typo, c12-verify-page, c14-move-player-one-top, c13-make-the-weather-tile-twice-as\./)
  const many = Array.from({ length: 40 }, (_, i) => `c${String(i + 1).padStart(2, '0')}-x`)
  assert.match(noMatch('zzz', many), /and 10 more\./)
})

test('J-27 chooseCases: exact id wins, a unique start picks one, a shared start runs nothing', async () => {
  const { chooseCases } = await import('../src/eval.ts')
  const cases = ['c1-short', 'c10-a', 'c11-b', 'c14-move-player-one-top', 'c14-move-player-one-top-extra'].map(id => ({ id }))
  assert.deepEqual(chooseCases(cases, 'c1-short').chosen.map(c => c.id), ['c1-short'])
  assert.deepEqual(chooseCases(cases, 'C14-Move-Player-One-Top').chosen.map(c => c.id), ['c14-move-player-one-top'], 'exact id, not its longer twin')
  assert.deepEqual(chooseCases(cases, 'c10').chosen.map(c => c.id), ['c10-a'])
  const shared = chooseCases(cases, 'c1')
  assert.ok('error' in shared)
  assert.match(shared.error, /start of 5 cases: c1-short, c10-a, c11-b, .*Nothing was run\. Ask the user which one; run only the exact id they name\./)
  assert.match(chooseCases(cases, 'zzz').error, /^No case matches/)
  assert.equal(chooseCases(cases, '').chosen.length, 5)
})

test('J-27 limitRefusal: a count of cases is refused, with or without a name', async () => {
  const { limitRefusal } = await import('../src/eval.ts')
  assert.equal(limitRefusal({}), undefined)
  assert.equal(limitRefusal({ only: 'c06' }), undefined)
  assert.match(limitRefusal({ limit: 3 }), /does not pick cases by count.*Nothing was run\. Ask the user which case/)
  assert.match(limitRefusal({ only: 'c06', limit: 1 }), /Nothing was run/)
})
