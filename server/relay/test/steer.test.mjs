// Unit tests for steering (docs/steering.md): where a steered message's words go, when its
// short answer is complete, and the switches.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answeredAtStepEnd, answering, steerQuietMs, steerText, steeringOn } from '../src/steer.ts'

const steer = (over = {}) => ({ requestId: 'r', messageId: 'm', text: 'hi', device: 'pc', received: 0, state: 'waiting', firstText: null, reply: '', ...over })

test('the steered text keeps the device line first and the words last', () => {
  const t = steerText('[device: pc]', 'What time is it')
  assert.ok(t.startsWith('[device: pc]\n'))
  assert.ok(t.endsWith('\nWhat time is it'))
  assert.match(t, /The user said this while you were working/)
  assert.match(t, /Answer it now, first and briefly/)
  assert.match(t, /carry on with the current work/)
})

test('words go to steers the model is answering, not to ones still waiting or done', () => {
  const a = steer({ requestId: 'a', state: 'answering' })
  const w = steer({ requestId: 'w' })
  const d = steer({ requestId: 'd', state: 'done' })
  assert.deepEqual(answering([a, w, d]).map(s => s.requestId), ['a'])
  assert.deepEqual(answering(undefined), [])
})

test('a step of only tool calls leaves the answer open; one with words completes it', () => {
  const a = steer({ state: 'answering' })
  assert.deepEqual(answeredAtStepEnd([a]), [])
  a.reply = '  '
  assert.deepEqual(answeredAtStepEnd([a]), [])
  a.reply = 'It is noon, sir.'
  assert.deepEqual(answeredAtStepEnd([a]), [a])
  assert.deepEqual(answeredAtStepEnd([steer({ reply: 'x' })]), [], 'a waiting steer has not been answered')
})

test('switches: on by default, JARVIS_STEER=0 turns it off; quiet limit with a floor', () => {
  assert.equal(steeringOn({}), true)
  assert.equal(steeringOn({ JARVIS_STEER: '0' }), false)
  assert.equal(steerQuietMs({}), 45_000)
  assert.equal(steerQuietMs({ JARVIS_STEER_QUIET_MS: '2000' }), 2_000)
  assert.equal(steerQuietMs({ JARVIS_STEER_QUIET_MS: '10' }), 45_000)
  assert.equal(steerQuietMs({ JARVIS_STEER_QUIET_MS: 'x' }), 45_000)
})
