// Unit tests for the device line: Dan is told which device each request comes from.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseClientFrame, parseScreen } from '../src/protocol.ts'
import { deviceLine } from '../src/place.ts'

test('a say frame keeps a valid screen and drops a bad one', () => {
  const ok = parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r1', text: 'hi', screen: { width: 412, height: 915, orientation: 'portrait' } }))
  assert.deepEqual(ok.screen, { width: 412, height: 915, orientation: 'portrait' })
  const bad = parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r2', text: 'hi', screen: { width: -1, height: 'x' } }))
  assert.equal(bad.screen, undefined)
})

test('orientation is worked out from the size when missing or odd', () => {
  assert.equal(parseScreen({ width: 915, height: 412 })?.orientation, 'landscape')
  assert.equal(parseScreen({ width: 412, height: 915, orientation: 'sideways' })?.orientation, 'portrait')
  assert.equal(parseScreen({ width: 412.5, height: 915 }), undefined)
})

test('the device line names the device and, when known, the screen', () => {
  assert.equal(deviceLine(false), '[device: pc]')
  assert.equal(deviceLine(true, { width: 412, height: 915, orientation: 'portrait' }), '[device: phone, portrait 412x915]')
})

test('clock and place reach the device line; odd values are dropped', () => {
  const f = parseClientFrame(JSON.stringify({
    v: 1, type: 'say', requestId: 'r3', text: 'hi',
    clock: { local: '2026-12-06 07:30', tz: 'Asia/Kolkata' },
    where: { mode: 'city', lat: 12.97, lon: 77.59 },
  }))
  assert.deepEqual(f.clock, { local: '2026-12-06 07:30', tz: 'Asia/Kolkata' })
  assert.equal(deviceLine(true, undefined, f.clock, f.where), '[device: phone, local: 2026-12-06 07:30, tz: Asia/Kolkata, loc: Bengaluru, IN (approx)]')
  const bad = parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r4', text: 'hi', clock: { local: 'soon', tz: '../etc' }, where: { mode: 'city', lat: 99, lon: 0 } }))
  assert.equal(bad.clock, undefined)
  assert.equal(bad.where, undefined)
})

test('location off still sends the time, with loc: unknown', () => {
  const clock = { local: '2026-12-06 21:05', tz: 'Europe/London' }
  assert.equal(deviceLine(false, undefined, clock, { mode: 'off' }), '[device: pc, local: 2026-12-06 21:05, tz: Europe/London, loc: unknown]')
  assert.equal(deviceLine(false, undefined, clock, { mode: 'set', city: 'Mysuru [x]' }), '[device: pc, local: 2026-12-06 21:05, tz: Europe/London, loc: Mysuru  x (set by the user)]')
})

test('helper.cancel takes a helper id or all, nothing else', () => {
  assert.deepEqual(parseClientFrame('{"v":1,"type":"helper.cancel","helperId":"h3"}'), { v: 1, type: 'helper.cancel', helperId: 'h3' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"helper.cancel","helperId":"all"}'), { v: 1, type: 'helper.cancel', helperId: 'all' })
  assert.throws(() => parseClientFrame('{"v":1,"type":"helper.cancel","helperId":"../x"}'), /invalid helper.cancel/)
  assert.throws(() => parseClientFrame('{"v":1,"type":"helper.cancel"}'), /invalid helper.cancel/)
})

test('errors.report entries are checked like the gate does', () => {
  const ok = parseClientFrame(JSON.stringify({ v: 1, type: 'errors.report', entries: [{ id: 'e1', at: 1796750806000, severity: 'fatal', kind: 'panic', message: 'index out of bounds', detail: 'src/room.rs:12', version: '0.1.0' }] }))
  assert.equal(ok.type, 'errors.report')
  assert.equal(ok.entries[0].kind, 'panic')
  for (const entries of [[], [{ id: 'e1', at: 1, severity: 'panic', kind: 'x', message: 'm' }], [{ id: 'e1', at: 1, severity: 'error', kind: 'Bad Kind', message: 'm' }], [{ id: 'e1', at: 1, severity: 'error', kind: 'x', message: ' ' }], [{ id: 'e1', at: 1, severity: 'error', kind: 'x', message: 'm'.repeat(401) }], Array.from({ length: 21 }, (_, i) => ({ id: `e${i}`, at: 1, severity: 'error', kind: 'x', message: 'm' }))]) {
    assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'errors.report', entries })))
  }
})

test('reminders.set: only the four settings, checked', () => {
  assert.deepEqual(parseClientFrame('{"v":1,"type":"reminders.set","quietStart":"23:00","quietEnd":"7:00","device":"phone","mode":"show"}'),
    { v: 1, type: 'reminders.set', quietStart: '23:00', quietEnd: '7:00', device: 'phone', mode: 'show' })
  for (const bad of ['{"v":1,"type":"reminders.set","quietStart":"24:00"}', '{"v":1,"type":"reminders.set","mode":"loud"}', '{"v":1,"type":"reminders.set","x":1}']) {
    assert.throws(() => parseClientFrame(bad), /invalid reminders.set/)
  }
})

test('tray.do: only the listed actions, ids and fields', () => {
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"get"}'), { v: 1, type: 'tray.do', action: 'get' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"open","conversationId":"c-20261211-ab12cd34"}'),
    { v: 1, type: 'tray.do', action: 'open', conversationId: 'c-20261211-ab12cd34' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"delete","artifactId":"art-0123456789ab"}'),
    { v: 1, type: 'tray.do', action: 'delete', artifactId: 'art-0123456789ab' })
  // Dan's kept notes are in the tray too (notes.ts).
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"show","artifactId":"note-0123456789ab"}'),
    { v: 1, type: 'tray.do', action: 'show', artifactId: 'note-0123456789ab' })
  for (const bad of [
    '{"v":1,"type":"tray.do","action":"show","artifactId":"notes-0123"}',
    '{"v":1,"type":"tray.do","action":"purge"}',
    '{"v":1,"type":"tray.do","action":"open"}',
    '{"v":1,"type":"tray.do","action":"rename","conversationId":"c-20261211-ab"}',
    '{"v":1,"type":"tray.do","action":"delete"}',
    '{"v":1,"type":"tray.do","action":"show","artifactId":"../x"}',
    '{"v":1,"type":"tray.do","action":"open","conversationId":"../../etc"}',
    '{"v":1,"type":"tray.do","action":"get","extra":1}',
  ]) assert.throws(() => parseClientFrame(bad), /invalid tray.do/, bad)
  assert.deepEqual(parseClientFrame('{"v":1,"type":"history.get","conversationId":"c-20261211-ab12cd34"}'), { v: 1, type: 'history.get', conversationId: 'c-20261211-ab12cd34' })
  assert.throws(() => parseClientFrame('{"v":1,"type":"history.get","conversationId":"x"}'))
})
