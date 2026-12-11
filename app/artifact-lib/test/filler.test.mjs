// Dan's filler rules (app/ui/filler.js): the threshold, Off, no filler once his words
// have begun, and never the same line twice in a row.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', '..', 'ui', 'filler.js'), 'utf8')
const window = {}
new Function('window', source)(window)
const F = window.DanFiller
const store = (o = {}) => ({ getItem: k => (k in o ? o[k] : null) })

test('the phrases: no "Certainly" or "Right", which sound like answers', () => {
  assert.deepEqual(F.PHRASES, ['One moment.', 'Let me see.', 'Just a second.'])
})

test('settings: the tone at 1.5 s by default; words, nothing, or 0 s by choice', () => {
  assert.deepEqual(F.settings(store()), { on: true, mode: 'tone', afterS: 1.5 })
  assert.deepEqual(F.settings(store({ 'dan.fillerAfter': '3' })), { on: true, mode: 'tone', afterS: 3 })
  assert.deepEqual(F.settings(store({ 'dan.waitSound': 'words' })), { on: true, mode: 'words', afterS: 1.5 })
  assert.deepEqual(F.settings(store({ 'dan.waitSound': 'off' })), { on: false, mode: 'off', afterS: 1.5 })
  assert.equal(F.settings(store({ 'dan.fillerAfter': '0' })).mode, 'off')
  assert.equal(F.settings(store({ 'dan.waitSound': 'junk' })).mode, 'tone')
  // The old lines switch no longer counts: the tone is everyone's default now.
  assert.equal(F.settings(store({ 'dan.fillers': 'off' })).mode, 'tone')
  assert.deepEqual(F.settings(store({ 'dan.fillerAfter': 'junk' })), { on: true, mode: 'tone', afterS: 1.5 })
})

test('threshold: counted from when the user stopped talking', () => {
  const s = F.settings(store())
  assert.equal(F.delayMs(s, 750), 750)
  assert.equal(F.delayMs(s, 0), 1500)
  assert.equal(F.delayMs(s, 2000), 0)
  assert.equal(F.delayMs(F.settings(store({ 'dan.waitSound': 'off' })), 750), null)
  assert.equal(F.delayMs(F.settings(store({ 'dan.fillerAfter': '0' })), 750), null)
})

test('cancel: no filler once the reply text has begun, while speaking, or when off', () => {
  const base = { on: true, awaitingReply: true, speaking: false, replyTextSeen: false }
  assert.equal(F.mayStart(base), true)
  assert.equal(F.mayStart({ ...base, replyTextSeen: true }), false)
  assert.equal(F.mayStart({ ...base, speaking: true }), false)
  assert.equal(F.mayStart({ ...base, awaitingReply: false }), false)
  assert.equal(F.mayStart({ ...base, on: false }), false)
})

test('rotation: never the same line twice in a row', () => {
  let last = -1
  for (let i = 0; i < 200; i++) {
    const k = F.pick([true, true, true], last)
    assert.notEqual(k, last)
    last = k
  }
  assert.equal(F.pick([false, false, false], -1), -1)
  assert.equal(F.pick([false, true, false], 1), 1, 'only one ready: that one')
  assert.equal(F.pick([true, true, false], 0, () => 0.99), 1)
})
