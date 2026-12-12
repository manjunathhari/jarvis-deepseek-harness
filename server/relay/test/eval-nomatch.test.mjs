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
