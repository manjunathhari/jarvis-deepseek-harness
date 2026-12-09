// The link log: each device's links, how they ended, what goes into the error book, the panel.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ErrorBook } from '../src/errors.ts'
import { LinkLog, endOf, squeeze, duration, linksText, FLAP_DROPS } from '../src/links.ts'
import { panelData } from '../src/errors-panel.ts'

const T0 = Date.parse('2026-12-09T08:00:00Z')
const MIN = 60_000

function setup() {
  let now = T0 - 6 * 60 * MIN
  const clock = { now: () => now, set: (t) => { now = t }, add: (ms) => { now += ms } }
  const book = new ErrorBook(mkdtempSync(join(tmpdir(), 'links-')), { now: clock.now })
  const log = new LinkLog(book.path, { now: clock.now })
  return { clock, book, log }
}

test('how a link ended is read from the close the relay saw', () => {
  assert.deepEqual(endOf(4002, 'WebSocket protocol error: Connection reset without closing handshake'), { end: 'reset', detail: 'WebSocket protocol error: Connection reset without closing handshake' })
  assert.deepEqual(endOf(4002, ''), { end: 'reset' })
  assert.deepEqual(endOf(1000, 'closed by the device'), { end: 'closed' })
  assert.deepEqual(endOf(1001, 'going away'), { end: 'lost', detail: 'close code 1001: going away' })
  assert.deepEqual(endOf(1006, ''), { end: 'lost', detail: 'close code 1006' })
  assert.deepEqual(endOf(1006, '', 'silent'), { end: 'silent' })
  assert.deepEqual(endOf(4000, 'replaced by a newer connection', 'replaced'), { end: 'replaced' })
  assert.equal(endOf(4002, 'a\u0000b\nc').detail, 'a b c')
})

test('a drop goes into the book as info; a closed link does not', () => {
  const { clock, log } = setup()
  const a = log.up('phone', true)
  clock.add(2 * MIN + 20_000)
  const out = log.down(a, { end: 'reset', detail: 'Connection reset' })
  assert.equal(out.length, 1)
  assert.equal(out[0].severity, 'info')
  assert.equal(out[0].kind, 'link.dropped.reset')
  assert.equal(out[0].source, 'phone')
  assert.match(out[0].message, /phone's link dropped after 2 min: cut off/)
  const b = log.up('phone', true)
  assert.deepEqual(log.down(b, { end: 'closed' }), [])
  // Twice is once.
  assert.deepEqual(log.down(a, { end: 'reset' }), [])
})

test('a drop during a reply is a warning', () => {
  const { log } = setup()
  const out = log.down(log.up('mypc', false), { end: 'silent', midReply: true })
  assert.deepEqual(out.map(e => [e.kind, e.severity, e.source]), [['link.dropped.silent', 'info', 'pc'], ['link.dropped.reply', 'warn', 'pc']])
})

test('a device that keeps dropping is flagged once in a while', () => {
  const { clock, log } = setup()
  const kinds = []
  for (let i = 0; i < FLAP_DROPS + 3; i++) {
    const id = log.up('phone', true)
    clock.add(MIN)
    kinds.push(...log.down(id, { end: 'reset' }).map(e => e.kind))
  }
  assert.equal(kinds.filter(k => k === 'link.flapping').length, 1)
  clock.add(31 * MIN)
  for (let i = 0; i < FLAP_DROPS; i++) {
    const id = log.up('phone', true)
    clock.add(MIN)
    kinds.push(...log.down(id, { end: 'reset' }).map(e => e.kind))
  }
  assert.equal(kinds.filter(k => k === 'link.flapping').length, 2)
})

test("a device's day: online time, drops by ending, gaps, the strip", () => {
  const { clock, log } = setup()
  clock.set(T0 - 5 * 60 * MIN)
  const a = log.up('phone', true)
  clock.add(60 * MIN)
  log.down(a, { end: 'reset' })
  clock.add(30 * MIN) // gone 30 min
  const b = log.up('phone', true)
  clock.add(60 * MIN)
  log.down(b, { end: 'silent', midReply: true })
  clock.add(MIN)
  const c = log.up('phone', true)
  clock.add(60 * MIN)
  log.down(c, { end: 'closed' })
  clock.set(T0)
  const pc = log.up('mypc', false)
  clock.add(10 * MIN)
  const [first, second] = log.days(24)
  assert.equal(first.device, 'mypc')
  assert.equal(first.online, true)
  assert.equal(first.since, T0)
  assert.equal(first.onlineMs, 10 * MIN)
  assert.equal(second.device, 'phone')
  assert.equal(second.online, false)
  assert.equal(second.links, 3)
  assert.equal(second.drops, 2)
  assert.equal(second.midReply, 1)
  assert.equal(second.onlineMs, 180 * MIN)
  assert.deepEqual(second.ends.map(e => [e.end, e.count]), [['reset', 1], ['silent', 1]])
  // Not connected from the window's start (T0 - 24 h) until its first link (T0 - 5 h); now is T0 + 10 min.
  assert.equal(second.longestGapMs, (18 * 60 + 50) * MIN)
  assert.equal(second.segments.length, 3)
  assert.match(linksText(log.days(24), 24, clock.now()), /phone: offline since .*2 drops \(1 cut off.*; 1 nothing heard.*\), 1 while you were answering it, longest gap 18 h 50 min/)
  void pc
})

test('links left open by the previous run end as a restart, not a drop', () => {
  const { clock, book, log } = setup()
  log.up('phone', true)
  clock.add(5 * MIN)
  const again = new LinkLog(book.path, { now: clock.now })
  const [d] = again.days(24)
  assert.equal(d.online, false)
  assert.equal(d.drops, 0)
})

test('overlapping links of one device are one stretch; the strip is kept short', () => {
  const { clock, log } = setup()
  const a = log.up('phone', true)
  clock.add(MIN)
  const b = log.up('phone', true) // the new link before the old one is seen to close
  clock.add(10_000)
  log.down(a, { end: 'replaced' })
  clock.add(MIN)
  log.down(b, { end: 'closed' })
  const [d] = log.days(24)
  assert.equal(d.segments.length, 1)
  assert.equal(d.drops, 1)
  const many = Array.from({ length: 10 }, (_, i) => [i * 10, i * 10 + 5 + (i === 3 ? 4 : 0)])
  const s = squeeze(many, 4)
  assert.equal(s.length, 4)
  assert.equal(s[0][0], 0)
  assert.equal(s[3][1], 95)
})

test('the panel gets each device with its reply drops and network switches', () => {
  const { clock, book, log } = setup()
  clock.set(T0 - 30 * MIN)
  const id = log.up('phone', true)
  clock.add(10 * MIN)
  book.add(log.down(id, { end: 'reset', midReply: true }))
  book.add([{ source: 'phone', device: 'phone', severity: 'info', kind: 'net.switch', message: 'the phone moved from Wi-Fi to mobile data' }])
  clock.set(T0)
  const data = panelData(book, new URLSearchParams({ hours: '24' }), log)
  assert.equal(data.links.devices.length, 1)
  const d = data.links.devices[0]
  assert.equal(d.drops, 1)
  assert.equal(d.replyDrops.length, 1)
  assert.equal(d.switches, 1)
  assert.equal(d.ends[0].short, 'cut off by the network')
  assert.equal(panelData(book, new URLSearchParams({ hours: '24' })).links, undefined)
})

test('durations read well', () => {
  assert.equal(duration(40_000), '40 s')
  assert.equal(duration(140_000), '2 min')
  assert.equal(duration(125 * MIN), '2 h 5 min')
})

test('a replaced link does not count towards flapping; a clock step back gives no negative time', () => {
  const { clock, log } = setup()
  const kinds = []
  for (let i = 0; i < 10; i++) {
    const id = log.up('phone', true)
    clock.add(MIN)
    kinds.push(...log.down(id, { end: 'replaced' }).map(e => e.kind))
  }
  assert.ok(!kinds.includes('link.flapping'))
  const open = log.up('mypc', false)
  clock.add(-20 * MIN)
  const pc = log.days(24).find(d => d.device === 'mypc')
  assert.ok(pc.onlineMs >= 0)
  for (const [a, b] of pc.segments) assert.ok(a <= b)
  void open
})

test('old links are trimmed while the relay runs, not only at start', () => {
  const { clock, log, book } = setup()
  const id = log.up('phone', true)
  clock.add(MIN)
  log.down(id, { end: 'reset' })
  clock.add(15 * 24 * 60 * MIN)
  const id2 = log.up('phone', true)
  clock.add(MIN)
  log.down(id2, { end: 'reset' })
  assert.equal(log.days(336)[0].links, 1)
  void book
})
