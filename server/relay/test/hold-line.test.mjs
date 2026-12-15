// Jeeves J-36 (15 Dec): Dan's holding line in long silent tool chains (hold-line.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HOLD_DEFAULTS, holdDue, holdPolicyFrom, holdSent } from '../src/hold-line.ts'
import { roundStats, roundsLine, turnLegs } from '../src/activity.ts'

const p = HOLD_DEFAULTS
const when = (over = {}) => ({ now: 10_000, received: 0, preRounds: 2, heard: false, cardWaiting: false, spoken: true, ...over })

test('setting: on unless JARVIS_HOLD_LINES says off', () => {
  assert.deepEqual(holdPolicyFrom(undefined), HOLD_DEFAULTS)
  assert.deepEqual(holdPolicyFrom('1'), HOLD_DEFAULTS)
  for (const off of ['0', 'off', 'OFF', ' false ', 'no']) assert.equal(holdPolicyFrom(off), null, off)
  assert.deepEqual(HOLD_DEFAULTS, { afterRounds: 2, afterMs: 8_000, everyMs: 25_000, max: 3 })
})

test('due after two silent rounds and 8 s, not before', () => {
  assert.equal(holdDue(p, { n: 0 }, when()), true)
  assert.equal(holdDue(p, { n: 0 }, when({ preRounds: 1 })), false, 'one round is not a chain')
  assert.equal(holdDue(p, { n: 0 }, when({ now: 7_999 })), false, 'the tone or filler covers the first seconds')
  assert.equal(holdDue(p, { n: 0 }, when({ preRounds: 7, now: 8_000 })), true)
})

test('never once Dan spoke, while a card waits, or for a typed request', () => {
  assert.equal(holdDue(p, { n: 0 }, when({ heard: true })), false)
  assert.equal(holdDue(p, { n: 0 }, when({ cardWaiting: true })), false)
  assert.equal(holdDue(p, { n: 0 }, when({ spoken: false })), false)
})

test('every 25 s at most, three in a request', () => {
  const s = { n: 0 }
  assert.equal(holdSent(s, 10_000), 1)
  assert.deepEqual(s, { n: 1, lastAt: 10_000, firstAt: 10_000 })
  assert.equal(holdDue(p, s, when({ now: 34_999 })), false)
  assert.equal(holdDue(p, s, when({ now: 35_000 })), true)
  assert.equal(holdSent(s, 35_000), 2)
  assert.equal(holdSent(s, 60_000), 3)
  assert.equal(s.firstAt, 10_000, 'the first line keeps its time')
  assert.equal(holdDue(p, s, when({ now: 999_000 })), false, 'three at most')
})

test('activity log: holds and the first one, from the request', () => {
  const legs = turnLegs(1_000, { steps: 3, frames: { rounds: 2, preRounds: 2 }, hold: { n: 2, lastAt: 40_000, firstAt: 11_000 } })
  assert.equal(legs.holds, 2)
  assert.equal(legs.holdMs, 10_000)
  const none = turnLegs(1_000, { steps: 1, frames: { rounds: 0, preRounds: 0 }, hold: { n: 0 } })
  assert.equal('holds' in none, false, 'no line, no field')
  assert.equal('holds' in turnLegs(1_000, { steps: 1 }), false)
})

test('rounds line: holding lines and the first sound in the two-or-more group', () => {
  const t = (first, pre, holdMs) => ({ firstTextMs: first, legs: { ask: 0, token: 0, textStep: 0, steps: pre + 1, rounds: pre, preRounds: pre, ...(holdMs === undefined ? {} : { holds: 1, holdMs }) } })
  const r = roundStats([t(2_000, 0), t(30_000, 3, 9_000), t(20_000, 2), t(40_000, 4, 8_500)])
  assert.equal(r.held, 2)
  assert.equal(r.firstSoundP50Ms, 9_000, 'min(first word, holding line) per turn: 9.0, 20.0, 8.5 s')
  assert.match(roundsLine(r), /A holding line played in 2 of the two-or-more turns; first sound from Dan there p50 9\.0 s\./)
  const quiet = roundStats([t(2_000, 0), t(20_000, 2)])
  assert.equal(quiet.held, 0)
  assert.doesNotMatch(roundsLine(quiet), /holding line/, 'no line before the feature has fired')
})
