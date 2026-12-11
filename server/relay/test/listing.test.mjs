// Listing mode (src/listing.ts): "take them all down without comment, read the list back
// only when they have finished".
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LIST_IDLE_MS, Listing, finishNow, readBackRequest, startsList } from '../src/listing.ts'

test('what starts a list, and what does not', () => {
  for (const t of ["I'm going to list some problems", 'let me list the bugs I found', 'I want to list a few things',
    'I have a list of issues for you', 'take these down', 'Dan, note this down', 'here are some problems with the orb',
    "okay I'm listing problems now"]) {
    assert.equal(startsList(t), true, t)
  }
  for (const t of ['I have some problems with the orb, it freezes', 'what is on my to-do list', 'list my reminders',
    'the problem is the fan', 'write me a list of ideas for dinner']) {
    assert.equal(startsList(t), false, t)
  }
})

test('items are noted silently, then read back in order on "that\'s all"', () => {
  const l = new Listing(() => 0)
  assert.deepEqual(l.step('pc', "I'm going to list some problems"), { kind: 'started' })
  assert.deepEqual(l.step('pc', 'the orb freezes when I drag it'), { kind: 'noted', count: 1 })
  assert.deepEqual(l.step('pc', 'the news tile is empty in the morning'), { kind: 'noted', count: 2 })
  assert.equal(l.step('phone', 'what time is it').kind, 'none', 'another device is not listing')
  assert.deepEqual(l.step('pc', "and the fan noise wakes Dan, that's all"),
    { kind: 'finished', items: ['the orb freezes when I drag it', 'the news tile is empty in the morning', 'and the fan noise wakes Dan'] })
  assert.equal(l.active('pc'), false)
  assert.equal(l.step('pc', 'what time is it').kind, 'none')
})

test('a first item in the opening sentence, and a list closed in one breath', () => {
  const l = new Listing(() => 0)
  assert.deepEqual(l.step('pc', "I'll list a few problems: first, the phone app drops the link"),
    { kind: 'started', first: 'the phone app drops the link' })
  assert.deepEqual(l.step('pc', "that's it"), { kind: 'finished', items: ['the phone app drops the link'] })
  for (const done of ['Done.', "I'm finished", 'read it back', 'end of list', 'nothing else', 'that is all']) {
    l.step('pc', 'take these down')
    l.step('pc', 'one thing')
    assert.equal(l.step('pc', done).kind, 'finished', done)
  }
})

test('"stop" ends the list and reads it back; an idle list is read back next time', () => {
  let now = 0
  const l = new Listing(() => now)
  l.step('pc', 'take these down')
  l.step('pc', 'the tone is too loud')
  assert.deepEqual(finishNow(l, 'pc'), { kind: 'finished', items: ['the tone is too loud'] })
  l.step('pc', 'take these down')
  l.step('pc', 'item one is here')
  now += LIST_IDLE_MS + 1
  assert.deepEqual(l.step('pc', 'what is the weather'), { kind: 'finished', items: ['item one is here'], rest: 'what is the weather' })
})

test('the read-back request numbers the items and asks for no comment', () => {
  const r = readBackRequest(['a', 'b'])
  assert.match(r, /1\. a\n2\. b$/)
  assert.match(r, /Do not comment on, solve or ask about any item/)
  assert.match(readBackRequest([]), /list is empty/)
})
