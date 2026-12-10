// The error book files causes, not symptoms: why a reply failed, cancelled calls left out,
// offline refusals as info, app give-ups during a server restart filed as the restart.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ErrorBook, activityError, echoes, isAbortedCall, isOfflineRefusal, takeReport } from '../src/errors.ts'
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

test('a tool call cut off by a cancelled reply is info, not an error, and real aborts stay errors', () => {
  const a = activityError(line({ kind: 'tool', name: 'fs_write', ok: false, ms: 5, error: 'tool call aborted' }), 'a3')
  assert.equal(a.severity, 'info')
  assert.equal(a.kind, 'tool.fs_write.aborted')
  assert.equal(activityError(line({ kind: 'tool', name: 'morning_open', ok: false, ms: 5, error: 'anything', aborted: true }), 'a4').kind, 'tool.morning_open.aborted')
  assert.equal(isAbortedCall('The operation was aborted.'), true)
  // Faults that only mention aborting are faults (DeepSeek review of PR 118).
  for (const msg of ['An established connection was aborted by the software in your host machine. (os error 10053)', 'the download was aborted: disk full', 'the PC refused: not aborted here']) {
    assert.equal(isAbortedCall(msg), false, msg)
    assert.equal(activityError(line({ kind: 'tool', name: 'video_probe', ok: false, ms: 5, error: msg }), 'x').severity, 'error', msg)
  }
})

test("a provider error that repeats the user's words is not copied into the book", () => {
  const said = 'remind me to call the clinic about the biopsy results tomorrow at nine'
  assert.equal(echoes('400 invalid request: "call the clinic about the biopsy results" is too long', said), true)
  assert.equal(echoes('maximum context length is 1048576 tokens', said), false)
  assert.equal(echoes('error: hello', 'hello'), false) // too short to tell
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
  // A drop the device had already come back from is not relabelled by a later restart.
  clock.set(T0 + 3_600_000)
  const a = log.up('phone', true)
  clock.set(T0 + 3_600_000 + 5 * 60_000)
  log.down(a, { end: 'reset' })
  clock.set(T0 + 3_600_000 + 10 * 60_000)
  const b = log.up('phone', true)
  clock.set(T0 + 3_600_000 + 13 * 60_000)
  log.down(b, { end: 'restart' })
  assert.equal(log.restartNear('phone', T0 + 3_600_000 + 5 * 60_000), false)
  assert.equal(log.restartNear('phone', T0 + 3_600_000 + 13 * 60_000 + 1_000), true)
  // A crash closes open links at the next boot, minutes later: still the restart.
  clock.set(T0 + 7_200_000)
  log.up('tablet', false)
  clock.set(T0 + 7_200_000 + 5 * 60_000)
  const again = new LinkLog(book.path, { now: clock.now })
  assert.equal(again.restartNear('tablet', T0 + 7_200_000 + 10_000), true)
  assert.equal(again.restartNear('tablet', T0 + 7_200_000 + 20 * 60_000), false)
})
