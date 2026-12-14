// The sleep words (app/ui/sleep.js): which sentences put Dan to sleep, and for how long.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const window = {}
new Function('window', readFileSync(join(here, '..', '..', 'ui', 'sleep.js'), 'utf8'))(window)
const S = window.DanSleep

test('the commands, alone or with Dan, please, now', () => {
  for (const t of ['sleep', 'Sleep.', 'go to sleep', 'Go to sleep, Dan.', 'Dan, go to sleep please', 'mute', 'Mute yourself', 'stop listening', 'Stop listening, please.', 'okay Dan sleep now', 'sleep now', 'go back to sleep', 'please stop listening'])
    assert.deepEqual(S.parse(t), { action: 'sleep' }, t)
})

test('a timed sleep: words or digits, minutes or hours', () => {
  const m = (t) => S.parse(t)?.minutes
  assert.equal(m('sleep for ten minutes'), 10)
  assert.equal(m('Go to sleep for 10 minutes.'), 10)
  assert.equal(m('mute for five minutes'), 5)
  assert.equal(m('sleep for a minute'), 1)
  assert.equal(m('sleep for twenty five minutes'), 25)
  assert.equal(m('stop listening for an hour'), 60)
  assert.equal(m('sleep for half an hour'), 30)
  assert.equal(m('sleep for 2 hours'), 120)
  assert.equal(m('Dan, sleep for an hour and a half please'), 90)
  assert.equal(m('sleep for a couple of minutes'), 2)
})

test('ordinary sentences and vague times go to Dan as usual', () => {
  for (const t of ["I couldn't sleep last night", 'how did you sleep', 'sleep is important', 'mute the TV', 'unmute', 'stop', 'sleep for a bit', 'sleep for 13 hours', 'sleep for ever', '', 'what does mute mean', 'go to sleep mode settings and tell me about them now please thank you very much'])
    assert.equal(S.parse(t), null, t)
})

test('the line under the orb, and the minutes Dan may send', () => {
  const fmt = (ms) => new Date(ms).toISOString().slice(11, 16)
  const since = Date.UTC(2026, 11, 14, 13, 50)
  assert.equal(S.asleepText({ since }, fmt), 'Asleep since 13:50. Tap the mic to wake me.')
  assert.equal(S.asleepText({ since, until: since + 600_000 }, fmt), 'Asleep since 13:50 until 14:00. Tap the mic to wake me.')
  assert.equal(S.asleepText({ since }, fmt, { phrase: true }), 'Asleep since 13:50. Say "wake up Dan" or tap the mic.')
  assert.equal(S.minutesOf(10), 10)
  for (const v of [0, 721, 2.5, '10', null, undefined]) assert.equal(S.minutesOf(v), undefined)
  assert.deepEqual(Object.keys(S.LINES), ['sleep', 'wake'])
})
