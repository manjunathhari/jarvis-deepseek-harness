// Unit tests for Alfred's code map: who runs it when, and what the receipt counts.
// Set CRG_BIN to a code-review-graph binary to also run the real tool on a tiny repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CodeMap, MAP_DIR, countCall, countsLine, emptyCounts, isMapCall, mapEnv } from '../src/codemap.ts'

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
  assert.match(countsLine(c), /1 code-map lookups, 3 file reads, 4 searches, 6 shell commands/)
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

test('with no map yet, a refresh builds one; a failure is reported, not thrown', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'alfred-map-'))
  const seen = []
  const map = new CodeMap({ run: async args => { seen.push(args.join(' ')); throw new Error('spawn code-review-graph ENOENT\nmore') } })
  const r = await map.refresh(repo)
  assert.deepEqual(seen, ['build -q'])
  assert.equal(r.ok, false)
  assert.equal(r.error, 'spawn code-review-graph ENOENT')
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
