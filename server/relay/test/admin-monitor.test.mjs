// Unit tests for the admin monitor (docs/admin-monitor.md): one job from wake to answer or failure.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AdminMonitor, failureOf, isAnswerFile, titleOf, toolName } from '../src/admin-monitor.ts'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const S = 'session-admin'

function setup(opts = {}) {
  let t = 1_000_000
  const files = new Map(opts.files ?? [])
  const changes = []
  const ends = []
  const logs = []
  const m = new AdminMonitor({
    answersDir: '/x/Admin writes',
    onChange: () => changes.push(m.job?.state),
    onEnd: job => ends.push(job),
    log: l => logs.push(l),
    now: () => t,
    startWithinMs: opts.startWithinMs ?? 200,
    busyStartWithinMs: opts.busyStartWithinMs ?? 400,
    answerGraceMs: opts.answerGraceMs ?? 120,
    listFiles: async () => [...files].map(([name, mtimeMs]) => ({ name, mtimeMs })),
    watch: false,
  })
  m.setSession(S)
  return {
    m, files, changes, ends, logs,
    tick(ms) { t += ms },
    get now() { return t },
    ev(type, data, session = S) { m.sessionEvent(session, { type, data }) },
  }
}

test('titles come from file names, never contents', () => {
  assert.equal(titleOf(['2026-12-15-wake-test.md']), 'Wake test')
  assert.equal(titleOf(['2026-12-15-health-line.md', '2026-12-15-b.md']), 'Health line +1')
  assert.equal(titleOf([]), 'Admin request')
  assert.equal(titleOf(['2026-12-15.md']), 'Admin request')
  assert.ok(titleOf([`${'x'.repeat(200)}.md`]).length <= 80)
})

test('tool names, answer files and failure lines are checked', () => {
  assert.equal(toolName('documents_find'), 'documents_find')
  assert.equal(toolName('rm -rf /'), undefined)
  assert.equal(toolName(3), undefined)
  assert.ok(isAnswerFile('2026-12-15-answer.md'))
  assert.ok(!isAnswerFile('.hidden'))
  assert.ok(!isAnswerFile('a.md~'))
  assert.ok(!isAnswerFile('admin-queue-answered-requests-2026.md'))
  assert.equal(failureOf({ kind: 'completed' }), undefined)
  assert.equal(failureOf({ kind: 'aborted', reason: {} }), 'the run was stopped before it finished')
  assert.equal(failureOf({ kind: 'error', error: { message: 'directory does not exist: /home/jarvis/Admin writes' } }),
    'the run ended in an error: directory does not exist: /home/jarvis/Admin writes')
  assert.ok(failureOf({ kind: 'error', error: { message: 'x'.repeat(500) } }).length <= 200)
})

test('woken, working with live steps, then answered with the new file', async () => {
  const h = setup({ files: [['old.md', 5]] })
  h.m.woke(['2026-12-15-wake-test.md'])
  assert.equal(h.m.job.state, 'woken')
  assert.equal(h.m.job.title, 'Wake test')
  await sleep(5)
  h.tick(2_000)
  h.ev('turn/start', { turn: 4 })
  assert.equal(h.m.job.state, 'working')
  h.ev('tool/call', { turn: 4, name: 'documents_find' })
  h.ev('tool/call', { turn: 4, name: 'fs_write' })
  assert.equal(h.m.job.steps, 2)
  assert.equal(h.m.job.lastTool, 'fs_write')
  h.files.set('2026-12-15-wake-test-answer.md', h.now)
  h.tick(60_000)
  h.ev('turn/end', { turn: 4, reason: { kind: 'completed' } })
  await sleep(20)
  assert.equal(h.m.job.state, 'answered')
  assert.equal(h.m.job.answer, '2026-12-15-wake-test-answer.md')
  assert.equal(h.ends.length, 1)
  assert.equal(h.ends[0].state, 'answered')
  assert.equal(h.m.job.endedAt - h.m.job.startedAt, 60_000)
  h.m.stop()
})

test('another session\'s events are ignored', async () => {
  const h = setup()
  h.m.woke(['a.md'])
  h.ev('turn/start', { turn: 1 }, 'jarvis-main')
  h.ev('tool/call', { turn: 1, name: 'x' }, 'jarvis-main')
  assert.equal(h.m.job.state, 'woken')
  assert.equal(h.m.job.steps, 0)
  h.m.stop()
})

test('a turn that ends in an error fails with its reason', async () => {
  const h = setup()
  h.m.woke(['a.md'])
  h.ev('turn/start', { turn: 1 })
  h.ev('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'directory does not exist' } } })
  assert.equal(h.m.job.state, 'failed')
  assert.match(h.m.job.reason, /directory does not exist/)
  assert.equal(h.ends[0].state, 'failed')
  h.m.stop()
})

test('no answer file within the grace: failed', async () => {
  const h = setup({ answerGraceMs: 60 })
  h.m.woke(['a.md'])
  h.ev('turn/start', { turn: 1 })
  h.ev('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await sleep(20)
  assert.equal(h.m.job.state, 'working')
  h.tick(100)
  await sleep(120)
  assert.equal(h.m.job.state, 'failed')
  assert.match(h.m.job.reason, /no answer file/)
  h.m.stop()
})

test('an answer that lands during the grace still counts', async () => {
  const h = setup({ answerGraceMs: 200 })
  h.m.woke(['a.md'])
  await sleep(5)
  h.ev('turn/start', { turn: 1 })
  h.ev('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await sleep(20)
  h.files.set('late.md', h.now + 10)
  await sleep(250)
  assert.equal(h.m.job.state, 'answered')
  assert.equal(h.m.job.answer, 'late.md')
  h.m.stop()
})

test('a file that existed before and did not change is not an answer', async () => {
  const h = setup({ files: [['old.md', 999_999]], answerGraceMs: 30 })
  h.m.woke(['a.md'])
  await sleep(5)
  h.ev('turn/start', { turn: 1 })
  h.ev('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await sleep(10)
  h.tick(100)
  await sleep(80)
  assert.equal(h.m.job.state, 'failed')
  h.m.stop()
})

test('never started: failed after the start window', async () => {
  const h = setup({ startWithinMs: 40 })
  h.m.woke(['a.md'])
  await sleep(80)
  assert.equal(h.m.job.state, 'failed')
  assert.match(h.m.job.reason, /did not start/)
  h.m.stop()
})

test('woken while the admin is busy: the busy turn is waited out, the next one is the job', async () => {
  const h = setup()
  h.ev('turn/start', { turn: 7 })
  h.m.woke(['a.md'])
  h.ev('tool/call', { turn: 7, name: 'x' })
  h.ev('turn/end', { turn: 7, reason: { kind: 'completed' } })
  assert.equal(h.m.job.state, 'woken')
  h.ev('turn/start', { turn: 8 })
  assert.equal(h.m.job.state, 'working')
  assert.equal(h.m.job.steps, 0)
  h.m.stop()
})

test('a second approval during a run waits, then becomes the next job', async () => {
  const h = setup({ answerGraceMs: 500 })
  h.m.woke(['2026-12-15-first.md'])
  await sleep(5)
  h.ev('turn/start', { turn: 1 })
  h.m.held(['2026-12-15-second.md'])
  assert.equal(h.m.waiting, 1)
  h.m.woke(['2026-12-15-second.md'])
  assert.equal(h.m.job.title, 'First')
  assert.equal(h.m.waiting, 1)
  h.files.set('first-answer.md', h.now + 5)
  h.ev('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await sleep(20)
  assert.equal(h.ends[0].state, 'answered')
  assert.equal(h.m.job.title, 'Second')
  assert.equal(h.m.job.state, 'woken')
  assert.equal(h.m.waiting, 0)
  h.ev('turn/start', { turn: 2 })
  assert.equal(h.m.job.state, 'working')
  h.m.stop()
})

test('files woken before the run starts join the same job', () => {
  const h = setup()
  h.m.woke(['2026-12-15-a.md'])
  const id = h.m.job.id
  h.m.woke(['2026-12-15-b.md'])
  assert.equal(h.m.job.id, id)
  assert.deepEqual(h.m.job.files, ['2026-12-15-a.md', '2026-12-15-b.md'])
  assert.equal(h.m.job.title, 'A +1')
  h.m.stop()
})

test('status: nothing until the first wake, and whether the session is known', () => {
  const h = setup()
  assert.deepEqual(h.m.status(), { following: true, waiting: 0 })
  h.m.setSession(undefined)
  assert.equal(h.m.status().following, false)
  h.m.stop()
})

test('admin_status text and the rail copy', async () => {
  const { adminStatusText, adminRail, clock } = await import('../src/admin-monitor.ts')
  assert.equal(clock(100_000), '1:40')
  const t = ms => `T${ms}`
  assert.match(adminStatusText({ following: true, waiting: 0 }, 0, t), /No admin job/)
  const job = { id: 'aj-1', state: 'working', title: 'Wake test', files: ['2026-12-15-wake-test.md'], wokenAt: 0, startedAt: 1000, steps: 14, lastTool: 'documents_find' }
  const text = adminStatusText({ following: true, job, waiting: 1 }, 101_000, t)
  assert.match(text, /working on "Wake test"/)
  assert.match(text, /1:40/)
  assert.match(text, /14 tool calls \(last: documents_find\)/)
  assert.match(text, /1 more approved request waits/)
  assert.match(adminStatusText({ following: true, job: { ...job, state: 'answered', endedAt: 5000, answer: 'a.md' }, waiting: 0 }, 9, t), /read it with the documents tools/)
  assert.match(adminStatusText({ following: true, job: { ...job, state: 'failed', endedAt: 5000, reason: 'boom' }, waiting: 0 }, 9, t), /failed at T5000: boom/)
  assert.deepEqual(adminRail(job, 120), { id: 'aj-1', state: 'working', title: 'Wake test', wokenAt: 0, startedAt: 1000, steps: 14, lastTool: 'documents_find', waiting: 99 })
  assert.equal(adminRail(undefined, 0), undefined)
})

test('the run DSH started before run() answered is the job\'s own (15 Dec: shield stuck on woken)', async () => {
  const h = setup({ files: [['old.md', 5]], answerGraceMs: 60 })
  const askedAt = h.now
  h.tick(50)
  // DSH activates the worker and its turn starts before schedule.run() resolves.
  h.ev('turn/start', { turn: 4 })
  h.ev('tool/call', { turn: 4, name: 'bash' })
  h.tick(50)
  h.m.woke(['2026-12-15-check.md'], askedAt)
  assert.equal(h.m.job.state, 'working')
  assert.equal(h.m.job.steps, 1)
  assert.equal(h.m.job.lastTool, 'bash')
  assert.equal(h.m.job.startedAt, askedAt + 50)
  assert.ok(h.logs.some(l => /already started/.test(l)))
  h.ev('tool/call', { turn: 4, name: 'documents_save' })
  assert.equal(h.m.job.steps, 2)
  h.files.set('answer.md', h.now)
  h.ev('turn/end', { turn: 4, reason: { kind: 'completed' } })
  await sleep(30)
  assert.equal(h.m.job.state, 'answered')
  assert.equal(h.m.job.answer, 'answer.md')
  h.m.stop()
})

test('a turn that began before the wake was asked for is still waited out', async () => {
  const h = setup()
  h.ev('turn/start', { turn: 2 })
  h.tick(50)
  h.m.woke(['a.md'], h.now)
  assert.equal(h.m.job.state, 'woken')
  assert.ok(h.logs.some(l => /busy/.test(l)))
  h.ev('turn/end', { turn: 2, reason: { kind: 'completed' } })
  h.ev('turn/start', { turn: 3 })
  assert.equal(h.m.job.state, 'working')
  assert.equal(h.m.job.steps, 0)
  h.m.stop()
})
