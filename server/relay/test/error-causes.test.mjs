// The error book files causes, not symptoms: why a reply failed, cancelled calls left out,
// offline refusals as info, app give-ups during a server restart filed as the restart.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ErrorBook, activityError, isAbortedCall, isOfflineRefusal, takeReport } from '../src/errors.ts'
import { LinkLog } from '../src/links.ts'
import { unreachable } from '../src/files.ts'

const T0 = Date.parse('2026-12-10T12:00:00Z')
const line = (o) => JSON.stringify({ t: T0, ...o })

test('a failed reply says why, with its model and tool count', () => {
  const e = activityError(line({ kind: 'turn', device: 'phone', via: 'voice', status: 'failed', totalMs: 4200, code: 'CONTEXT_WINDOW_EXCEEDED', error: 'maximum context length is 1048576 tokens', model: 'deepseek/deepseek-v4-flash', tools: 2 }), 'a1')
  assert.equal(e.kind, 'turn.failed')
  assert.equal(e.severity, 'error')
  assert.equal(e.message, 'a reply failed on the phone: CONTEXT_WINDOW_EXCEEDED: maximum context length is 1048576 tokens (model deepseek/deepseek-v4-flash)')
  assert.equal(e.detail, 'code CONTEXT_WINDOW_EXCEEDED, model deepseek/deepseek-v4-flash, after 4 s, 2 tool calls')
})

test('an old turn line without a cause still reads as before', () => {
  const e = activityError(line({ kind: 'turn', device: 'pc', status: 'failed', totalMs: 1000 }), 'a2')
  assert.equal(e.message, 'a reply failed on the pc')
})

test('a tool call cut off by a cancelled reply is not an error', () => {
  assert.equal(activityError(line({ kind: 'tool', name: 'fs_write', ok: false, ms: 5, error: 'tool call aborted' }), 'a3'), undefined)
  assert.equal(activityError(line({ kind: 'tool', name: 'morning_open', ok: false, ms: 5, error: 'anything', aborted: true }), 'a4'), undefined)
  assert.equal(isAbortedCall('The operation was aborted'), true)
  assert.equal(isAbortedCall('the PC refused: not aborted here'), false)
  // A real failure stays an error.
  assert.equal(activityError(line({ kind: 'tool', name: 'fs_write', ok: false, ms: 5, error: 'disk full' }), 'a5').severity, 'error')
})

test("a device that is offline is info, not an error, for every wording files.ts uses", () => {
  for (const msg of [unreachable('phone', false), unreachable('pc', true), unreachable('pc', false), 'The PC is not connected.']) {
    assert.equal(isOfflineRefusal(msg), true, msg)
    const e = activityError(line({ kind: 'tool', name: 'fs_write', ok: false, ms: 5, error: msg }), 'o')
    assert.equal(e.severity, 'info')
    assert.equal(e.kind, 'tool.fs_write.offline')
  }
  assert.equal(isOfflineRefusal('That file is offline-only'), false)
})

function setup() {
  let now = T0
  const clock = { now: () => now, set: (t) => { now = t } }
  const book = new ErrorBook(mkdtempSync(join(tmpdir(), 'causes-')), { now: clock.now })
  const log = new LinkLog(book.path, { now: clock.now })
  return { clock, book, log }
}

test('an app give-up while the server restarted is filed as the restart', () => {
  const { clock, book, log } = setup()
  clock.set(T0 - 3_600_000)
  const id = log.up('mypc', false)
  clock.set(T0)
  log.down(id, { end: 'restart' })
  // The app noticed 2 s after the relay closed its links; another give-up an hour earlier is the network.
  const entries = [
    { id: 'g1', at: T0 + 2_000, severity: 'info', kind: 'link.gave_up.socket', message: 'the link broke: 10054' },
    { id: 'g2', at: T0 - 3_000_000, severity: 'info', kind: 'link.gave_up.socket', message: 'the link broke: 10054' },
    { id: 'p1', at: T0 + 2_000, severity: 'error', kind: 'page.error', message: 'x is undefined' },
  ]
  takeReport(book, { device: 'mypc', phone: false }, entries, at => log.restartNear('mypc', at))
  const kinds = Object.fromEntries(book.find({ limit: 10 }).map(e => [e.id, e.kind]))
  assert.equal(kinds['mypc:g1'], 'link.gave_up.restart')
  assert.equal(kinds['mypc:g2'], 'link.gave_up.socket')
  assert.equal(kinds['mypc:p1'], 'page.error')
  // A crash closes open links at the next boot, minutes later: still the restart.
  const id2 = log.up('phone', true)
  clock.set(T0 + 5 * 60_000)
  const again = new LinkLog(book.path, { now: clock.now })
  assert.equal(again.restartNear('phone', T0 + 10_000), true)
  assert.equal(again.restartNear('phone', T0 + 20 * 60_000), false)
  void id2
})
