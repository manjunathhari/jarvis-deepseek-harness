// Outside Council 13 Dec: count Dan's tool rounds, before the first word and in all, and cap the silent ones.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FrameGate } from '../src/frame-gate.ts'
import { roundStats, roundsLine, turnLegs } from '../src/activity.ts'
import { roundsOf, roundsReport, runRounds, isAblation, sameCap, baseline } from '../src/eval.ts'
import { SpeakCap, installSpeakCap, isToolCallStart, speakAfterFrom } from '../src/speak-cap.ts'

test('frame gate: a step that calls tools is a round; before the first word only while silent', () => {
  const g = new FrameGate()
  g.start(1, 'a1', 5, 1)
  g.toolCall('a1', false)
  g.toolCall('a1', false) // a second call in the same step: one round
  assert.equal(g.rounds, 0, 'not a round until the attempt commits')
  g.end('a1', true)
  g.start(1, 'a2', 5, 2)
  g.toolCall('a2', false)
  g.end('a2', true)
  g.start(1, 'a3', 5, 3)
  g.toolCall('a3', true) // spoke in this step first
  g.end('a3', true)
  assert.equal(g.rounds, 3)
  assert.equal(g.preRounds, 2)
})

test('frame gate: an abandoned or failed attempt is no round; its committed retry is', () => {
  const g = new FrameGate()
  g.start(1, 'a1', 5, 1)
  g.toolCall('a1', false)
  g.end('a1', false) // abandoned / assistant/attempt
  g.start(1, 'a1b', 5, 1) // the retry answers in words only
  g.end('a1b', true)
  assert.equal(g.rounds, 0)
  g.start(1, 'a2', 5, 2)
  g.toolCall('a2', false)
  g.end('a2', false)
  g.start(1, 'a2b', 5, 2)
  g.toolCall('a2b', false)
  g.end('a2b', true)
  assert.equal(g.rounds, 1)
  assert.equal(g.preRounds, 1)
})

test('a tool call starts at its block start or, failing that, its first argument piece', () => {
  assert.equal(isToolCallStart({ type: 'block-start', blockType: 'tool-call' }), true)
  assert.equal(isToolCallStart({ type: 'tool-call-delta' }), true)
  assert.equal(isToolCallStart({ type: 'block-start', blockType: 'text' }), false)
  assert.equal(isToolCallStart({ type: 'text-delta' }), false)
})

test('frame gate: a stray attempt adds no round; a rebound drops the old turn\'s rounds; reset on handover', () => {
  const g = new FrameGate()
  g.start(1, 'old', 7, 1)
  g.toolCall('old', false)
  assert.equal(g.start(1, 'new', 8, 1), 'rebound')
  g.end('old', true)
  assert.equal(g.rounds, 0)
  g.toolCall('new', false)
  g.end('new', true)
  assert.equal(g.rounds, 1)
  g.resetRounds()
  assert.equal(g.rounds, 0)
  assert.equal(g.preRounds, 0)
})

test('turnLegs carries rounds when the frames are given', () => {
  const g = new FrameGate()
  g.start(1, 'a', 1, 1); g.toolCall('a', false); g.end('a', true)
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
  // A change of the live cap starts a fresh baseline.
  assert.equal(sameCap(was, 0), true, 'a run from before the cap had none')
  assert.equal(sameCap(was, 1), false)
  assert.equal(sameCap(now, undefined), true)
  const failedNow = { ...was, at: 3, results: [{ ...r('c02', 0, 0), pass: false }], speakAfter: 1 }
  assert.equal(baseline([was, failedNow], undefined, 0).get('c02'), true)
  assert.equal(baseline([was, failedNow], undefined, 1).get('c02'), false)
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
  assert.equal(c.nudge(3), false, 'not until the attempt commits')
  c.end('a1', true)
  assert.equal(c.nudge(3), true)
  c.start('a2', 3, 2)
  c.toolCall('a2'); c.end('a2', true)
  assert.equal(c.nudge(3), false, 'only once a turn')
  // A new turn starts afresh.
  c.start('b1', 4, 3)
  c.toolCall('b1'); c.end('b1', true)
  assert.equal(c.nudge(3), false, 'an old turn number')
  assert.equal(c.nudge(4), true)
})

test('speak cap: no note once Dan has spoken, nor before enough rounds, nor when off', () => {
  const c = new SpeakCap(2)
  c.start('a1', 1, 1)
  c.toolCall('a1'); c.end('a1', true)
  assert.equal(c.nudge(1), false, 'one round of two')
  c.start('a2', 1, 2)
  c.text('a2', 'Here is what I have so far.')
  c.toolCall('a2'); c.end('a2', true)
  assert.equal(c.nudge(1), false, 'he spoke')
  const blank = new SpeakCap(1)
  blank.start('x', 1, 1); blank.text('x', '  \n'); blank.toolCall('x'); blank.end('x', true)
  assert.equal(blank.nudge(1), true, 'blank text is not speaking')
  const off = new SpeakCap(0)
  off.start('y', 1, 1); off.toolCall('y'); off.end('y', true)
  assert.equal(off.nudge(1), false)
  const stray = new SpeakCap(1)
  stray.toolCall('unknown')
  assert.equal(stray.nudge(-1), false)
})

test('speak cap: an abandoned attempt is no round; a handover to a new request starts afresh', () => {
  const c = new SpeakCap(1)
  c.start('a1', 2, 1)
  c.toolCall('a1'); c.end('a1', false)
  assert.equal(c.nudge(2), false, 'the failed attempt does not count')
  c.start('a1b', 2, 1)
  c.toolCall('a1b'); c.end('a1b', true)
  c.newRequest()
  assert.equal(c.nudge(2), false, 'the old request\'s round is not the new one\'s')
  c.start('a2', 2, 2)
  c.toolCall('a2'); c.end('a2', true)
  assert.equal(c.nudge(2), true)
})

test('speak cap: a late frame of an old request\'s attempt does not speak or call for the new one', () => {
  const c = new SpeakCap(1)
  c.start('old', 2, 1)
  c.newRequest()
  c.text('old', 'late words')
  c.toolCall('old'); c.end('old', true)
  c.start('new', 2, 2)
  c.toolCall('new'); c.end('new', true)
  assert.equal(c.nudge(2), true, 'the old attempt neither spoke nor made a round for the new request')
})

test('speak cap installed: a steered step is decided on the new request, and the note comes once', async () => {
  const handlers = {}
  const ctx = { on(name, fn) { handlers[name] = fn } }
  const agent = {}
  let live = 'A'
  const steers = new Map([['m-steer', 'B']])
  const request = messages => (messages ?? []).map(m => steers.get(m.id)).find(x => x !== undefined) ?? live
  installSpeakCap(ctx, 1, () => ({ id: 'note' }), undefined, request)
  const frame = f => handlers['agent/assistant-stream']({ agent, frame: f })
  const preStep = async (turn, messages) => handlers['agent/pre-step']({ agent, turn, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  // Request A: one silent round.
  frame({ type: 'start', attemptId: 'a1', turn: 4, step: 1 })
  frame({ type: 'chunk', attemptId: 'a1', chunk: { type: 'block-start', blockType: 'tool-call' } })
  frame({ type: 'end', attemptId: 'a1', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  // The next step carries a steered message (B): no note from A's round.
  const steered = await preStep(4, [{ id: 'm-steer' }])
  assert.deepEqual(steered.messages.map(m => m.id), ['m-steer'])
  live = 'B' // the relay hands over on user/message
  frame({ type: 'start', attemptId: 'b1', turn: 4, step: 2 })
  frame({ type: 'chunk', attemptId: 'b1', chunk: { type: 'block-start', blockType: 'tool-call' } })
  frame({ type: 'end', attemptId: 'b1', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  const noted = await preStep(4, [])
  assert.deepEqual(noted.messages.map(m => m.id), ['note'], 'B\'s own silent round brings the note')
  frame({ type: 'start', attemptId: 'b2', turn: 4, step: 3 })
  frame({ type: 'chunk', attemptId: 'b2', chunk: { type: 'tool-call-delta' } })
  frame({ type: 'end', attemptId: 'b2', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  assert.deepEqual((await preStep(4, [])).messages, [], 'once per request')
})

test('frame gate: a stale attempt\'s held call is cleared when the turn moves on', () => {
  const g = new FrameGate()
  g.start(1, 'old', 7, 1)
  g.toolCall('old', false)
  g.start(1, 'new', 8, 1)
  g.end('old', true)
  assert.equal(g.rounds, 0)
})

test('frame gate: after a handover reset, an old attempt\'s late call is no round for the new request', () => {
  const g = new FrameGate()
  g.start(1, 'a', 4, 1)
  g.resetRounds()
  g.toolCall('a', false); g.end('a', true)
  assert.equal(g.rounds, 0)
  g.start(1, 'b', 4, 2)
  g.toolCall('b', false); g.end('b', true)
  assert.equal(g.rounds, 1)
})
