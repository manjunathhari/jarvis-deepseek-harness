// Unit tests for Alfred's code map: who runs it when, and what the receipt counts.
// Set CRG_BIN to a code-review-graph binary to also run the real tool on a tiny repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CodeMap, LOCK_WAIT_S, lowPriority, MAP_BUSY, runGroup, MAP_DIR, MAP_LOCK, MapError, askMap, compactAnswer, countCall, countsLine, defaultReader, emptyCounts, emptyMapStats, isMapCall, lookupArgs, mapEnv, mapRefusal, mapStatusLine, planFiles, prepareMapDir, reasonOf } from '../src/codemap.ts'

test('map calls are told apart from other commands', () => {
  assert.equal(isMapCall('code-review-graph impact --files a.ts'), true)
  assert.equal(isMapCall('cd server && code-review-graph query callers_of x | head -40'), true)
  assert.equal(isMapCall('/usr/local/bin/code-review-graph search room'), true)
  assert.equal(isMapCall('FOO=1 code-review-graph status'), true)
  assert.equal(isMapCall('grep -rn code-review-graph docs'), false)
  assert.equal(isMapCall('echo code-review-graph'), false)
})

test('reads, searches, map lookups and shell commands are counted', () => {
  const c = emptyCounts()
  countCall(c, 'read', { file_path: 'a.ts' })
  countCall(c, 'grep', { pattern: 'x' })
  countCall(c, 'glob', { pattern: '*.ts' })
  countCall(c, 'bash', { command: 'code-review-graph impact --files a.ts' })
  countCall(c, 'bash', { command: "sed -n '1,80p' src/index.ts" })
  countCall(c, 'bash', { command: 'cat a.ts | head' })
  countCall(c, 'bash', { command: 'rg -n room_tile server' })
  countCall(c, 'bash', { command: 'git grep -n foo' })
  countCall(c, 'bash', { command: 'npm test' })
  countCall(c, 'edit', { file_path: 'a.ts' })
  assert.deepEqual(c, { reads: 3, searches: 4, mapCalls: 1, shell: 6 })
  assert.match(countsLine(c), /1 code-map lookups, 3 file reads, 4 searches, 6 shell commands in all/)
  assert.equal(countsLine(undefined), '')
})

test('the map runs offline, with none of the worker\'s own environment', () => {
  const env = mapEnv({ PATH: '/bin', HOME: '/home/alfred', ALFRED_SECRET: 'x', HTTPS_PROXY: 'http://p' })
  assert.equal(env.PATH, '/bin')
  assert.equal(env.HF_HUB_OFFLINE, '1')
  assert.equal(env.ALFRED_SECRET, undefined)
  assert.equal(env.HTTPS_PROXY, undefined)
})

function fakeRunner() {
  const calls = []
  let release = []
  const run = (args, cwd) => new Promise(resolve => {
    calls.push({ args: args.join(' '), cwd })
    release.push(resolve)
  })
  const finishAll = async () => {
    for (let i = 0; i < 10; i++) {
      const r = release; release = []
      r.forEach(f => f())
      await new Promise(res => setImmediate(res))
    }
  }
  return { calls, run, finishAll, pending: () => release.length }
}

test('calls for one checkout never overlap, and a burst of edits folds into one refresh', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  const f = fakeRunner()
  const map = new CodeMap({ run: f.run })
  const built = map.build(repo)
  await new Promise(res => setImmediate(res))
  assert.equal(f.calls.length, 1, 'the build is running')
  // Three edits while the build runs: one refresh waits behind it.
  const r1 = map.refresh(repo)
  const r2 = map.refresh(repo)
  const r3 = map.refresh(repo)
  assert.equal(r1, r2)
  assert.equal(r2, r3)
  assert.equal(f.calls.length, 1, 'nothing overlaps the build')
  mkdirSync(join(repo, MAP_DIR), { recursive: true })
  writeFileSync(join(repo, MAP_DIR, 'graph.db'), '')
  f.pending() && (await f.finishAll())
  assert.deepEqual((await built).ok, true)
  assert.deepEqual((await r1).ok, true)
  assert.deepEqual(f.calls.map(c => c.args), ['build -q', 'update -q'])
})

test('an edit after a refresh has started queues another one', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  mkdirSync(join(repo, MAP_DIR), { recursive: true })
  writeFileSync(join(repo, MAP_DIR, 'graph.db'), '')
  const f = fakeRunner()
  const map = new CodeMap({ run: f.run })
  const a = map.refresh(repo)
  await new Promise(res => setImmediate(res))
  assert.equal(f.calls.length, 1)
  const b = map.refresh(repo)
  assert.notEqual(a, b, 'the running refresh may miss this edit')
  await f.finishAll()
  await a; await b
  assert.deepEqual(f.calls.map(c => c.args), ['update -q', 'update -q'])
})

test('with no map yet, a refresh builds one; a failure is tried once more, then reported, not thrown', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  const seen = []
  const map = new CodeMap({ retryDelayMs: 0, run: async args => { seen.push(args.join(' ')); throw new Error('spawn code-review-graph ENOENT\nmore') } })
  const r = await map.refresh(repo)
  assert.deepEqual(seen, ['build -q', 'build -q'])
  assert.equal(r.ok, false)
  assert.equal(r.error, 'spawn code-review-graph ENOENT')
  assert.equal(map.isBehind(repo), true)
})

test('a busy lock (exit 75) is said plainly, retried, and the map is current again after', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  prepareMapDir(repo)
  writeFileSync(join(repo, MAP_DIR, 'graph.db'), '')
  let n = 0
  const results = []
  const map = new CodeMap({ retryDelayMs: 0, run: async () => { if (n++ === 0) throw new MapError('Skipped: another update is running', MAP_BUSY) } })
  const first = map.refresh(repo, false)
  results.push(await first)
  assert.match(results[0].error, /another writer held the map's lock/)
  assert.equal(results[0].code, MAP_BUSY)
  assert.equal(map.isBehind(repo), true)
  assert.equal((await map.refresh(repo)).ok, true)
  assert.equal(map.isBehind(repo), false)
})

test('full builds take turns across checkouts', async () => {
  const a = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  const b = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  let running = 0, most = 0
  const map = new CodeMap({ run: async () => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 20)); running-- } })
  await Promise.all([map.build(a), map.build(b)])
  assert.equal(most, 1)
})

test('idle waits for an update in flight, but never longer than its cap', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  const f = fakeRunner()
  const map = new CodeMap({ run: f.run })
  assert.equal(await map.idle(repo, 10), true, 'nothing running')
  void map.build(repo)
  await new Promise(res => setImmediate(res))
  assert.equal(await map.idle(repo, 20), false, 'capped')
  await f.finishAll()
  assert.equal(await map.idle(repo, 1000), true)
})

test('only the worker may write the map: Alfred\'s build, update, install, watch, serve are refused; lookups are not', () => {
  for (const c of ['code-review-graph build', 'code-review-graph update -q', 'cd x && code-review-graph install --platform claude-code', 'code-review-graph watch', 'code-review-graph serve', 'code-review-graph mcp', 'code-review-graph embed']) {
    assert.match(mapRefusal(c) ?? '', /is not for you: the worker builds and updates the map itself: it updates when you ask it/, c)
  }
  for (const c of ['code-review-graph impact --files a.ts --detail-level compact', 'code-review-graph query callers_of x', 'code-review-graph search room', 'code-review-graph detect-changes --base main --brief', 'grep -rn "code-review-graph build" docs']) {
    assert.equal(mapRefusal(c), undefined, c)
  }
})

test('the tool description, the docs, and the skill say when the map updates, not "after every edit"', () => {
  const index = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8')
  const docs = readFileSync(fileURLToPath(new URL('../../../docs/alfred.md', import.meta.url)), 'utf8')
  const skill = readFileSync(fileURLToPath(new URL('../skills/code-map/SKILL.md', import.meta.url)), 'utf8')
  assert.match(index, /kept current by the worker: it updates when you ask it, after a quiet minute, and before the receipt/)
  assert.match(docs, /and updates it when he asks it, after a quiet minute, and before the receipt/)
  assert.match(skill, /updates it when you ask it, after a quiet minute, and before the receipt/)
  assert.doesNotMatch(index, /after every edit/)
  assert.doesNotMatch(docs, /after every edit/)
  assert.doesNotMatch(skill, /after every edit/)
})

test('the reason for a failure is the first real line of stderr', () => {
  assert.equal(reasonOf('INFO: Parsing\nError: database disk image is malformed\n', 'Command failed: x build -q'), 'Error: database disk image is malformed')
  assert.equal(reasonOf('', 'Command failed: x build -q\nmore'), 'Command failed: x build -q')
})

test('the map folder keeps itself out of git before the tool ever runs', () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  const lock = prepareMapDir(repo)
  assert.equal(existsSync(lock), true)
  assert.equal(lock.endsWith(join(MAP_DIR, MAP_LOCK)), true)
  assert.match(readFileSync(join(repo, MAP_DIR, '.gitignore'), 'utf8'), /^\*$/m)
})

test('switched off, nothing runs', async () => {
  const map = new CodeMap({ enabled: false, run: async () => { throw new Error('must not run') } })
  assert.equal((await map.build('/x')).ok, false)
  assert.equal((await map.refresh('/x')).ok, false)
})

test('the real tool: build, an edit, then the edit is in the map', { skip: !process.env.CRG_BIN && 'set CRG_BIN to run' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-map-real-'))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.ts'), 'export function helper(x: number): number { return x + 1 }\n')
  writeFileSync(join(repo, 'b.ts'), "import { helper } from './a'\nexport function main(): number { return helper(1) }\n")
  const git = (...a) => execFileSync('git', a, { cwd: repo, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed')
  const map = new CodeMap({ bin: process.env.CRG_BIN, env: { ...process.env, HOME: dir } })
  const built = await map.build(repo)
  assert.equal(built.ok, true, built.error)
  assert.equal(existsSync(join(repo, MAP_DIR, 'graph.db')), true)
  assert.equal(String(git('status', '--porcelain')), '', 'the map never shows in git status')
  writeFileSync(join(repo, 'c.ts'), "import { helper } from './a'\nexport function other(): number { return helper(2) }\n")
  const r = await map.refresh(repo)
  assert.equal(r.ok, true, r.error)
  const out = String(execFileSync(process.env.CRG_BIN, ['query', 'callers_of', 'helper'], { cwd: repo, env: mapEnv({ ...process.env, HOME: dir }) }))
  assert.match(out, /b\.ts/)
  assert.match(out, /c\.ts/, 'the new caller is in the map after the refresh')
})

test('code_map questions become the tool\'s commands; options and unknown asks are refused', () => {
  assert.deepEqual(lookupArgs('callers', 'startMap'), ['query', 'callers_of', 'startMap'])
  assert.deepEqual(lookupArgs('file', 'src/a.ts'), ['query', 'file_summary', 'src/a.ts'])
  assert.deepEqual(lookupArgs('impact', 'a.ts, b.ts'), ['impact', '--files', 'a.ts', 'b.ts', '--detail-level', 'standard'])
  assert.deepEqual(lookupArgs('search', 'room tile'), ['search', 'room tile', '--limit', '25'])
  assert.deepEqual(lookupArgs('changes', ''), ['detect-changes', '--base', 'main', '--brief'])
  assert.ok('error' in lookupArgs('callers', '--repo /etc'))
  assert.ok('error' in lookupArgs('callers', 'a b'))
  assert.ok('error' in lookupArgs('impact', ''))
  assert.ok('error' in lookupArgs('build', ''))
})

test('answers are cut to short lines with paths relative to the checkout', () => {
  const repo = '/work/jobs/j1/repo'
  const json = JSON.stringify({ status: 'ok', summary: `Found 1 for callers_of('${repo}/src/a.ts::f')`, results: [
    { kind: 'Function', name: 'g', file_path: `${repo}/src/b.ts`, line_start: 3, line_end: 9, call_site: { line: 5 } },
    { importer: `${repo}/src/c.ts`, file: `${repo}/src/c.ts` },
  ] })
  const out = compactAnswer(json, repo)
  assert.equal(out, "Found 1 for callers_of('src/a.ts::f')\n- g (Function) src/b.ts:3-9, call at 5\n- src/c.ts")
  const impact = compactAnswer(JSON.stringify({ status: 'ok', summary: 's', impacted_nodes: [
    { kind: 'Function', name: 'low', file_path: `${repo}/x.ts`, line_start: 1, impact_score: 0.1 },
    { kind: 'Function', name: 'high', file_path: `${repo}/y.ts`, line_start: 2, impact_score: 0.9 },
  ], impacted_files: [`${repo}/y.ts`] }), repo)
  assert.match(impact, /high[\s\S]*low/, 'most affected first')
  assert.match(impact, /Other files affected: y\.ts/)
  assert.match(compactAnswer('Analyzed 2 files\n┌── box ──┐\n│ x │\n└──┘', repo), /^Analyzed 2 files$/)
  assert.match(compactAnswer('x'.repeat(9000), repo, 100), /cut: ask a narrower question/)
})

test('askMap: no graph yet, a busy lock and a failure are said plainly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-map-ask-'))
  assert.match((await askMap(async () => 'never', dir, 'search', 'x')).text, /not built yet/)
  mkdirSync(join(dir, MAP_DIR), { recursive: true })
  writeFileSync(join(dir, MAP_DIR, 'graph.db'), '')
  const ok = await askMap(async (args) => JSON.stringify({ status: 'ok', summary: args.join(' ') }), dir, 'tests', 'f')
  assert.deepEqual([ok.ok, ok.text], [true, 'query tests_for f'])
  const busy = await askMap(async () => { throw new MapError('locked', MAP_BUSY) }, dir, 'search', 'x')
  assert.deepEqual([busy.ok, /still being built or updated/.test(busy.text)], [false, true])
  const bad = await askMap(async () => { throw new MapError('boom', 1) }, dir, 'search', 'x')
  assert.match(bad.text, /could not answer \(boom\)/)
})

test('a plan\'s files to change: existing paths only, from its own section', () => {
  const plan = '## Goal\nsee `server/x.ts`\n\n## Files to change\n- `server/relay/src/a.ts`: add\n- server/relay/test/new.test.mjs (new)\n- ./server/relay/src/b.ts\n\n## Tests\n`server/y.ts`'
  const have = new Set(['server/relay/src/a.ts', 'server/relay/src/b.ts', 'server/x.ts', 'server/y.ts'])
  assert.deepEqual(planFiles(plan, p => have.has(p)), ['server/relay/src/a.ts', 'server/relay/src/b.ts'])
  assert.deepEqual(planFiles('## Goal\nnothing', () => true), [])
})

test('the receipt says how the map fared, so "never there" and "ignored" look different', () => {
  assert.equal(mapStatusLine(false, undefined), 'Code map: off in this box.')
  assert.equal(mapStatusLine(true, undefined), 'Code map: its first build had not finished; no updates.')
  const m = emptyMapStats()
  m.build = { ok: true, ms: 9800 }; m.updates = 3; m.failed = 1; m.lastError = 'timeout'
  assert.equal(mapStatusLine(true, m), 'Code map: built in 9.8 s; 3 updates after edits, 1 failed (last: timeout).')
  assert.match(mapStatusLine(true, { build: { ok: false, ms: 1, error: 'no python' }, updates: 0, failed: 0 }), /first build FAILED \(no python\)/)
  const c = emptyCounts()
  countCall(c, 'code_map', { ask: 'callers', target: 'f' })
  assert.equal(c.mapCalls, 1)
})

test('the real tool through code_map: callers and impact', { skip: !process.env.CRG_BIN && 'set CRG_BIN to run' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-map-real-'))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.ts'), 'export function helper(x: number): number { return x + 1 }\n')
  writeFileSync(join(repo, 'b.ts'), "import { helper } from './a'\nexport function main(): number { return helper(1) }\n")
  const git = (...a) => execFileSync('git', a, { cwd: repo, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed')
  const env = { ...process.env, HOME: dir }
  assert.equal((await new CodeMap({ bin: process.env.CRG_BIN, env }).build(repo)).ok, true)
  const read = defaultReader(process.env.CRG_BIN, mapEnv(env))
  const callers = await askMap(read, repo, 'callers', 'helper')
  assert.equal(callers.ok, true, callers.text)
  assert.match(callers.text, /- main \(Function\) b\.ts:2/)
  assert.doesNotMatch(callers.text, new RegExp(repo))
  const impact = await askMap(read, repo, 'impact', 'a.ts')
  assert.equal(impact.ok, true, impact.text)
  assert.match(impact.text, /main/)
})

test('DeepSeek #1: options before the subcommand do not hide a writer; only reading subcommands pass', () => {
  for (const c of ['code-review-graph --repo . update', 'code-review-graph --data-dir /tmp/x install', 'code-review-graph -v build', 'code-review-graph --repo=. serve', 'code-review-graph refactor rename a b', 'code-review-graph', 'code-review-graph --repo .']) {
    assert.ok(mapRefusal(c), c)
  }
  for (const c of ['code-review-graph --help', 'code-review-graph -v', 'code-review-graph status', 'code-review-graph query --repo . callers_of build', 'code-review-graph flows']) {
    assert.equal(mapRefusal(c), undefined, c)
  }
})

test('DeepSeek #2: a timed-out run is killed with everything under it (no orphan keeps the lock)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-map-group-'))
  const pidFile = join(dir, 'pid')
  const t0 = Date.now()
  await assert.rejects(runGroup('sh', ['-c', `sleep 30 & echo $! > ${pidFile}; wait`], { cwd: dir, env: process.env, timeoutMs: 500 }), e => e.code === 'timeout')
  assert.ok(Date.now() - t0 < 5000)
  await new Promise(r => setTimeout(r, 200))
  const pid = Number(readFileSync(pidFile, 'utf8'))
  // Killed means gone or a zombie waiting for init to reap it (state Z): either way it holds no lock.
  const state = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2] : 'gone'
  assert.ok(state === 'gone' || state === 'Z', `the grandchild (sleep 30) is gone too, state ${state}`)
  assert.equal(await runGroup('sh', ['-c', 'echo hi'], { cwd: dir, env: process.env, timeoutMs: 5000 }), 'hi\n')
  await assert.rejects(runGroup('sh', ['-c', 'echo bad >&2; exit 3'], { cwd: dir, env: process.env, timeoutMs: 5000 }), e => e.code === 3 && /bad/.test(e.message))
  assert.equal(LOCK_WAIT_S, 15)
})

test('DeepSeek #11: a symlinked map folder is replaced, never written through', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-map-link-'))
  const repo = join(dir, 'repo')
  const elsewhere = join(dir, 'elsewhere')
  mkdirSync(repo); mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(repo, MAP_DIR))
  prepareMapDir(repo)
  assert.equal(lstatSync(join(repo, MAP_DIR)).isSymbolicLink(), false)
  assert.equal(existsSync(join(elsewhere, MAP_LOCK)), false, 'nothing written outside the checkout')
  assert.equal(existsSync(join(repo, MAP_DIR, MAP_LOCK)), true)
})

test('DeepSeek #7 and the null guard: "no graph" reads as still building; JSON null does not throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-map-nograph-'))
  mkdirSync(join(dir, MAP_DIR), { recursive: true })
  writeFileSync(join(dir, MAP_DIR, 'graph.db'), '')
  const r = await askMap(async () => { throw new MapError('sqlite3.OperationalError: no such table: nodes', 1) }, dir, 'search', 'x')
  assert.match(r.text, /still being built/)
  assert.equal(compactAnswer('null', dir), 'null')
})

const tick = (ms = 0) => new Promise(res => setTimeout(res, ms))

test('lazy updates: edits only mark the map stale; one update after a quiet spell, for every edit', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-lazy-'))
  const calls = []
  const map = new CodeMap({ run: async (args) => { calls.push(args.join(' ')) }, quietMs: 60 })
  const seen = []
  for (let i = 0; i < 20; i++) map.markStale(repo, r => seen.push(r.ok))
  assert.equal(map.isStale(repo), true)
  await tick(20)
  assert.equal(calls.length, 0, 'nothing runs while edits keep coming')
  await tick(120)
  assert.deepEqual(calls, ['build -q'], 'one run for twenty edits (a build: there was no graph yet)')
  assert.equal(map.isStale(repo), false)
  assert.equal(seen.length, 20)
})

test('lazy updates: a lookup brings a stale map up to date first; busy checkouts wait', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-lazy2-'))
  mkdirSync(join(repo, MAP_DIR), { recursive: true }); writeFileSync(join(repo, MAP_DIR, 'graph.db'), '')
  const calls = []
  let busy = true
  const map = new CodeMap({ run: async (args) => { calls.push(args.join(' ')) }, quietMs: 30, maxDeferMs: 10_000, busy: () => busy })
  map.markStale(repo)
  await tick(120)
  assert.equal(calls.length, 0, 'a running test command holds the update back')
  assert.equal(await map.fresh(repo, 1000), true, 'a lookup does not wait for the quiet spell')
  assert.deepEqual(calls, ['update -q'])
  map.markStale(repo)
  busy = false
  await tick(80)
  assert.deepEqual(calls, ['update -q', 'update -q'], 'once the command is done, the quiet update runs')
  map.markStale(repo); map.drop(repo)
  await tick(80)
  assert.equal(calls.length, 2, 'a dropped checkout leaves no timer behind')
})

test('lazy updates: a busy checkout is not held back past maxDeferMs', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-lazy3-'))
  const calls = []
  const map = new CodeMap({ run: async (args) => { calls.push(args.join(' ')) }, quietMs: 20, maxDeferMs: 60, busy: () => true })
  map.markStale(repo)
  await tick(200)
  assert.equal(calls.length, 1)
})

test('map runs are low priority: nice 19 and idle-class disk, when the tools exist', () => {
  assert.deepEqual(lowPriority(['flock', ['-x', 'l', 'crg', 'update']], '/usr/bin/nice', '/usr/bin/ionice'), ['/usr/bin/nice', ['-n', '10', '/usr/bin/ionice', '-c', '2', '-n', '7', '-t', 'flock', '-x', 'l', 'crg', 'update']])
  assert.deepEqual(lowPriority(['crg', ['q']], null, null), ['crg', ['q']])
})

test('the receipt says whether the build brief got the map\'s answer', () => {
  assert.equal(mapStatusLine(true, { build: { ok: true, ms: 1000 }, updates: 2, failed: 0, brief: "the map's impact of 3 plan files was included (2.1 s)" }),
    "Code map: built in 1.0 s; 2 updates after edits, 0 failed; build brief: the map's impact of 3 plan files was included (2.1 s).")
})

test('a build that did not finish leaves no half map: the next refresh builds again, not update', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-unbuilt-'))
  const calls = []
  let fail = true
  const map = new CodeMap({
    run: async (args) => {
      calls.push(args.join(' '))
      // A killed build has already written part of graph.db.
      mkdirSync(join(repo, MAP_DIR), { recursive: true }); writeFileSync(join(repo, MAP_DIR, 'graph.db'), 'half')
      if (fail) throw new MapError('timed out after 600 s', 'timeout')
    },
    retryDelayMs: 1,
  })
  assert.equal((await map.build(repo)).ok, false)
  fail = false
  assert.equal((await map.refresh(repo)).ok, true)
  assert.deepEqual(calls, ['build -q', 'build -q'], 'the half-written map is rebuilt')
  assert.equal((await map.refresh(repo)).ok, true)
  assert.deepEqual(calls.at(-1), 'update -q', 'once built, edits update it')
})

test('the code a plan copies: named outside Files to change, resolved to one tracked file, tests left out', async () => {
  const { planModels, testsBeside } = await import('../src/codemap.ts')
  const tracked = ['server/relay/src/memory-info.ts', 'server/relay/src/index.ts', 'server/relay/test/memory-info.test.mjs', 'server/relay/src/disk-info.ts', 'a/x.ts', 'b/x.ts']
  const plan = '## Goal\nAdd `process_info`, same pattern as memory_info.\n\n## Files to change\n- server/relay/src/process-info.ts (new)\n- server/relay/src/index.ts\n\n## Approach\nMirror `memory-info.ts`; see x.ts and memory-info.test.mjs.\n'
  assert.deepEqual(planModels(plan, tracked, ['server/relay/src/index.ts']), ['server/relay/src/memory-info.ts'])
  assert.deepEqual(planModels('## Approach\nlike disk_info and server/relay/src/index.ts\n', tracked, ['server/relay/src/index.ts']), ['server/relay/src/disk-info.ts'])
  assert.deepEqual(planModels('## Approach\nnothing to copy\n', tracked, []), [])
  assert.equal(planModels('## Approach\nmemory_info disk_info index.ts\n', tracked, []).length, 2)
  assert.deepEqual(testsBeside('server/relay/src/memory-info.ts', tracked), ['server/relay/test/memory-info.test.mjs'])
  assert.deepEqual(testsBeside('a/x.ts', tracked), [])
})
