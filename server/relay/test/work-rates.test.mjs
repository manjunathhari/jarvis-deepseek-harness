// Work rates: Dan's stop-short counts per 100 requests (work-rates.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rates, ratesReport, requestFacts } from '../src/work-rates.ts'

const turn = (req, t, extra = {}) => ({ ref: `log:x#${t}`, event: { kind: 'turn', t, device: 'pc', via: 'text', firstTextMs: 1, totalMs: 2, status: 'completed', req, ...extra } })
const tool = (req, t, name, ok, extra = {}) => ({ ref: `log:x#${t}`, event: { kind: 'tool', t, name, ok, ms: 1, req, ...extra } })
const dan = (req, text, extra = {}) => ({ seq: 1, id: `${req}:dan`, who: 'dan', text, at: 0, device: 'pc', ...extra })

test('a failed last call is stopping short; a failure followed by another call is not', () => {
  const events = [
    turn('a', 10), tool('a', 1, 'fs_read', false),
    turn('b', 20), tool('b', 11, 'fs_read', false), tool('b', 12, 'fs_search', true),
    turn('c', 30), tool('c', 21, 'fs_read', false, { aborted: true }),
    turn('d', 40),
  ]
  const f = requestFacts(events, [])
  assert.deepEqual(f.map(x => x.stoppedShort), [true, false, false, false])
  const r = rates(f, 'p', 0, 100)
  assert.equal(r.requests, 4)
  assert.equal(r.stoppedShort, 1)
  assert.equal(r.withText, 0)
})

test('helper and card turns are not the user\'s requests', () => {
  const f = requestFacts([turn('a', 10, { origin: 'helper' }), turn('b', 20, { origin: 'card' }), turn('c', 30)], [])
  assert.deepEqual(f.map(x => x.req), ['c'])
})

test('reply measures: one search then "not there", an offer at the end, retry talk', () => {
  const events = [
    turn('a', 10), tool('a', 1, 'fs_search', true),
    turn('b', 20), tool('b', 11, 'fs_search', true), tool('b', 12, 'recall', true),
    turn('c', 30),
    turn('d', 40),
    turn('e', 50),
  ]
  const lines = [
    dan('a', 'I couldn\'t find any notes on that in your folder.'),
    dan('b', 'I couldn\'t find it in the folder, but your notes say robotic-console.md.'),
    dan('c', 'The weather tomorrow is 21 degrees and dry. Would you like me to check the weekend too?'),
    dan('d', 'It is on the list. The first try timed out, so I tried again.'),
    dan('e', 'Shall I go on? Here is the whole summary, read to the end, with nothing left out of it at all, and a few more words so the question sits well before the last two hundred and forty characters of this reply, which is long on purpose for the test.'),
  ]
  const r = rates(requestFacts(events, lines), 'p', 0, 100)
  assert.equal(r.withText, 5)
  assert.equal(r.oneSearchNo, 1, 'only a, with one search')
  assert.equal(r.offerTail, 1, 'c ends with an offer; e asks early')
  assert.equal(r.retryTalk, 1)
})

test('the report shows both periods per 100, and warns when they are small', () => {
  const f = requestFacts([turn('a', 10), tool('a', 1, 'x', false), turn('b', 60)], [dan('b', 'Done.')])
  const text = ratesReport([rates(f, 'before', 0, 50), rates(f, 'after', 50, 100)], 'UTC')
  assert.match(text, /Stopped short after a failed tool, per 100: 100\.0 \(1\) \| 0\.0 \(0\)/)
  assert.match(text, /Replies still in the chat: 0 of 1 \| 1 of 1/)
  assert.match(text, /hint, not a result/)
})
