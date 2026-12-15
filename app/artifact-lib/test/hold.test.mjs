// Dan's holding line on the device (app/ui/hold.js, Jeeves J-36): when one may play, and which.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const window = {}
new Function('window', readFileSync(join(here, '..', '..', 'ui', 'hold.js'), 'utf8'))(window)
const H = window.DanHold

const store = (v) => ({ getItem: (k) => (k === 'dan.holdLines' ? v : null) })
const ok = { on: true, awaitingReply: true, replyTextSeen: false, speaking: false, userTalking: false, lastSpeechAt: NaN, now: 100_000 }

test('on by default; off only when switched off', () => {
  assert.equal(H.settings(store(null)).on, true)
  assert.equal(H.settings(store('on')).on, true)
  assert.equal(H.settings(store('off')).on, false)
})

test('plays only while the user waits in silence on a spoken request', () => {
  assert.equal(H.mayPlay(ok), true)
  assert.equal(H.mayPlay({ ...ok, on: false }), false)
  assert.equal(H.mayPlay({ ...ok, awaitingReply: false }), false, 'a typed request, or Dan already spoke')
  assert.equal(H.mayPlay({ ...ok, replyTextSeen: true }), false, 'his answer has begun')
  assert.equal(H.mayPlay({ ...ok, speaking: true }), false, 'something is playing')
  assert.equal(H.mayPlay({ ...ok, userTalking: true }), false, 'never over the user')
  assert.equal(H.mayPlay({ ...ok, lastSpeechAt: 100_000 - 1_000 }), false, 'the user spoke a moment ago')
  assert.equal(H.mayPlay({ ...ok, lastSpeechAt: 100_000 - H.TALK_QUIET_MS }), true)
})

test('lines say only that work goes on: no result, no guess', () => {
  assert.equal(H.PHRASES.length, 3)
  for (const p of H.PHRASES) {
    assert.ok(p.split(/\s+/).length <= 7, `short: ${p}`)
    assert.doesNotMatch(p, /\b(found|done|ready|nothing|failed|success|answer|result|yes|no)\b/i, p)
  }
})

test('a different line for each hold in a request, wrapping round', () => {
  for (let start = 0; start < 3; start++) {
    const ks = [1, 2, 3].map(n => H.pick(n, start))
    assert.equal(new Set(ks).size, 3, `start ${start}: ${ks}`)
    assert.equal(ks[0], start)
    assert.equal(H.pick(4, start), ks[0])
  }
})
