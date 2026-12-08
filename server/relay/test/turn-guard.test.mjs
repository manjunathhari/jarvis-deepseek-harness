// Unit tests for the stuck-reply guard: "stop" from any device, a quiet reply giving way,
// and the watchdog's limit.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { guardSettings, isStopRequest, onRequestWhileBusy, overLimit } from '../src/turn-guard.ts'

const s = { staleMs: 300_000, limitMs: 900_000, graceMs: 15_000 }
const now = 1_000_000_000

test('stop words, said or typed, and nothing longer', () => {
  for (const t of ['stop', 'Stop.', 'STOP!', 'stop it', 'Dan, stop', 'jarvis stop now', 'cancel', 'cancel that please', 'never mind', 'nevermind', 'enough']) {
    assert.equal(isStopRequest(t), true, t)
  }
  for (const t of ['stop the music in the morning room', 'how do I cancel my subscription', 'Dan', '', "don't stop"]) {
    assert.equal(isStopRequest(t), false, t)
  }
})

test('a new request while Dan is busy: stop, give way, or wait', () => {
  const live = { lastActivity: now - 10_000, waitingOnUser: false }
  const quiet = { lastActivity: now - 301_000, waitingOnUser: false }
  assert.equal(onRequestWhileBusy('stop', live, s, now), 'stop')
  assert.equal(onRequestWhileBusy('what time is it', live, s, now), 'busy')
  assert.equal(onRequestWhileBusy('what time is it', quiet, s, now), 'replace')
  // Waiting on the user's approval card is not being stuck.
  assert.equal(onRequestWhileBusy('what time is it', { ...quiet, waitingOnUser: true }, s, now), 'busy')
  assert.equal(onRequestWhileBusy('stop', { ...quiet, waitingOnUser: true }, s, now), 'stop')
})

test('the watchdog stops a reply silent past the limit', () => {
  assert.equal(overLimit({ lastActivity: now - 899_000, waitingOnUser: false }, s, now), false)
  assert.equal(overLimit({ lastActivity: now - 901_000, waitingOnUser: false }, s, now), true)
  assert.equal(overLimit({ lastActivity: now - 901_000, waitingOnUser: true }, s, now), false)
})

test('settings from the environment, with safe defaults', () => {
  assert.deepEqual(guardSettings({}), { staleMs: 300_000, limitMs: 900_000, graceMs: 15_000 })
  assert.deepEqual(guardSettings({ JARVIS_TURN_STALE_MS: '4000', JARVIS_TURN_LIMIT_MS: 'nope', JARVIS_TURN_GRACE_MS: '5' }),
    { staleMs: 4_000, limitMs: 900_000, graceMs: 15_000 })
})
