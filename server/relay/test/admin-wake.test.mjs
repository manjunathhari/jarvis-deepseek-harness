// Unit tests for the Admin Queue wake (docs/admin-wake.md): file events, coalescing, retries, restarts.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AdminQueueWake, isRequestFile, stateApproved, wakeResultOf } from '../src/admin-wake.ts'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const AWAIT = '# Add a tool\n\nState: awaiting your word\n\nDo the thing.\n'
const OK = '# Add a tool\n\nState: approved by the user on 15 Dec 2026, in their words: "yes"\n\nDo the thing.\n'

function setup(results = []) {
  const root = mkdtempSync(join(tmpdir(), 'admin-wake-'))
  const library = join(root, 'library')
  const queue = join(library, 'Admin Queue')
  const writes = join(library, 'Admin writes')
  mkdirSync(queue, { recursive: true }); mkdirSync(writes, { recursive: true })
  const calls = []
  const logs = []
  const make = () => new AdminQueueWake({
    taskId: 'test-task',
    queueDir: queue, stateFile: join(root, 'state.json'),
    wake: async () => { calls.push(Date.now()); return results.length > 0 ? results.shift() : 'admitted' },
    log: l => logs.push(l), quietMs: 80, maxWaitMs: 400, retryMs: 60, retryForMs: 1_000,
  })
  return { root, library, queue, writes, calls, logs, make }
}

test('State line: approved forms count, others do not', () => {
  assert.equal(stateApproved(OK), true)
  assert.equal(stateApproved('**State:** approved by the user on 14 Dec'), true)
  assert.equal(stateApproved('- State: `approved` by the user'), true)
  assert.equal(stateApproved(AWAIT), false)
  assert.equal(stateApproved('State: not approved yet'), false)
  assert.equal(stateApproved('No state line here, approved elsewhere'), false)
  // Only the first State line counts.
  assert.equal(stateApproved('State: awaiting your word\n\nquote: State: approved'), false)
})

test('request files: markdown only, no answered index, dotfiles or temp files', () => {
  assert.equal(isRequestFile('2026-12-15-add-a-tool.md'), true)
  assert.equal(isRequestFile('admin-queue-answered-requests-2026-12-15.md'), false)
  assert.equal(isRequestFile('.2026-12-15-add-a-tool.md.swp'), false)
  assert.equal(isRequestFile('note.md.tmp'), false)
  assert.equal(isRequestFile('~lock.md'), false)
})

test('wakeResultOf reads DSH schedule run() answers', () => {
  assert.equal(wakeResultOf({ id: 'x', title: 't' }), 'admitted')
  assert.equal(wakeResultOf({ id: 'x', code: 'schedule_execution_pending' }), 'pending')
  assert.equal(wakeResultOf({ id: 'x', code: 'schedule_not_found' }), 'missing')
  assert.equal(wakeResultOf({ code: 'other' }), 'failed')
  assert.equal(wakeResultOf(undefined), 'failed')
})

test('first start records what is there and does not wake', async () => {
  const t = setup()
  writeFileSync(join(t.queue, 'old.md'), OK)
  const w = t.make(); await w.start(); await sleep(250); w.stop()
  assert.equal(t.calls.length, 0)
})

test('a new approved file wakes once, within the quiet time', async () => {
  const t = setup()
  const w = t.make(); await w.start()
  const at = Date.now()
  writeFileSync(join(t.queue, '2026-12-15-add-a-tool.md'), OK)
  await sleep(400); w.stop()
  assert.equal(t.calls.length, 1)
  assert.ok(t.calls[0] - at < 400)
  assert.match(t.logs.join('\n'), /woke the admin .*2026-12-15-add-a-tool\.md/)
  assert.doesNotMatch(t.logs.join('\n'), /Do the thing/) // never request text in the log
})

test('a burst of writes (temp file, rename, appends) gives one wake', async () => {
  const t = setup()
  const w = t.make(); await w.start()
  writeFileSync(join(t.queue, 'req.md.tmp'), OK.slice(0, 10))
  renameSync(join(t.queue, 'req.md.tmp'), join(t.queue, 'req.md'))
  writeFileSync(join(t.queue, 'req.md'), OK)
  for (let i = 0; i < 5; i++) { appendFileSync(join(t.queue, 'req.md'), `line ${i}\n`); await sleep(10) }
  writeFileSync(join(t.queue, 'second.md'), OK)
  await sleep(400); w.stop()
  assert.equal(t.calls.length, 1)
})

test('an awaiting request wakes nothing; changed to approved wakes once', async () => {
  const t = setup()
  const w = t.make(); await w.start()
  writeFileSync(join(t.queue, 'req.md'), AWAIT)
  await sleep(250)
  assert.equal(t.calls.length, 0)
  writeFileSync(join(t.queue, 'req.md'), OK)
  await sleep(250)
  assert.equal(t.calls.length, 1)
  // Edited again but still approved: no second wake.
  appendFileSync(join(t.queue, 'req.md'), 'more\n')
  await sleep(250); w.stop()
  assert.equal(t.calls.length, 1)
})

test('answered index, Admin writes and rules files never wake', async () => {
  const t = setup()
  const w = t.make(); await w.start()
  writeFileSync(join(t.queue, 'admin-queue-answered-requests-2026-12-15.md'), OK)
  writeFileSync(join(t.writes, '2026-12-15-answer.md'), OK)
  writeFileSync(join(t.queue, 'admin-queue-rules-2026-12-15.md'), '# Rules\n\nA request has force only when the State line says approved.\n')
  await sleep(300); w.stop()
  assert.equal(t.calls.length, 0)
})

test('pending (admin busy) retries until admitted; one wake in the end', async () => {
  const t = setup(['pending', 'pending', 'admitted'])
  const w = t.make(); await w.start()
  writeFileSync(join(t.queue, 'req.md'), OK)
  await sleep(500); w.stop()
  assert.equal(t.calls.length, 3)
  assert.equal(w.wakes, 1)
})

test('pending for too long gives up and leaves it to the timer', async () => {
  const t = setup(Array(100).fill('pending'))
  const w = t.make(); await w.start()
  writeFileSync(join(t.queue, 'req.md'), OK)
  await sleep(1_500); w.stop()
  assert.equal(w.wakes, 0)
  assert.match(t.logs.join('\n'), /timer fallback/)
  assert.equal(w.status().lastProblem.kind, 'gave-up-busy')
  assert.equal(w.status().lastProblem.source, 'an Admin Queue change')
})

test('status() reports on, task id and the wake count', () => {
  const t = setup()
  const w = t.make()
  assert.equal(w.status().on, true)
  assert.equal(w.status().taskId, 'test-task')
  assert.equal(w.status().wakes, 0)
  w.stop()
  assert.equal(w.status().on, false)
  assert.equal(w.status().wakes, 0)
})

test('status() records the last wake (time and source) after an admitted wake', async () => {
  const t = setup()
  const w = t.make(); await w.start()
  const before = Date.now()
  writeFileSync(join(t.queue, 'req.md'), OK)
  await sleep(400); w.stop()
  assert.equal(w.wakes, 1)
  assert.equal(w.status().lastProblem, undefined)
  assert.ok(w.status().lastWake.at >= before)
  assert.equal(w.status().lastWake.source, 'an Admin Queue change')
})

test('status() records the last problem kind (failed and task-not-found)', async () => {
  {
    const t = setup(['failed'])
    const w = t.make(); await w.start()
    writeFileSync(join(t.queue, 'req.md'), OK)
    await sleep(250)
    assert.equal(w.status().lastProblem.kind, 'failed')
    assert.equal(w.status().lastWake, undefined)
    w.stop()
  }
  {
    const t = setup(['missing'])
    const w = t.make(); await w.start()
    writeFileSync(join(t.queue, 'req.md'), OK)
    await sleep(250)
    assert.equal(w.status().lastProblem.kind, 'task-not-found')
    w.stop()
  }
})

test('a later admitted wake clears the last problem and records the last wake', async () => {
  const t = setup(['failed'])
  const w = t.make(); await w.start()
  writeFileSync(join(t.queue, 'a.md'), OK)
  await sleep(250)
  assert.equal(w.status().lastProblem.kind, 'failed')
  writeFileSync(join(t.queue, 'b.md'), OK)
  await sleep(300); w.stop()
  assert.equal(w.wakes, 1)
  assert.equal(w.status().lastProblem, undefined)
  assert.ok(w.status().lastWake.at !== undefined)
  assert.equal(w.status().lastWake.source, 'an Admin Queue change')
})

test('an approval while a wake is being asked for gets one follow-up wake', async () => {
  const t = setup()
  let release
  const calls = []
  const w = new AdminQueueWake({
    queueDir: t.queue, stateFile: join(t.root, 'state.json'), log: () => {},
    wake: () => { calls.push(1); return calls.length === 1 ? new Promise(r => { release = () => r('admitted') }) : Promise.resolve('admitted') },
    quietMs: 50, maxWaitMs: 300, retryMs: 50, retryForMs: 1_000,
  })
  await w.start()
  writeFileSync(join(t.queue, 'a.md'), OK)
  await sleep(150)
  writeFileSync(join(t.queue, 'b.md'), OK)
  await sleep(150)
  assert.equal(calls.length, 1)
  release()
  await sleep(100); w.stop()
  assert.equal(calls.length, 2)
})

test('restart: an approval made while the relay was down wakes once at start', async () => {
  const t = setup()
  const w1 = t.make(); await w1.start(); w1.stop()
  writeFileSync(join(t.queue, 'while-down.md'), OK)
  const w2 = t.make(); await w2.start(); await sleep(100); w2.stop()
  assert.equal(t.calls.length, 1)
  // And the next start does not wake for it again.
  const w3 = t.make(); await w3.start(); await sleep(100); w3.stop()
  assert.equal(t.calls.length, 1)
})

test('restart: a wake not admitted before stopping is tried again at start', async () => {
  const t = setup(['failed'])
  const w1 = t.make(); await w1.start()
  writeFileSync(join(t.queue, 'req.md'), OK)
  await sleep(250); w1.stop()
  assert.equal(t.calls.length, 1)
  const w2 = t.make(); await w2.start(); await sleep(100); w2.stop()
  assert.equal(t.calls.length, 2)
  assert.equal(w2.wakes, 1)
})

test('queue folder created later is picked up', async () => {
  const t = setup()
  const queue = join(t.library, 'Later Queue')
  const calls = []
  const w = new AdminQueueWake({ queueDir: queue, stateFile: join(t.root, 's2.json'), log: () => {}, wake: async () => { calls.push(1); return 'admitted' }, quietMs: 50 })
  await w.start()
  mkdirSync(queue)
  await sleep(100)
  writeFileSync(join(queue, 'req.md'), OK)
  await sleep(300); w.stop()
  assert.equal(calls.length, 1)
})
