// Unit tests for alfred_audit: Dan reads Alfred's audit logs (job + gate), read-only.
// Fixture logs in a temp directory; no sleeps, no network.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { auditAnswer, checkJob, readTail, MAX_ANSWER_CHARS } from '../src/alfred-audit.ts'

const NOW = Date.parse('2026-12-12T12:00:00Z')
const at = (h, m = 0) => new Date(NOW - h * 3_600_000 + m * 60_000).toISOString()
const LONG_CMD = `set -o pipefail; cd server/relay && npm test 2>&1 | tail -40 && echo "${'done and dusted '.repeat(12)}"\nsecond line`

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'alfred-audit-'))
  const jobs = join(home, 'jobs')
  const write = (id, lines) => {
    mkdirSync(join(jobs, id), { recursive: true })
    writeFileSync(join(jobs, id, 'audit.log'), lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  }
  write('j19', [
    { time: at(30), job: 'j19', by: 'dan-relay', event: 'opened' },
    { time: at(3), job: 'j19', by: 'dan-relay', event: 'approved', version: 1 },
    // Alfred's own lines, copied in by the relay when the watch ended.
    { time: at(0, -1), job: 'j19', by: 'dan-relay', alfred: { time: at(2), job: 'j19', tool: 'write', args: { path: 'server/relay/src/x.ts', contentChars: 812 } } },
    { time: at(0, -1), job: 'j19', by: 'dan-relay', alfred: { time: at(1, 30), job: 'j19', tool: 'bash', args: { command: LONG_CMD } } },
    { time: at(0, -1), job: 'j19', by: 'dan-relay', alfred: { time: at(1, 40), job: 'j19', event: 'tests', by: 'helper h1', cmd: 'npm test', pass: true, fails: 0 } },
    { time: at(0, -1), job: 'j19', by: 'dan-relay', alfred: { time: at(1, 45), job: 'j19', tool: 'read', args: { path: '/etc/passwd' } } },
    { time: at(0, -1), job: 'j19', by: 'dan-relay', alfred: { time: at(1, 50), job: 'j19', tool: 'code_map', args: { query: 'impact', OPENAI_API_KEY: 'sk-abcdefghijklmnopqrstuv' } } },
  ])
  write('j18', [{ time: at(5), job: 'j18', by: 'dan-relay', event: 'opened' }])
  mkdirSync(join(jobs, 'j20'), { recursive: true }) // no log yet
  const gateLog = [
    { time: at(1, 55).replace(/\.\d{3}Z$/, 'Z'), job: 'j19', action: 'git.push', ok: true, detail: JSON.stringify({ branch: 'alfred/j19-disk-info', commit: 'a'.repeat(40), bytes: 9123 }) },
    { time: at(2, 10).replace(/\.\d{3}Z$/, 'Z'), job: 'j19', action: 'llm', ok: true, detail: JSON.stringify({ model: 'deepseek-v4-pro', input: 1200, output: 300 }) },
  ]
  const gateCalls = []
  const deps = {
    jobsDir: jobs,
    now: () => NOW,
    gate: async q => {
      gateCalls.push(q)
      const entries = gateLog.filter(e => (!q.job || e.job === q.job) && e.time >= q.since && (!q.tool || e.action.includes(q.tool)))
      return { ok: true, exists: true, entries, matched: entries.length, truncated: false }
    },
  }
  return { home, jobs, deps, gateCalls, write }
}

const body = r => r.message.split('\n').filter(l => /^\d+ Dec /.test(l))

test('filters by job and by tool', async () => {
  const { deps } = fixture()
  const r = await auditAnswer({ job: 'j19', tool: 'write' }, deps)
  assert.equal(r.ok, true)
  const lines = body(r)
  assert.equal(lines.length, 1)
  assert.match(lines[0], / job j19 write: \{"path":"server\/relay\/src\/x\.ts","contentChars":812\}$/)
  const all = await auditAnswer({}, deps)
  assert.ok(body(all).some(l => / j18 opened/.test(l)), 'without a job, every recent job log is read')
  assert.ok(!body(await auditAnswer({ job: 'j19' }, deps)).some(l => / j18 /.test(l)))
})

test('the hour window leaves older entries out', async () => {
  const { deps } = fixture()
  const day = body(await auditAnswer({ job: 'j19' }, deps))
  assert.ok(!day.some(l => / opened/.test(l)), 'the 30 h old line is outside the default 24 h')
  const wide = body(await auditAnswer({ job: 'j19', last: 48 }, deps))
  assert.ok(wide.some(l => / opened/.test(l)))
  const capped = await auditAnswer({ job: 'j19', last: 100000 }, deps)
  assert.match(capped.message, /last 240 h/)
  const short = body(await auditAnswer({ job: 'j19', last: 1 }, deps))
  assert.equal(short.length, 5, 'four of Alfred\'s lines and one push are within the hour')
  assert.ok(!short.some(l => / write:| llm:/.test(l)), 'the two-hour-old lines are not')
})

test('newest first by default, oldest first with tail false', async () => {
  const { deps } = fixture()
  const times = ls => ls.map(l => l.slice(0, 15))
  const newest = body(await auditAnswer({ job: 'j19' }, deps))
  assert.deepEqual(times(newest), [...times(newest)].sort().reverse())
  assert.match(newest[0], /gate j19 git\.push/)
  const oldest = body(await auditAnswer({ job: 'j19', tail: false }, deps))
  assert.match(oldest[0], /job j19 approved \(Dan's relay\)/)
})

test('merges both logs and marks gate versus job', async () => {
  const { deps, gateCalls } = fixture()
  const lines = body(await auditAnswer({ job: 'j19' }, deps))
  const push = lines.find(l => /git\.push/.test(l))
  assert.match(push, / gate j19 git\.push: \{"branch":"alfred\/j19-disk-info","commit":"aaaaaaaaaa…","bytes":9123\}/)
  assert.ok(lines.some(l => / gate j19 llm:/.test(l)))
  assert.ok(lines.some(l => / job j19 bash:/.test(l)))
  assert.ok(lines.some(l => / job j19 tests \(helper h1\): \{"cmd":"npm test","pass":true,"fails":0\}/.test(l)))
  assert.equal(gateCalls[0].job, 'j19')
  assert.match(gateCalls[0].since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
})

test('arguments are cut at 120 characters, newlines flattened, secrets hidden', async () => {
  const { deps } = fixture()
  const lines = body(await auditAnswer({ job: 'j19', tool: 'bash' }, deps))
  const args = lines[0].split(' bash: ')[1]
  assert.equal(args.length, 121, '120 characters and an ellipsis')
  assert.ok(args.endsWith('…'))
  assert.ok(!args.includes('\n') && !args.includes('\\n'))
  const map = body(await auditAnswer({ job: 'j19', tool: 'code_map' }, deps))[0]
  assert.ok(!map.includes('sk-abc'), 'a secret value never shows')
  assert.match(map, /\[not shown\]/)
})

test('a path outside the jobs directory is shown as it is, never followed', async () => {
  const { deps } = fixture()
  const line = body(await auditAnswer({ job: 'j19', tool: 'read' }, deps))[0]
  assert.match(line, /read: \{"path":"\/etc\/passwd"\}$/)
  assert.ok(!line.includes('root:'), 'the file it names is not read')
})

test('limit caps the lines, at most 200, and says how many matched', async () => {
  const { deps, write } = fixture()
  const many = Array.from({ length: 300 }, (_, i) => ({ time: at(10, i), job: 'j21', tool: 'read', args: { path: `f${i}.ts` } }))
  write('j21', many)
  const two = await auditAnswer({ job: 'j21', limit: 2 }, deps)
  assert.equal(body(two).length, 2)
  assert.match(two.message, /^2 of 300 matching entries/)
  const huge = await auditAnswer({ job: 'j21', limit: 5000 }, deps)
  assert.match(huge.message, /^200 of 300 matching entries/)
  assert.ok(huge.message.length <= MAX_ANSWER_CHARS, 'the answer stays short enough to read aloud')
  assert.match(huge.message, /were left out to keep this short: call again with limit \d+/)
})

test('missing log, unreadable log and no matches are one plain sentence', async () => {
  const { deps, jobs } = fixture()
  const quiet = { ...deps, gate: async () => ({ ok: true, exists: false, entries: [], matched: 0, truncated: false }) }
  assert.deepEqual(await auditAnswer({ job: 'j20' }, quiet), { ok: true, message: 'There is no audit log for j20 yet.' })
  assert.deepEqual(await auditAnswer({ job: 'j19', tool: 'nothing-like-this' }, quiet), { ok: true, message: 'No audit entries match (j19, tool "nothing-like-this", last 24 h).' })
  mkdirSync(join(jobs, 'j22', 'audit.log'), { recursive: true }) // a directory where the log should be
  assert.deepEqual(await auditAnswer({ job: 'j22' }, quiet), { ok: true, message: "Alfred's audit log for j22 could not be read. The job log of j22 could not be read." })
  const down = { ...deps, gate: async () => { throw new Error('connect ECONNREFUSED') } }
  const r = await auditAnswer({ job: 'j19' }, down)
  assert.equal(r.ok, true)
  assert.match(r.message, /The gate's log could not be read \(connect ECONNREFUSED\)\./)
})

test('path traversal and non-ids are refused as answers', async () => {
  const { deps, home, jobs } = fixture()
  writeFileSync(join(home, 'secret.txt'), 'top secret')
  symlinkSync(home, join(jobs, 'j99'))
  for (const bad of ['../', '../secret.txt', 'j19/../../etc', '/etc/passwd', join(home, 'secret.txt'), 'j19\\..\\x', '..']) {
    const r = await auditAnswer({ job: bad }, deps)
    assert.equal(r.ok, false, bad)
    assert.match(r.message, /never by path/, bad)
    assert.ok(!r.message.includes('top secret'))
  }
  assert.match((await auditAnswer({ job: 'etc' }, deps)).message, /is not an Alfred job id/)
  assert.match((await auditAnswer({ job: 'j404' }, deps)).message, /There is no Alfred job j404 on record\./)
  assert.match((await auditAnswer({ job: 'j99' }, deps)).message, /There is no Alfred job j99 on record\./, 'a linked job directory is not followed')
  assert.deepEqual(await checkJob(jobs, ' J19 '), { id: 'j19' })
})

test('a running job adds its live lines from Alfred\'s box, without doubling copied ones', async () => {
  const { deps } = fixture()
  const copied = { time: at(2), job: 'j19', tool: 'write', args: { path: 'server/relay/src/x.ts', contentChars: 812 } }
  const fresh = { time: at(0, -1), job: 'j19', tool: 'bash', args: { command: 'cargo test' } }
  const live = [copied, fresh].map(l => JSON.stringify(l)).join('\n') + '\n'
  const r = await auditAnswer({ job: 'j19' }, { ...deps, running: () => true, live: async () => ({ text: live, size: live.length }) })
  const lines = body(r)
  assert.equal(lines.filter(l => /write:/.test(l)).length, 1)
  assert.match(lines[0], /job j19 bash: \{"command":"cargo test"\}/)
  const gone = await auditAnswer({ job: 'j19' }, { ...deps, running: () => true, live: async () => undefined })
  assert.match(gone.message, /still running and Alfred's box could not be reached/)
})

test('reads only the last 8 MB, says so, and never changes the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-audit-big-'))
  const f = join(dir, 'audit.log')
  const line = JSON.stringify({ time: at(1), job: 'j1', tool: 'read', args: { path: 'a.ts' } })
  writeFileSync(f, `${line}\n`.repeat(200))
  const before = readFileSync(f)
  const small = await readTail(f, 1000)
  assert.equal(small.truncated, true)
  assert.ok(small.lines.length > 0 && small.lines.length < 20)
  assert.ok(small.lines.every(l => l === line), 'a line cut at the start is dropped')
  assert.equal((await readTail(f)).truncated, false)
  assert.equal(await readTail(join(dir, 'none.log')), 'missing')
  symlinkSync(f, join(dir, 'link.log'))
  assert.equal(await readTail(join(dir, 'link.log')), 'unreadable', 'a linked log is not followed')
  assert.deepEqual(readFileSync(f), before)
  assert.equal(statSync(f).size, before.length)
})
