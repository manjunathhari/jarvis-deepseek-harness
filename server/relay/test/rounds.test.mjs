// Outside Council 13 Dec: count Dan's tool rounds, before the first word and in all, and cap the silent ones.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FrameGate } from '../src/frame-gate.ts'
import { roundStats, roundsLine, turnLegs } from '../src/activity.ts'
import { roundsOf, roundsReport, runRounds, isAblation } from '../src/eval.ts'
import { SpeakCap, speakAfterFrom } from '../src/speak-cap.ts'

test('frame gate: a step that calls tools is a round; before the first word only while silent', () => {
  const g = new FrameGate()
  g.start(1, 'a1', 5, 1)
  g.toolCall('a1', false)
  g.toolCall('a1', false) // a second call in the same step: one round
  g.start(1, 'a2', 5, 2)
  g.toolCall('a2', false)
  g.start(1, 'a3', 5, 3)
  g.toolCall('a3', true) // spoke in this step first
  assert.equal(g.rounds, 3)
  assert.equal(g.preRounds, 2)
  g.start(1, 'a3b', 5, 3) // retry of step 3
  g.toolCall('a3b', true)
  assert.equal(g.rounds, 3)
})

test('frame gate: a stray attempt adds no round; a rebound drops the old turn\'s rounds; reset on handover', () => {
  const g = new FrameGate()
  g.start(1, 'old', 7, 1)
  g.toolCall('old', false)
  assert.equal(g.start(1, 'new', 8, 1), 'rebound')
  g.toolCall('old', false)
  assert.equal(g.rounds, 0)
  g.toolCall('new', false)
  assert.equal(g.rounds, 1)
  g.resetRounds()
  assert.equal(g.rounds, 0)
  assert.equal(g.preRounds, 0)
})

test('turnLegs carries rounds when the frames are given', () => {
  const g = new FrameGate()
  g.start(1, 'a', 1, 1); g.toolCall('a', false)
  assert.deepEqual(turnLegs(100, { firstStart: 150, steps: 2, frames: g }), { ask: 50, token: null, textStep: null, steps: 2, rounds: 1, preRounds: 1 })
  assert.equal(turnLegs(100, { steps: 0 }).rounds, undefined)
})

test('roundStats groups turns by rounds before the first word, ignoring old lines', () => {
  const legs = (rounds, preRounds) => ({ ask: 0, token: 0, textStep: 0, steps: 1, rounds, preRounds })
  const s = roundStats([
    { firstTextMs: 1000, legs: legs(0, 0) },
    { firstTextMs: 3000, legs: legs(2, 1) },
    { firstTextMs: 9000, legs: legs(3, 3) },
    { firstTextMs: 500, legs: { ask: 0, token: 0, textStep: 0, steps: 1 } },
    { firstTextMs: 700 },
  ])
  assert.equal(s.n, 3)
  assert.deepEqual(s.pre, { none: 1, one: 1, more: 1 })
  assert.deepEqual(s.firstWordP50Ms, { none: 1000, one: 3000, more: 9000 })
  assert.match(roundsLine(s), /two or more 1 \(9\.0 s\)/)
  assert.equal(roundStats([{ firstTextMs: 1 }]), undefined)
  assert.equal(roundsLine(undefined), undefined)
})

test('roundsOf: the eval counts rounds from the step messages', () => {
  const t = text => ({ type: 'text', text })
  const call = { type: 'tool-call' }
  assert.deepEqual(roundsOf([[call], [call], [t('Found it.')]]), { rounds: 2, preRounds: 2 })
  assert.deepEqual(roundsOf([[t('Checking the weather: '), call], [t('22 degrees.')]]), { rounds: 1, preRounds: 0 })
  assert.deepEqual(roundsOf([[call, t('late text')], [call], [t('done')]]), { rounds: 2, preRounds: 1 })
  assert.deepEqual(roundsOf([[t('  '), call], [t('ok')]]), { rounds: 1, preRounds: 1 })
  assert.deepEqual(roundsOf([[t('Just an answer.')]]), { rounds: 0, preRounds: 0 })
})

test('runRounds and roundsReport: totals, the 2+ cases, the last run, and a cap test kept apart', () => {
  const r = (id, rounds, preRounds, status = 'completed') => ({ id, pass: true, why: [], forHuman: [], tools: [], ms: 1, status, reply: 'x', rounds, preRounds })
  const now = { at: 2, results: [r('c01', 0, 0), r('c02', 3, 2), r('c03', 1, 1), r('c04', 5, 5, 'timed out')], passed: 3, failed: 0, human: 0, ms: 1, speakAfter: 0 }
  const was = { at: 1, results: [r('c02', 4, 4)], passed: 1, failed: 0, human: 0, ms: 1 }
  assert.deepEqual(runRounds(now), { cases: 3, total: 3, max: 2, over: ['c02'], rounds: 4 })
  assert.equal(roundsReport(now, was), 'Tool rounds (cap off): 4 in 3 test turns, 3 of them before the first word (most in one turn 2); two or more before speaking: c02. Last run: 4 before the first word in 1 turns.')
  assert.equal(runRounds({ ...now, results: [{ ...r('c01', 0, 0), rounds: undefined, preRounds: undefined }] }), undefined)
  assert.equal(isAblation({ ...now, capChose: true }), true)
  assert.equal(isAblation(now), false)
})

test('speak cap: off by default; JARVIS_SPEAK_AFTER_ROUNDS takes 1..10', () => {
  assert.equal(speakAfterFrom(undefined), 0)
  assert.equal(speakAfterFrom(''), 0)
  assert.equal(speakAfterFrom('1'), 1)
  assert.equal(speakAfterFrom(' 2 '), 2)
  assert.equal(speakAfterFrom('0'), 0)
  assert.equal(speakAfterFrom('1.5'), 0)
  assert.equal(speakAfterFrom('99'), 0)
})

test('speak cap: after one silent round the next step gets the note, once a turn', () => {
  const c = new SpeakCap(1)
  c.start('a1', 3, 1)
  assert.equal(c.nudge(3), false, 'no round yet')
  c.toolCall('a1')
  assert.equal(c.nudge(3), true)
  c.start('a2', 3, 2)
  c.toolCall('a2')
  assert.equal(c.nudge(3), false, 'only once a turn')
  // A new turn starts afresh.
  c.start('b1', 4, 3)
  c.toolCall('b1')
  assert.equal(c.nudge(3), false, 'an old turn number')
  assert.equal(c.nudge(4), true)
})

test('speak cap: no note once Dan has spoken, nor before enough rounds, nor when off', () => {
  const c = new SpeakCap(2)
  c.start('a1', 1, 1)
  c.toolCall('a1')
  assert.equal(c.nudge(1), false, 'one round of two')
  c.start('a2', 1, 2)
  c.text('a2', 'Here is what I have so far.')
  c.toolCall('a2')
  assert.equal(c.nudge(1), false, 'he spoke')
  const blank = new SpeakCap(1)
  blank.start('x', 1, 1); blank.text('x', '  \n'); blank.toolCall('x')
  assert.equal(blank.nudge(1), true, 'blank text is not speaking')
  const off = new SpeakCap(0)
  off.start('y', 1, 1); off.toolCall('y')
  assert.equal(off.nudge(1), false)
  const stray = new SpeakCap(1)
  stray.toolCall('unknown')
  assert.equal(stray.nudge(-1), false)
})
