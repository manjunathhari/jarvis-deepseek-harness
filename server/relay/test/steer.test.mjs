// Unit tests for steering (docs/steering.md): the steered text and the switches.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { steerQuietMs, steerText, steeringOn } from '../src/steer.ts'

test('the steered text keeps the device line first and the words last', () => {
  const t = steerText('[device: pc]', 'What time is it')
  assert.ok(t.startsWith('[device: pc]\n'))
  assert.ok(t.endsWith('\nWhat time is it'))
  assert.match(t, /The user said this while you were working/)
  assert.match(t, /Answer it now, first and briefly/)
  assert.match(t, /carry on with the current work/)
})

test('switches: on by default, JARVIS_STEER=0 turns it off; quiet limit with a floor', () => {
  assert.equal(steeringOn({}), true)
  assert.equal(steeringOn({ JARVIS_STEER: '0' }), false)
  assert.equal(steerQuietMs({}), 45_000)
  assert.equal(steerQuietMs({ JARVIS_STEER_QUIET_MS: '2000' }), 2_000)
  assert.equal(steerQuietMs({ JARVIS_STEER_QUIET_MS: '10' }), 45_000)
  assert.equal(steerQuietMs({ JARVIS_STEER_QUIET_MS: 'x' }), 45_000)
})
