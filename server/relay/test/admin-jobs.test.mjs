// Unit tests for the admin's kept jobs (admin-jobs.ts, docs/admin-monitor.md "Jobs").
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdminJobBook, MAX_KEPT, answerHits, jobLines, keptOf } from '../src/admin-jobs.ts'
import { parseClientFrame } from '../src/protocol.ts'
import { railFrame } from '../src/rail.ts'

const DAY = 86_400_000
const job = (n, over = {}) => ({
  id: `aj-k${n}-1`, state: 'answered', title: `Job ${n}`, files: [`2026-12-1${n % 10}-job-${n}.md`],
  wokenAt: n * 1000, startedAt: n * 1000 + 100, endedAt: n * 1000 + 5000, steps: n, lastTool: 'documents_find',
  answer: `answer-${n}.md`, ...over,
})

async function book() {
  const dir = await mkdtemp(join(tmpdir(), 'admin-jobs-'))
  return { dir, file: join(dir, 'data', 'jarvis-admin-jobs.json') }
}

test('a job still going is never kept; an ended one keeps names, times and counts only', () => {
  assert.equal(keptOf(job(1, { state: 'working', endedAt: undefined })), undefined)
  assert.equal(keptOf(job(1, { state: 'woken' })), undefined)
  const k = keptOf(job(2))
  assert.deepEqual(Object.keys(k).sort(), ['answer', 'endedAt', 'id', 'lastTool', 'requests', 'startedAt', 'state', 'steps', 'title', 'wokenAt'])
  assert.deepEqual(k.requests, ['2026-12-12-job-2.md'])
  // A bad file name or tool name is dropped, never carried.
  const bad = keptOf(job(3, { answer: '../etc/passwd', lastTool: 'rm -rf', files: ['ok.md', 'a/b.md'] }))
  assert.equal(bad.answer, undefined)
  assert.equal(bad.lastTool, undefined)
  assert.deepEqual(bad.requests, ['ok.md'])
})

test('kept across a restart, newest first, the same id replaces, at most 200', async () => {
  const { file } = await book()
  const a = new AdminJobBook(file)
  await a.load()
  assert.equal(a.size, 0)
  await a.add(job(1))
  await a.add(job(3))
  await a.add(job(2, { state: 'failed', answer: undefined, reason: 'the run ended in an error' }))
  await a.add(job(3, { title: 'Job three again' }))
  const b = new AdminJobBook(file)
  await b.load()
  assert.deepEqual(b.all().map(j => j.id), ['aj-k3-1', 'aj-k2-1', 'aj-k1-1'])
  assert.equal(b.latest().title, 'Job three again')
  assert.equal(b.get('aj-k2-1').reason, 'the run ended in an error')
  for (let n = 10; n < 10 + MAX_KEPT + 5; n++) await b.add(job(n))
  assert.equal(b.size, MAX_KEPT)
  assert.equal(b.get('aj-k1-1'), undefined, 'the oldest went first')
  assert.match(await readFile(file, 'utf8'), /"v": 1/)
})

test('a broken file is an empty list, and hand-edited junk never reaches the apps', async () => {
  const { dir, file } = await book()
  await mkdir(join(dir, 'data'), { recursive: true })
  await writeFile(file, '{not json')
  const logs = []
  const a = new AdminJobBook(file, l => logs.push(l))
  await a.load()
  assert.equal(a.size, 0)
  assert.match(logs[0], /could not be read/)
  await writeFile(file, JSON.stringify({ jobs: [{ id: 'x' }, { ...keptOf(job(4)), title: 'A\u0007B', extra: 'secret' }, keptOf(job(4))] }))
  await a.load()
  assert.equal(a.size, 1, 'bad id dropped, duplicate id kept once')
  assert.equal(a.latest().title, 'A B')
  assert.equal(a.latest().extra, undefined)
})

test('list: newest 6 by default, filters, query words in titles and file names, content hits', async () => {
  const { file } = await book()
  const a = new AdminJobBook(file)
  for (let n = 1; n <= 9; n++) await a.add(job(n, n === 5 ? { state: 'failed', answer: undefined, reason: 'no run started' } : {}))
  const all = a.list({ now: 20_000 })
  assert.equal(all.total, 9)
  assert.equal(all.matched, 9)
  assert.deepEqual(all.jobs.map(j => j.title), ['Job 9', 'Job 8', 'Job 7', 'Job 6', 'Job 5', 'Job 4'])
  assert.deepEqual(a.list({ filter: 'failed' }).jobs.map(j => j.title), ['Job 5'])
  assert.equal(a.list({ filter: 'answered', limit: 200 }).matched, 8)
  assert.equal(a.list({ filter: 'week', now: 9000 + 8 * DAY }).matched, 0)
  assert.equal(a.list({ filter: 'week', now: 9000 + 6 * DAY }).matched, 9)
  assert.deepEqual(a.list({ query: 'JOB 7' }).jobs.map(j => j.id), ['aj-k7-1'])
  assert.deepEqual(a.list({ query: 'answer-3' }).jobs.map(j => j.id), ['aj-k3-1'], 'answer file name')
  assert.deepEqual(a.list({ query: 'no run' }).jobs.map(j => j.id), ['aj-k5-1'], 'failure reason')
  assert.deepEqual(a.list({ query: 'disk', contentHits: new Set(['answer-2.md']) }).jobs.map(j => j.id), ['aj-k2-1'], 'words inside the answer')
  assert.equal(a.list({ query: 'nothing here' }).matched, 0)
  assert.equal(a.list({ limit: 999 }).jobs.length, 9)
})

test('answerHits reads the answer and request files only to match every word', async () => {
  const { dir } = await book()
  const answers = join(dir, 'Admin writes'), queue = join(dir, 'Admin Queue')
  await mkdir(answers, { recursive: true }); await mkdir(queue, { recursive: true })
  await writeFile(join(answers, 'answer-1.md'), 'Disk use is 41 GB of 200.')
  await writeFile(join(answers, 'answer-2.md'), 'Clock is fine.')
  await writeFile(join(queue, '2026-12-12-job-2.md'), 'State: approved\nCheck the DISK growth')
  const jobs = [keptOf(job(1)), keptOf(job(2)), keptOf(job(3))]
  const hits = await answerHits('disk', jobs, { answers, queue })
  assert.deepEqual([...hits].sort(), ['2026-12-12-job-2.md', 'answer-1.md'])
  assert.deepEqual([...await answerHits('disk growth', jobs, { answers, queue })], ['2026-12-12-job-2.md'])
  assert.equal((await answerHits('', jobs, { answers, queue })).size, 0)
})

test('jobLines tells Dan one line a job, and says when nothing is kept or matches', async () => {
  const { file } = await book()
  const a = new AdminJobBook(file)
  assert.equal(jobLines(a.list(), String), 'No admin jobs are kept yet.')
  await a.add(job(1)); await a.add(job(2, { state: 'failed', answer: undefined, reason: 'no run started' }))
  assert.equal(jobLines(a.list({ query: 'zzz' }), String), 'No kept admin job matches that.')
  const text = jobLines(a.list(), () => 'D')
  assert.match(text, /2 of 2 kept admin jobs/)
  assert.match(text, /"Job 2" \(aj-k2-1\): failed: no run started/)
  assert.match(text, /"Job 1" \(aj-k1-1\): answered in 0:05, 1 tool calls; answer: answer-1.md/)
})

test('frames: rail.open takes a kept job and answer/request for admin only; admin.jobs is checked', () => {
  const p = (f) => parseClientFrame(JSON.stringify({ v: 1, ...f }))
  assert.deepEqual(p({ type: 'rail.open', panel: 'admin', job: 'aj-k2-1', open: 'request' }), { v: 1, type: 'rail.open', panel: 'admin', job: 'aj-k2-1', open: 'request' })
  assert.throws(() => p({ type: 'rail.open', panel: 'jeeves', job: 'aj-k2-1' }))
  assert.throws(() => p({ type: 'rail.open', panel: 'admin', job: '../x' }))
  assert.throws(() => p({ type: 'rail.open', panel: 'admin', open: 'delete' }))
  assert.deepEqual(p({ type: 'admin.jobs', query: 'disk', filter: 'week', limit: 200 }), { v: 1, type: 'admin.jobs', query: 'disk', filter: 'week', limit: 200 })
  assert.deepEqual(p({ type: 'admin.jobs' }), { v: 1, type: 'admin.jobs' })
  assert.throws(() => p({ type: 'admin.jobs', limit: 0 }))
  assert.throws(() => p({ type: 'admin.jobs', limit: 201 }))
  assert.throws(() => p({ type: 'admin.jobs', filter: 'all' }))
  assert.throws(() => p({ type: 'admin.jobs', query: 'x'.repeat(81) }))
  assert.throws(() => p({ type: 'admin.jobs', query: 'a\nb' }))
  assert.throws(() => p({ type: 'admin.jobs', body: 'x' }))
})

test('the rail carries how many jobs are kept', () => {
  const f = railFrame({ board: () => undefined, errors: () => undefined, errorClasses: () => [], jeeves: () => undefined, admin: () => ({ job: job(1), waiting: 0, kept: 12 }) })
  assert.equal(f.admin.kept, 12)
  const g = railFrame({ board: () => undefined, errors: () => undefined, errorClasses: () => [], jeeves: () => undefined, admin: () => ({ job: job(1), waiting: 0 }) })
  assert.equal('kept' in g.admin, false)
})
