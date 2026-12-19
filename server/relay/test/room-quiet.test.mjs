// Room quiet (src/room-quiet.ts): after Dan has judged spoken turns not for him, the relay
// stops sending them to him until he is called by name, typed to, or the device sleeps.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MarkStripper, QUIET_MARK, ROOM_MARK, ROOM_QUIET_IDLE_MS, RoomQuiet, addressesDan, isListenCommand, roomQuietSettings } from '../src/room-quiet.ts'

const stream = (pieces) => {
  const s = new MarkStripper()
  const out = pieces.map(p => s.push(p)).join('') + s.flush()
  return { out, marked: s.marked }
}

test('the tag is taken off the start of a reply, however it streams', () => {
  assert.deepEqual(stream(['[room] I can\'t make that out.']), { out: "I can't make that out.", marked: true })
  assert.deepEqual(stream(['[', 'ro', 'om]', ' ', 'Another stray word.']), { out: 'Another stray word.', marked: true })
  assert.deepEqual(stream(['\n[ROOM]Sorry?']), { out: 'Sorry?', marked: true })
})

test('a reply without the tag is untouched, and held text is never lost', () => {
  assert.deepEqual(stream(['The time is ', 'ten.']), { out: 'The time is ten.', marked: false })
  assert.deepEqual(stream(['[', 'note] here']), { out: '[note] here', marked: false })
  assert.deepEqual(stream(['[ro']), { out: '[ro', marked: false })   // the reply ended mid-tag
  assert.deepEqual(stream(['Done. [room] later']), { out: 'Done. [room] later', marked: false })
})

test('two tagged spoken replies in a row turn quiet on, once', () => {
  const q = new RoomQuiet()
  assert.equal(q.afterReply('pc', 'voice', true, 1), 'none')
  assert.equal(q.afterReply('pc', 'voice', true, 2), 'entered')
  assert.equal(q.quiet('pc', 3), true)
  assert.equal(q.quiet('phone', 3), false)   // per device
})

test('an untagged spoken reply or a typed turn resets the count', () => {
  const q = new RoomQuiet()
  q.afterReply('pc', 'voice', true, 1)
  q.afterReply('pc', 'voice', false, 2)
  assert.equal(q.afterReply('pc', 'voice', true, 3), 'none')
  q.afterReply('pc', 'text', true, 4)
  assert.equal(q.afterReply('pc', 'voice', true, 5), 'none')
  assert.equal(q.afterReply('pc', 'voice', true, 6), 'entered')
})

test('while quiet, room talk is dropped and counted', () => {
  const q = new RoomQuiet()
  q.afterReply('pc', 'voice', true, 1); q.afterReply('pc', 'voice', true, 2)
  assert.deepEqual(q.check('pc', 'and feminate', 'voice', 3), { kind: 'drop', dropped: 1 })
  assert.deepEqual(q.check('pc', 'no I told her already', 'voice', 4), { kind: 'drop', dropped: 2 })
})

test('the escapes: name, typing, sleep words, a card, listing', () => {
  const quietQ = () => { const q = new RoomQuiet(); q.afterReply('d', 'voice', true, 1); q.afterReply('d', 'voice', true, 2); return q }
  for (const [text, via, esc, why] of [
    ['Dan, what time is it', 'voice', {}, 'name'],
    ['hey dan', 'voice', {}, 'name'],
    ['what time is it', 'text', {}, 'typed'],
    ['go to sleep', 'voice', {}, 'listen words'],
    ['wake up', 'voice', {}, 'listen words'],
    ['yes', 'voice', { cardWaiting: true }, 'a card waiting'],
    ['the fan is loud', 'voice', { listing: true }, 'listing'],
  ]) {
    const q = quietQ()
    assert.deepEqual(q.check('d', text, via, 3, esc), { kind: 'woken', why }, text)
    assert.equal(q.quiet('d', 4), false, text)
    assert.deepEqual(q.check('d', 'stray', 'voice', 5), { kind: 'answer' }, text)
  }
})

test('quiet ends by itself after a quiet spell, and on end()', () => {
  const q = new RoomQuiet()
  q.afterReply('d', 'voice', true, 0); q.afterReply('d', 'voice', true, 0)
  q.check('d', 'mm', 'voice', 1_000)
  assert.equal(q.quiet('d', 1_000 + ROOM_QUIET_IDLE_MS - 1), true)
  assert.equal(q.quiet('d', 1_000 + ROOM_QUIET_IDLE_MS), false)
  q.afterReply('d', 'voice', true, 0); q.afterReply('d', 'voice', true, 0)
  q.check('d', 'mm', 'voice', 1)
  assert.deepEqual(q.end('d'), { wasQuiet: true, dropped: 1 })
  // After an end the count starts again from nothing.
  assert.equal(q.afterReply('d', 'voice', true, 2), 'none')
})

test('names and listen words', () => {
  assert.equal(addressesDan('Dan'), true)
  assert.equal(addressesDan('danger ahead'), false)
  assert.equal(addressesDan('abundant'), false)
  assert.equal(isListenCommand('stop listening'), true)
  assert.equal(isListenCommand('I had pasta'), false)
})

test('settings and marks', () => {
  assert.equal(roomQuietSettings({}).on, true)
  assert.equal(roomQuietSettings({ JARVIS_ROOM_QUIET: '0' }).on, false)
  assert.equal(roomQuietSettings({ JARVIS_ROOM_QUIET_AFTER: '3' }).after, 3)
  assert.equal(roomQuietSettings({ JARVIS_ROOM_QUIET_AFTER: '1' }).after, 2)   // never on one turn
  assert.equal(roomQuietSettings({ JARVIS_ROOM_QUIET_IDLE_MS: '5' }).idleMs, ROOM_QUIET_IDLE_MS)
  assert.doesNotMatch(QUIET_MARK, /[\p{L}\p{N}]/u)   // the apps say nothing for it
  assert.equal(ROOM_MARK, '[room]')
})
