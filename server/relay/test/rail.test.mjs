// The quick-access rail (docs/quick-rail.md): its frame, what a tap opens, and the error
// book's list of new classes it counts from.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ErrorBook } from '../src/errors.ts'
import { parseClientFrame } from '../src/protocol.ts'
import { railAddress, railFrame, railOpen } from '../src/rail.ts'

const sources = (over = {}) => ({
  board: () => 'https://jarvis-brain.tail1234.ts.net/jarvis-sightglass/',
  errors: () => 'https://jarvis-brain.tail1234.ts.net/jarvis-errors/panel',
  errorClasses: () => ['a1b2c3d4e5f6', '0123456789ab'],
  jeeves: () => ({ undecided: 3, briefArtifactId: 'art-abc123' }),
  ...over,
})

test('the rail frame carries the addresses, the new classes and the undecided count', () => {
  assert.deepEqual(railFrame(sources()), {
    v: 1, type: 'rail',
    board: 'https://jarvis-brain.tail1234.ts.net/jarvis-sightglass/',
    errors: 'https://jarvis-brain.tail1234.ts.net/jarvis-errors/panel',
    errorClasses: ['a1b2c3d4e5f6', '0123456789ab'],
    jeeves: { undecided: 3, brief: true },
  })
})

test('what is not served is left out, and a failing source counts as absent', () => {
  const f = railFrame(sources({ board: () => undefined, errors: () => { throw new Error('no web server') }, errorClasses: () => { throw new Error('book off') }, jeeves: () => undefined }))
  assert.deepEqual(f, { v: 1, type: 'rail', errorClasses: [] })
})

test('the frame never carries an address with odd characters, or odd class keys', () => {
  assert.equal(railAddress('javascript:alert(1)'), undefined)
  assert.equal(railAddress('https://x.ts.net/a b'), undefined)
  assert.equal(railAddress('https://x.ts.net/"><script>'), undefined)
  assert.equal(railAddress(`https://x.ts.net/${'a'.repeat(600)}`), undefined)
  assert.equal(railAddress('http://100.64.0.1:8080/jarvis-errors/panel'), 'http://100.64.0.1:8080/jarvis-errors/panel')
  const f = railFrame(sources({ errorClasses: () => ['GOOD?', 'abc', 'x'.repeat(40), ...Array.from({ length: 200 }, (_, i) => `k${i}`)] }))
  assert.equal(f.errorClasses[0], 'abc')
  assert.equal(f.errorClasses.length, 99)
})

test('the undecided count is a whole number from 0 to 999', () => {
  assert.equal(railFrame(sources({ jeeves: () => ({ undecided: -4 }) })).jeeves.undecided, 0)
  assert.equal(railFrame(sources({ jeeves: () => ({ undecided: 5000 }) })).jeeves.undecided, 999)
  assert.deepEqual(railFrame(sources({ jeeves: () => ({ undecided: 0 }) })).jeeves, { undecided: 0, brief: false })
})

const host = (over = {}) => {
  const calls = []
  return {
    calls,
    openRoom: async () => { calls.push('room'); return { ok: true, windowId: 'w-room1' } },
    showArtifact: async (id) => { calls.push(`art:${id}`); return 'w-brief1' },
    jeeves: () => ({ undecided: 2, briefArtifactId: 'art-brief' }),
    ...over,
  }
}

test('Morning Room opens the room and nothing else', async () => {
  const h = host()
  assert.deepEqual(await railOpen('morning', h), { v: 1, type: 'rail.opened', panel: 'morning', ok: true, windowId: 'w-room1' })
  assert.deepEqual(h.calls, ['room'])
})

test('Jeeves opens the latest brief artefact and nothing else', async () => {
  const h = host()
  assert.deepEqual(await railOpen('jeeves', h), { v: 1, type: 'rail.opened', panel: 'jeeves', ok: true, windowId: 'w-brief1' })
  assert.deepEqual(h.calls, ['art:art-brief'])
})

test('no brief, Jeeves off, or a room that fails: a plain answer, nothing opened', async () => {
  let h = host({ jeeves: () => ({ undecided: 0 }) })
  let r = await railOpen('jeeves', h)
  assert.equal(r.ok, false); assert.match(r.message, /not written a brief/); assert.deepEqual(h.calls, [])
  h = host({ jeeves: () => undefined })
  r = await railOpen('jeeves', h)
  assert.equal(r.ok, false); assert.match(r.message, /switched off/)
  h = host({ openRoom: async () => ({ ok: false, error: 'no device is connected' }) })
  r = await railOpen('morning', h)
  assert.equal(r.ok, false); assert.match(r.message, /did not open \(no device is connected\)/)
})

test('rail.open takes only morning and jeeves: the board and errors are never opened by the server', () => {
  assert.deepEqual(parseClientFrame('{"v":1,"type":"rail.open","panel":"morning"}'), { v: 1, type: 'rail.open', panel: 'morning' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"rail.open","panel":"jeeves"}'), { v: 1, type: 'rail.open', panel: 'jeeves' })
  for (const bad of ['{"v":1,"type":"rail.open","panel":"board"}', '{"v":1,"type":"rail.open","panel":"errors"}', '{"v":1,"type":"rail.open"}', '{"v":1,"type":"rail.open","panel":"morning","url":"https://x"}']) {
    assert.throws(() => parseClientFrame(bad), /invalid rail.open/)
  }
})

test('the book lists classes first seen in the last 14 days, newest first', () => {
  let now = Date.parse('2026-12-12T08:00:00Z')
  const b = new ErrorBook(mkdtempSync(join(tmpdir(), 'rail-')), { now: () => now })
  b.add([
    { id: 'old', at: now - 20 * 86_400_000, source: 'pc', severity: 'error', kind: 'panic', message: 'old fault' },
    { id: 'a', at: now - 3_600_000, source: 'pc', severity: 'error', kind: 'panic', message: 'first new fault' },
    { id: 'b', at: now - 60_000, source: 'phone', severity: 'warn', kind: 'link.offline', message: 'second new fault' },
    { id: 'b2', at: now - 30_000, source: 'phone', severity: 'warn', kind: 'link.offline', message: 'second new fault' },
  ])
  const keys = b.newClassKeys()
  assert.equal(keys.length, 2)
  assert.equal(keys[0], b.find({ kind: 'link.offline' })[0].key)
  assert.equal(keys[1], b.find({ kind: 'panic', words: 'first' })[0].key)
  assert.equal(b.newClassKeys(14, 1).length, 1)
})

test('the admin job rides on the rail frame, and a tap on Open answer opens it', async () => {
  const job = { id: 'aj-mj3k-1', state: 'answered', title: 'Wake test', files: ['2026-12-15-wake-test.md'], wokenAt: 1, startedAt: 2, endedAt: 3, steps: 14, lastTool: 'documents_find', answer: 'a.md' }
  const f = railFrame(sources({ admin: () => ({ job, waiting: 2 }) }))
  assert.deepEqual(f.admin, { id: 'aj-mj3k-1', state: 'answered', title: 'Wake test', wokenAt: 1, startedAt: 2, endedAt: 3, steps: 14, lastTool: 'documents_find', answer: 'a.md', waiting: 2 })
  assert.equal('files' in f.admin, false, 'request file names stay on the server')
  assert.equal(railFrame(sources({ admin: () => ({ waiting: 0 }) })).admin, undefined)
  assert.equal(railFrame(sources({ admin: () => { throw new Error('x') } })).admin, undefined)
  assert.deepEqual(parseClientFrame('{"v":1,"type":"rail.open","panel":"admin"}'), { v: 1, type: 'rail.open', panel: 'admin' })
  const host = { openRoom: async () => ({ ok: false }), showArtifact: async () => undefined, jeeves: () => undefined }
  assert.deepEqual(await railOpen('admin', host), { v: 1, type: 'rail.opened', panel: 'admin', ok: false, message: 'The admin monitor is off on this server.' })
  assert.deepEqual(await railOpen('admin', { ...host, adminAnswer: async () => ({ windowId: 'w-ans1' }) }), { v: 1, type: 'rail.opened', panel: 'admin', ok: true, windowId: 'w-ans1' })
  assert.deepEqual(await railOpen('admin', { ...host, adminAnswer: async () => ({ message: 'The admin has not written an answer yet.' }) }), { v: 1, type: 'rail.opened', panel: 'admin', ok: false, message: 'The admin has not written an answer yet.' })
})
