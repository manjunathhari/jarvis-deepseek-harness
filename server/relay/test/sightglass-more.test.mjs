// Sightglass's later kinds: now, resources, code, changes, secrets, sessions, trace. One test per
// acceptance item (A1-A8, docs/sightglass.md), plus the pieces. No real platform: a temp DSH home,
// a real ErrorBook, a fake Alfred (worker and gate answers), a hand-driven clock.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ErrorBook } from '../src/errors.ts'
import { Board, BASE, handle, readSettings } from '../src/sightglass.ts'
import { KINDS, check } from '../src/sightglass-questions.ts'
import { MORE_KINDS, declaredLimits, readSessions, renderNow, verdictOf, windowKindOf } from '../src/sightglass-kinds.ts'
import { githubExpiry, nowLive, prStates, readCode, resourceFacts, secretRows } from '../src/sightglass-sources.ts'
import { ChangeJournal, diff, keptValue, takeSnapshot } from '../src/changes.ts'
import { Surfaces } from '../src/surfaces.ts'
import { cgroupUse } from '../src/cgroup.ts'

const T0 = Date.parse('2026-12-10T12:00:00Z')
const HOUR = 3_600_000
const src = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
const COMPOSE = new URL('../../compose.yaml', import.meta.url).pathname
const PLANTED = {
  DEEPSEEK_API_KEY: 'sk-deepseekPLANTED0123456789abcdef',
  JARVIS_DEVICE_TOKENS: 'mypc:devtokPLANTED9876543210,phone:devtok2PLANTED111',
  ALFRED_SECRET: 'alfredSECRETplanted-0011223344',
  JARVIS_MEMORY_TOKEN: 'memTOKENplanted-55667788',
  YOUTUBE_API_KEY: 'AIzaPLANTEDyoutubeKEY00000000000',
}
const GH_TOKEN = 'ghp_PLANTEDgithubTOKEN000000000000000000'
const PAGE = 'a'.repeat(32)
const post = (board, path, body = {}) => handle(board, {
  method: 'POST', url: `${BASE}${path}`, body: JSON.stringify(body),
  headers: { cookie: `sg_page=${PAGE}`, 'content-type': 'application/json', host: 'jarvis-brain.ts.net', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130' },
})
const openIt = board => JSON.parse(post(board, '/session', {}).body).session.id

/** The repository as the gate's mirror holds it. */
const REPO = {
  'server/morning/src/tiles.rs': 'pub const SPORT: &str = "t-sport";\nfn tile() {}\n',
  'server/relay/src/morning.ts': "const TILE_TYPES = ['weather', 'sport'] as const\nconst id = 't-sport'\n// the tile registry\n",
  'docs/sightglass.md': '# Sightglass\n\nThe board.\n',
}

/** A fake Alfred: the worker's /resources and the gate's /board/* routes, each call recorded. */
function fakeAlfred(opts = {}) {
  const calls = []
  const read = async (which, path) => {
    calls.push(`${which} GET ${path}`)
    if (opts.off) throw new Error('connect ECONNREFUSED')
    const url = new URL(path, 'http://x')
    if (which === 'worker' && url.pathname === '/resources') return { status: 200, body: { ok: true, cpuLimit: 2, cpuWeight: 10, cpuUsed: 1.93, memLimit: 5 * 1024 ** 3, memUsed: 3.1 * 1024 ** 3, source: 'cgroup v2' } }
    if (which === 'gate' && url.pathname === '/board/ci') {
      return { status: 200, body: { ok: true, runs: [
        { name: 'Server (gate, relay, image)', status: 'in_progress', conclusion: null, started: '2026-12-10T11:50:00Z', updated: '2026-12-10T11:55:00Z', number: 400 },
        { name: 'Server (gate, relay, image)', status: 'completed', conclusion: 'success', started: '2026-12-10T10:00:00Z', updated: '2026-12-10T10:17:30Z', number: 399, sha: 'b32e421' },
        { name: 'Windows app (Tauri installer)', status: 'completed', conclusion: 'success', started: '2026-12-10T09:00:00Z', updated: '2026-12-10T09:21:05Z', number: 310 },
      ] } }
    }
    if (which === 'gate' && url.pathname === '/board/prs') {
      const merged = { 48: true, 57: true }
      return { status: 200, body: { ok: true, prs: url.searchParams.get('numbers').split(',').map(Number).map(n => ({ number: n, state: merged[n] ? 'closed' : 'open', merged: !!merged[n], merged_at: merged[n] ? '2026-12-07T01:24:00Z' : null })) } }
    }
    if (which === 'gate' && url.pathname === '/board/secrets') {
      return { status: 200, body: { ok: true, github: { set: true, checked: true, status: 200, expires: '2027-03-01 00:00:00 UTC' }, model: { set: true, provider: 'DeepSeek' }, relay_secret: { set: true }, memory: { set: true } } }
    }
    if (which === 'gate' && url.pathname === '/board/code') {
      const op = url.searchParams.get('op')
      const base = { ok: true, commit: 'f1df2d1abc', branch: 'main', stale: false }
      const p = url.searchParams.get('path') ?? ''
      if (op === 'files') { const files = Object.keys(REPO).filter(f => f.startsWith(p)); return { status: 200, body: { ...base, files, total: files.length } } }
      if (op === 'grep') {
        const t = url.searchParams.get('text').toLowerCase()
        const hits = Object.entries(REPO).flatMap(([f, body]) => body.split('\n').flatMap((l, i) => (l.toLowerCase().includes(t) ? [{ path: f, line: i + 1, text: l }] : [])))
        return { status: 200, body: { ...base, hits, total: hits.length } }
      }
      if (op === 'read') {
        if (!(p in REPO)) return { status: 404, body: { ok: false, error: 'no such file on main' } }
        const lines = REPO[p].split('\n').filter((l, i, a) => i < a.length - 1 || l !== '')
        const from = Number(url.searchParams.get('from') ?? 1)
        const to = Number(url.searchParams.get('to') ?? from + 49)
        return { status: 200, body: { ...base, path: p, from, total: lines.length, lines: lines.slice(from - 1, to) } }
      }
      return { status: 400, body: { ok: false, error: 'the board only reads code' } }
    }
    return { status: 404, body: { ok: false, error: 'not found' } }
  }
  return { read, calls }
}

function job(id, state, extra = {}) {
  return { id, request: `PRIVATE user words for ${id}`, trusted: false, state, note: '', rounds: 1, plans: [{ version: 2 }], seq: 0, createdAt: T0 - 30 * 60_000, updatedAt: T0 - 2 * 60_000, ...extra }
}

function fixture(opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sightglass-more-'))
  const profile = join(home, 'profiles', 'jarvis')
  mkdirSync(join(profile, 'node_modules', 'jarvis-dsh-relay'), { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'jarvis-dsh-relay': 'file:x' }, dsh: { profile: { bundles: ['jarvis-dsh-relay'] } } }))
  writeFileSync(join(profile, 'node_modules', 'jarvis-dsh-relay', 'package.json'), JSON.stringify({ version: '0.1.0-c383a2c032b56' }))
  const clock = { t: T0 }
  const book = new ErrorBook(join(home, 'errors'), { now: () => clock.t })
  const alfred = fakeAlfred(opts.alfred)
  const state = {
    jobs: opts.jobs ?? [],
    cards: [],
    helpers: [],
    words: [900, 1100, 3500],
  }
  const env = { DSH_HOME: home, JARVIS_ERRORS: '1', ...PLANTED, ...opts.env }
  const surfaces = new Surfaces()
  const journal = new ChangeJournal(home, { env, profileDir: profile, dshVersion: () => '0.2.2-rc.5', now: () => clock.t, model: () => ({ provider: 'deepseek', id: 'deepseek-v4-flash' }) })
  const checks = [
    { id: 'relay.up', scope: 'relay', title: 'relay', run: () => ({ status: 'ok', detail: 'up' }) },
    { id: 'room.service', scope: 'room', title: 'room', run: () => ({ status: 'fail', detail: 'the morning service did not answer' }) },
    { id: 'room.player', scope: 'room', title: 'Room player', run: () => (opts.roomOpen ? { status: 'ok', detail: 'playing, sound on' } : { status: 'skipped', detail: 'the room is closed' }) },
  ]
  const settings = readSettings({}, home)
  const board = new Board({
    settings, now: () => clock.t, tickMs: 0, report: e => book.add([e]),
    deps: {
      now: () => clock.t, tool: () => false, env, book: () => book,
      health: () => checks,
      profileDir: profile,
      live: () => nowLive({
        now: () => clock.t, jobs: () => state.jobs, helpers: () => state.helpers, cards: () => state.cards,
        firstWords: () => state.words, budgetMs: 2000,
      }),
      resources: () => resourceFacts({
        own: async () => ({ cpuLimit: null, memLimit: null, cpuUsed: 0.42, memUsed: 780 * 1024 ** 2, source: 'cgroup v2' }),
        alfred: alfred.read, jobs: () => state.jobs, commit: 'b32e421a007f',
      }),
      composeFile: COMPOSE,
      code: q => readCode(alfred.read, q),
      prs: numbers => prStates(alfred.read, numbers),
      changes: hours => journal.read(hours),
      secrets: () => secretRows({ env, cookies: () => ({ set: true, youtube: 18, loginExpiresMs: Date.parse('2027-06-01T00:00:00Z') }), alfred: alfred.read, now: () => clock.t }),
      trace: {
        health: () => checks, windows: () => surfaces.windows(), clients: () => surfaces.clients(), refusals: () => surfaces.refusals(),
        windowKinds: ['note', 'web', 'artifact', 'morning', 'work'], book: () => book,
      },
    },
  })
  return { home, profile, clock, book, alfred, state, env, surfaces, journal, board, checks }
}

/** Every file under a folder (but the board's own session logs), with a hash of its bytes. */
function tree(dir, skip = /sightglass[\\/]sessions|errors\.db-(wal|shm)$/) {
  const out = {}
  const walk = d => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (skip.test(p)) continue
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else out[p] = `${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`
    }
  }
  walk(dir)
  return out
}

// ── the kinds list ───────────────────────────────────────────────────────

test('the board answers sixteen kinds; each new one checks its parameters', () => {
  assert.deepEqual(KINDS.slice(9), [...MORE_KINDS])
  assert.equal(KINDS.length, 16)
  for (const k of ['now', 'resources', 'secrets']) {
    assert.deepEqual(check(k, {}), { ok: true, params: {} })
    assert.match(check(k, { name: 'x' }).refusal, new RegExp(`"${k}" takes no parameters`))
  }
  assert.deepEqual(check('changes', {}), { ok: true, params: { hours: 24 } })
  assert.equal(check('changes', { hours: 500 }).ok, false)
  assert.deepEqual(check('sessions', {}), { ok: true, params: { limit: 5 } })
  assert.equal(check('sessions', { session: '../../etc' }).ok, false)
  assert.equal(check('trace', {}).ok, false)
  assert.equal(check('trace', { item: 'room player; rm -rf' }).ok, false)
  assert.deepEqual(check('code', { op: 'read', path: 'docs/a.md', from: 10, to: 900 }), { ok: true, params: { op: 'read', path: 'docs/a.md', from: 10, to: 59 } })
  for (const path of ['../x', '/etc/passwd', 'a/../b', '-c', 'a//b']) assert.equal(check('code', { op: 'files', path }).ok, false, path)
})

// ── J-34 (Jeeves, 14 Dec): refusals that help Dan correct himself, never echoing his input ──

test('J-34: a leading-slash repository path is read as relative; system and escaping paths are still refused', () => {
  assert.deepEqual(check('code', { op: 'read', path: '/server/relay/src/index.ts' }), { ok: true, params: { op: 'read', path: 'server/relay/src/index.ts', from: 1, to: 50 } })
  assert.deepEqual(check('code', { op: 'files', path: '//docs' }), { ok: true, params: { op: 'files', path: 'docs' } })
  // Dan's two refusals of 13 Dec (lines 154, 157): "." is the repository's top.
  assert.deepEqual(check('code', { op: 'files', path: '.' }), { ok: true, params: { op: 'files' } })
  assert.deepEqual(check('code', { op: 'grep', path: './', text: 'quality' }), { ok: true, params: { op: 'grep', text: 'quality' } })
  assert.deepEqual(check('code', { op: 'read', path: './docs/a.md' }), { ok: true, params: { op: 'read', path: 'docs/a.md', from: 1, to: 50 } })
  assert.match(check('code', { op: 'read', path: '.' }).refusal, /"code" read needs path/)
  for (const path of ['./../x', 'a/./b', '../x']) assert.equal(check('code', { op: 'files', path }).ok, false, path)
  for (const path of ['/etc/passwd', '/data/dsh/profiles/jarvis', '/home/dan/.ssh', '/../x', '/a/../../b', '/']) {
    const r = check('code', { op: 'files', path })
    assert.equal(r.ok, false, path)
    assert.match(r.refusal, /like server\/relay\/src/)
    assert.ok(!r.refusal.includes(path.slice(1) || '/x'), 'the path is not echoed')
  }
})

test('J-34: a wrong config key gets its place and the nearest allowed keys, and is never repeated', () => {
  const r = check('config', { keys: ['dsh.version', 'model.idd'] })
  assert.equal(r.ok, false)
  assert.equal(r.refusal, 'Refused: the 2nd key (nearest: model.id) is not on the config allowlist. Leave keys out to get them all.')
  assert.ok(!r.refusal.includes('model.idd'))
  // Nothing near: the full list, still without the key.
  const far = check('config', { keys: ['OPENAI_API_KEY'] })
  assert.match(far.refusal, /^Refused: the 1st key is not on the config allowlist\. The board can be asked for: dsh\.version/)
  assert.ok(!far.refusal.includes('OPENAI'))
})

test('J-34: kinds, groups and scopes name their nearest; a parameter for another kind is named only if it is the tool\'s own', () => {
  assert.match(check('helth', {}).refusal, /^Refused: that is not a kind the board answers\. Nearest: health\.$/)
  assert.match(check('moon', {}).refusal, /^Refused: the board answers only these kinds: /)
  assert.match(check('errors', { scope: 'all' }).refusal, /^Refused: "errors" takes only hours, limit \(scope is for other kinds\)\.$/)
  const junk = check('errors', { 'rm -rf': 1 })
  assert.equal(junk.refusal, 'Refused: "errors" takes only hours, limit.')
  const logs = check('logs', { pattern: 'tools' })
  assert.equal(logs.refusal, 'Refused: "logs" needs pattern: startup, plugin, tool or model. Nearest: tool.')
})

// ── A1: now ───────────────────────────────────────────────────────────────

test('A1: "now" gives three sections with counts, "nothing" where empty; a card and a job both appear', async () => {
  const f = fixture()
  openIt(f.board)
  f.state.words = [800, 900]
  const quiet = await f.board.ask('now', {}, 'the user asked what is going on')
  assert.equal(quiet.status, 'ok')
  assert.match(quiet.text, /^WHAT IS HAPPENING: 0\n {2}nothing\nWHAT IS WAITING FOR YOU: 0\n {2}nothing\nWHAT IS BROKEN: 1\n {2}fail {2}room\.service: the morning service did not answer\n/)
  assert.match(quiet.text, /no fatal error in 7 days/)

  // A card is raised and a job starts: both show, with no user words from the job's request.
  f.state.cards.push({ tool: 'fs_write', reason: 'Dan wants to save notes.md in your Dan folder', device: 'mypc', kept: false })
  f.state.jobs.push(job('j21', 'building', { board: { todos: [{ content: 'Write the sport tile tests', status: 'in_progress' }], runs: [], action: 'running npm test' } }))
  f.state.jobs.push(job('j20', 'awaiting_review'))
  f.state.jobs.push(job('j19', 'done', { pr: { number: 114, url: 'u' }, createdAt: T0 - 5 * HOUR, updatedAt: T0 - 3 * HOUR }))
  // Merged on GitHub directly, while Alfred's record still says it waits: not listed as waiting.
  f.state.jobs.push(job('j8', 'done', { pr: { number: 57, url: 'u' }, createdAt: T0 - 50 * HOUR, updatedAt: T0 - 48 * HOUR }))
  f.state.jobs.push(job('j18', 'checking', { question: 'Should the sport tile show cricket or football first?' }))
  f.state.helpers.push({ id: 'h3', role: 'researcher', state: 'running', createdAt: T0 - 40_000, startedAt: T0 - 40_000 })
  f.state.words = [900, 1100, 3500, 3600]
  f.book.add([{ source: 'relay', severity: 'fatal', kind: 'relay.crash', message: 'the relay stopped: out of memory', at: T0 - 2 * HOUR }])
  const busy = await f.board.ask('now', {})
  assert.match(busy.text, /WHAT IS HAPPENING: 4\n/)
  assert.match(busy.text, /Alfred j21: building · step: Write the sport tile tests · last: running npm test \(2 min 0 s ago\)/)
  assert.match(busy.text, /helper h3 \(researcher\): running, 40 s/)
  assert.match(busy.text, /WHAT IS WAITING FOR YOU: 4\n/)
  assert.match(busy.text, /card on mypc: Dan wants to save notes\.md in your Dan folder \[fs_write\]/)
  assert.match(busy.text, /Alfred's plan v2 for j20 waits for your OK on the orb/)
  assert.match(busy.text, /Alfred's pull request #114 \(j19\) waits for your yes to merge/)
  assert.doesNotMatch(busy.text, /#57 \(j8\) waits/)
  assert.match(busy.text, /\(not waiting: #57 \(j8\) was merged on GitHub directly; Alfred's own record still says it waits\)/)
  assert.match(busy.text, /Alfred asks \(j18\): Should the sport tile show cricket or football first\?/)
  assert.match(busy.text, /newest fatal error: 10 Dec 10:00 UTC relay\.crash: the relay stopped: out of memory \[relay\]/)
  assert.match(busy.text, /slow {2}Dan's first word: p95 3\.6 s over 4 replies this hour, over the 2 s budget/)
  assert.doesNotMatch(busy.text, /PRIVATE user words/, 'no message text')
  // A pending proposal on the board is waiting for the user too.
  f.board.propose({ title: 'Pin the morning image', diff: '- a\n+ b', risk: 'low', rationale: 'repeatable builds' })
  assert.match((await f.board.ask('now', {})).text, /WHAT IS WAITING FOR YOU: 5\n[\s\S]*board proposal p_[0-9a-f]{4} \(risk low\): Pin the morning image/)
})

// ── A2: resources ─────────────────────────────────────────────────────────

test('A2: "resources" reports cores, each service\'s limits and use, and the last build and test durations', async () => {
  const f = fixture({ jobs: [job('j17', 'done', { board: { todos: [], runs: [
    { cmd: 'npm test', pass: false, by: 'alfred', at: '2026-12-10T08:00:00Z', ms: 312_000 },
    { cmd: 'npm test', pass: true, by: 'worker', at: '2026-12-10T08:20:00Z', ms: 254_500 },
  ] } })] })
  openIt(f.board)
  const r = await f.board.ask('resources', {})
  assert.equal(r.status, 'ok')
  assert.match(r.text, /^Box: \d+ CPU cores?, [\d.]+ (GB|MB) memory/)
  assert.match(r.text, /from the deployment file in this image \(commit b32e421\)/)
  assert.match(r.text, /alfred +2 of \d+ CPUs, share 768, memory 5g · using 1\.93 CPU, 3\.1 GB \(its cgroup: 2 CPUs, weight 10, memory 5\.0 GB\)/)
  assert.match(r.text, /relay \(Dan: DSH, relay, gate\) +no CPU cap, no memory cap · using 0\.42 CPU, 780 MB/)
  assert.match(r.text, /voice +3 of \d+ CPUs, memory 2g · use not known \(it does not report its use; the relay has no Docker access, by design\)/)
  for (const s of ['browser', 'search', 'memory', 'alfred-gate', 'morning']) assert.match(r.text, new RegExp(`\\n  ${s} +`), s)
  assert.match(r.text, /Server \(gate, relay, image\) +17 min 30 s +success, run 399, b32e421/)
  assert.match(r.text, /Windows app \(Tauri installer\) +21 min 5 s +success, run 310/)
  assert.match(r.text, /j17 npm test +4 min 15 s, passed \(worker\)/)
  assert.match(r.text, /j17 npm test +5 min 12 s, failed \(alfred\)/)
})

test('declared limits come from the real deployment file', () => {
  const d = declaredLimits(readFileSync(COMPOSE, 'utf8'))
  assert.deepEqual(d.alfred, { cpus: 2, shares: 768, mem: '5g' })
  assert.deepEqual(d.voice, { cpus: 3, mem: '2g' })
  assert.deepEqual(d.morning, { cpus: 0.5, shares: 256, mem: '128m' })
  assert.deepEqual(d.jarvis, {})
})

test('resources without Alfred: alfred use and CI are "not known", not guessed', async () => {
  const facts = await resourceFacts({ own: async () => undefined, jobs: () => [] })
  assert.deepEqual(facts.use.find(u => u.service === 'alfred'), { service: 'alfred', why: 'Alfred is off' })
  assert.equal(facts.ci, undefined)
  const off = fakeAlfred({ off: true })
  const f2 = await resourceFacts({ own: async () => undefined, alfred: off.read, jobs: () => [] })
  assert.match(f2.use.find(u => u.service === 'alfred').why, /the worker did not say \(connect ECONNREFUSED\)/)
  assert.deepEqual(f2.ci, { error: 'connect ECONNREFUSED' })
})

test('cgroup: limits and use read from cgroup v2 files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-'))
  writeFileSync(join(root, 'cgroup.controllers'), 'cpu memory')
  writeFileSync(join(root, 'cpu.max'), '200000 100000')
  writeFileSync(join(root, 'cpu.weight'), '10')
  writeFileSync(join(root, 'memory.max'), String(5 * 1024 ** 3))
  writeFileSync(join(root, 'memory.current'), String(1024 ** 3))
  writeFileSync(join(root, 'cpu.stat'), 'usage_usec 1000\n')
  assert.deepEqual(await cgroupUse(0, root), { cpuLimit: 2, cpuWeight: 10, memLimit: 5 * 1024 ** 3, memUsed: 1024 ** 3, source: 'cgroup v2' })
  writeFileSync(join(root, 'cpu.max'), 'max 100000')
  writeFileSync(join(root, 'memory.max'), 'max')
  const open = await cgroupUse(0, root)
  assert.equal(open.cpuLimit, null)
  assert.equal(open.memLimit, null)
  assert.equal(await cgroupUse(0, join(root, 'none')), undefined)
})

// ── A3: code ──────────────────────────────────────────────────────────────

test('A3: "code" finds a known string and reads a named file; a write or run is refused in one line', async () => {
  const f = fixture()
  openIt(f.board)
  const g = await f.board.ask('code', { op: 'grep', text: 't-sport' }, 'where is the sport tile')
  assert.equal(g.status, 'ok')
  assert.match(g.text, /^2 lines contain "t-sport" on main @ f1df2d1abc:\n {2}server\/morning\/src\/tiles\.rs:1 │ pub const SPORT: &str = "t-sport";\n {2}server\/relay\/src\/morning\.ts:2 │ const id = 't-sport'$/)
  const r = await f.board.ask('code', { op: 'read', path: 'server/relay/src/morning.ts' })
  assert.match(r.text, /^server\/relay\/src\/morning\.ts lines 1 to 3 of 3, on main @ f1df2d1abc:\n {2}1 {4}│ const TILE_TYPES/)
  const files = await f.board.ask('code', { op: 'files', path: 'server' })
  assert.match(files.text, /^2 files under server on main/)
  const missing = await f.board.ask('code', { op: 'read', path: 'nope.ts' })
  assert.equal(missing.status, 'unknown')
  assert.match(missing.text, /^Not known: the gate could not read that: no such file on main\.$/)
  const before = f.alfred.calls.length
  for (const p of [{ op: 'write', path: 'a.ts', text: 'x' }, { op: 'run', text: 'rm -rf /' }, { op: 'exec' }, {}]) {
    const no = await f.board.ask('code', p)
    assert.equal(no.status, 'refused')
    assert.equal(no.text, 'Refused: the board only reads code (op files, grep or read); it never writes or runs anything.')
    assert.ok(!no.text.includes('\n'), 'one line')
  }
  assert.equal(f.alfred.calls.length, before, 'a refused request reaches nothing')
  assert.ok(f.alfred.calls.every(c => / GET \//.test(c)), 'only reads')
})

test('code without the gate is "not known"', async () => {
  const f = fixture()
  openIt(f.board)
  delete f.board['deps'].code
  const r = await f.board.ask('code', { op: 'files' })
  assert.equal(r.status, 'unknown')
  assert.match(r.text, /Alfred's gate, and it is off/)
})

// ── A4: changes ───────────────────────────────────────────────────────────

test('A4: "changes" lists the last 24 h of config, plugin and file changes with times', async () => {
  const f = fixture()
  // The last run's snapshot, taken 10 h ago.
  f.clock.t = T0 - 10 * HOUR
  f.journal.look(undefined, true)
  // While the relay was down: a plugin was installed and a key changed.
  mkdirSync(join(f.profile, 'node_modules', 'jarvis-dsh-verify'), { recursive: true })
  writeFileSync(join(f.profile, 'node_modules', 'jarvis-dsh-verify', 'package.json'), JSON.stringify({ version: '0.0.1' }))
  writeFileSync(join(f.profile, 'package.json'), JSON.stringify({ dependencies: { 'jarvis-dsh-relay': 'file:x', 'jarvis-dsh-verify': 'file:y' }, dsh: { profile: { bundles: ['jarvis-dsh-relay', 'jarvis-dsh-verify'] } } }))
  utimesSync(join(f.profile, 'package.json'), (T0 - 5 * HOUR) / 1000, (T0 - 5 * HOUR) / 1000)
  f.env.JARVIS_ERRORS = '0'
  f.env.DEEPSEEK_API_KEY = 'sk-deepseekROTATED999999999999999'
  f.clock.t = T0 - 2 * HOUR
  const found = f.journal.look(JSON.parse(readFileSync(join(f.home, 'jarvis-changes.snapshot.json'), 'utf8')), true)
  assert.ok(found >= 4, readFileSync(join(f.home, "jarvis-changes.jsonl"), "utf8"))
  // A runtime change seen by the 5-minute look.
  f.env.SIGHTGLASS_IDLE_SECONDS = '1200'
  f.clock.t = T0 - 30 * 60_000
  f.journal.look(JSON.parse(readFileSync(join(f.home, 'jarvis-changes.snapshot.json'), 'utf8')), false)
  f.clock.t = T0
  openIt(f.board)
  const r = await f.board.ask('changes', {})
  assert.equal(r.status, 'ok')
  assert.match(r.text, /^\d+ changes in the last 24 h, oldest first \(the journal has looked every 5 min since 10 Dec 02:00 UTC\):/)
  assert.match(r.text, /plugin {2}jarvis-dsh-verify: added: 0\.0\.1 · found at the 10 Dec 10:00 UTC start; changed after 10 Dec 02:00 UTC/)
  assert.match(r.text, /config {2}JARVIS_ERRORS: 1 → 0 · found at the 10 Dec 10:00 UTC start/)
  assert.match(r.text, /config {2}DEEPSEEK_API_KEY: changed \(value not kept: a secret\)/)
  assert.match(r.text, /config {2}SIGHTGLASS_IDLE_SECONDS: added: 1200 · 10 Dec 11:30 UTC\n/)
  assert.match(r.text, /file {4}package\.json: rewritten/)
  assert.doesNotMatch(r.text, /ROTATED|PLANTED/)
  assert.doesNotMatch(readFileSync(join(f.home, 'jarvis-changes.jsonl'), 'utf8') + readFileSync(join(f.home, 'jarvis-changes.snapshot.json'), 'utf8'), /ROTATED|PLANTED/, 'no secret value on disk either')
  const narrow = await f.board.ask('changes', { hours: 1 })
  assert.match(narrow.text, /^1 change in the last 1 h/)
})

test('the journal keeps a fingerprint for a secret, never the value; a first look has no changes', () => {
  assert.match(keptValue('JARVIS_MEMORY_TOKEN', 'memTOKENplanted-55667788'), /^#[0-9a-f]{8}$/)
  assert.equal(keptValue('JARVIS_TIMEZONE', 'Asia/Kolkata'), 'Asia/Kolkata')
  const a = takeSnapshot({ env: { JARVIS_X: '1', PATH: '/bin' }, now: () => 1 })
  assert.deepEqual(a.config, { JARVIS_X: '1' }, 'only the platform\'s own settings')
  const b = takeSnapshot({ env: { JARVIS_X: '2' }, now: () => 2 })
  assert.deepEqual(diff(a, b, false), [{ t: 2, what: 'config', name: 'JARVIS_X', change: '1 → 2' }])
})

// ── A5: secrets ───────────────────────────────────────────────────────────

test('A5: "secrets" names each key and its expiry; no value ever appears', async () => {
  const f = fixture()
  const id = openIt(f.board)
  const r = await f.board.ask('secrets', {})
  assert.equal(r.status, 'ok')
  assert.match(r.text, /DEEPSEEK_API_KEY +set · DeepSeek \(model key\) · in the relay · expiry not known \(the provider does not say\)/)
  assert.match(r.text, /JARVIS_DEVICE_TOKENS +set · Dan's apps \(device tokens\) · in the relay · does not expire/)
  assert.match(r.text, /YOUTUBE_API_KEY +set · Google \(YouTube Data API key\)/)
  assert.match(r.text, /YouTube cookies +set · Google \(a signed-in YouTube session\) · in the relay · expires 1 Jun 2027 \(YouTube can end the session sooner\)/)
  assert.match(r.text, /GitHub token +set · GitHub \(Alfred pushes and reads CI\) · in Alfred's gate · expires 1 Mar 2027/)
  assert.match(r.text, /Alfred's model key +set · DeepSeek \(model key\) · in Alfred's gate/)
  // An expired token says so.
  const close = JSON.parse(post(f.board, `/session/${id}/close`, { reason: 'user' }).body)
  f.clock.t = Date.parse('2027-03-02T00:00:00Z')
  const id2 = openIt(f.board)
  const later = await f.board.ask('secrets', {})
  assert.match(later.text, /GitHub token +set · .* · EXPIRED on 1 Mar 2027/)
  // No value anywhere: the answers, the session logs, the summary.
  const logs = [id, id2].map(x => readFileSync(join(f.home, 'sightglass', 'sessions', `${x}.jsonl`), 'utf8'))
  const everything = [r.text, later.text, ...logs, close.summary ?? ''].join('\n')
  for (const v of [...Object.values(PLANTED), GH_TOKEN, 'devtokPLANTED', 'PLANTED']) assert.ok(!everything.includes(v), `no ${v.slice(0, 12)}…`)
})

test('secrets: a refused GitHub token and a gate that is off are said plainly', async () => {
  const bad = async (which, path) => ({ status: 200, body: { ok: true, github: { set: true, checked: false, status: 401 }, model: { set: false, provider: 'DeepSeek' }, relay_secret: { set: true }, memory: { set: false } } })
  const r = await secretRows({ env: {}, cookies: () => ({ set: false }), alfred: bad, now: () => T0 })
  assert.deepEqual(r.rows.find(x => x.name === 'GitHub token').expires, { kind: 'unknown', why: 'GitHub refused it (401): expired or revoked' })
  const none = await secretRows({ env: {}, cookies: () => ({ set: false }), now: () => T0 })
  assert.equal(none.gate, 'off')
  assert.equal(githubExpiry('2027-03-01 00:00:00 UTC'), Date.parse('2027-03-01T00:00:00Z'))
  assert.equal(githubExpiry('2027-03-01 00:00:00 -0800'), Date.parse('2027-03-01T08:00:00Z'))
  assert.ok(Number.isNaN(githubExpiry('soon')))
})

// ── A6: sessions ──────────────────────────────────────────────────────────

test('A6: "sessions" returns the last five with questions and answers; one from a previous day is readable', async () => {
  const f = fixture()
  const ids = []
  // Seven sessions over two days, each with one question.
  for (let i = 0; i < 7; i++) {
    f.clock.t = T0 - 30 * HOUR + i * 4 * HOUR
    const id = openIt(f.board)
    ids.push(id)
    await f.board.ask(i === 0 ? 'changes' : 'health', {}, i === 0 ? 'what changed overnight' : undefined)
    post(f.board, `/session/${id}/close`, { reason: 'user' })
  }
  f.clock.t = T0
  const id = openIt(f.board)
  // Searchable (asked first, before this session's own answers mention the word).
  const found = await f.board.ask('sessions', { text: 'overnight' })
  assert.match(found.text, new RegExp(`^The last 1 board session that mention "overnight"[\\s\\S]*${ids[0]}`))
  const r = await f.board.ask('sessions', {})
  assert.equal(r.status, 'ok')
  assert.match(r.text, /^The last 5 board sessions, newest first/)
  assert.ok(r.text.includes(`${id} · 10 Dec 12:00 UTC on pc (chrome-win) · open · 1 question`))
  assert.ok(r.text.includes(`${ids[6]} · 10 Dec 06:00 UTC`))
  assert.ok(!r.text.includes(ids[2]), 'only five')
  assert.match(r.text, /health → ok: \[ok\] 1|health → ok: /)
  // The first one, from the day before, in full.
  const old = await f.board.ask('sessions', { session: ids[0] })
  assert.equal(old.status, 'ok')
  assert.match(old.text, new RegExp(`^${ids[0]}: opened 9 Dec 06:00 UTC on pc \\(chrome-win\\), closed 9 Dec 06:00 UTC \\(user\\); 1 question, 0 proposals\\.`))
  assert.match(old.text, /Changes: what altered in the last 24 h → ok \(why: what changed overnight\)/)
  // Searchable.
  const none = await f.board.ask('sessions', { session: 'sg_20250101-0000_abcdef' })
  assert.equal(none.status, 'unknown')
})

// ── A7: trace ─────────────────────────────────────────────────────────────

test('A7: "trace" on a closed room gives a cause; with no record it is "not known"; a working item is fine', async () => {
  const f = fixture()
  openIt(f.board)
  // No window record yet: not known, never a guess.
  const blank = await f.board.ask('trace', { item: 'room.player' })
  assert.equal(blank.status, 'unknown')
  assert.match(blank.text, /^Not known: the board has no record of this window/)
  // The link dropped while the room was open.
  f.surfaces.window({ kind: 'morning', windowId: 'w1', device: 'phone', event: 'opened' }, T0 - 40 * 60_000)
  f.surfaces.window({ kind: 'morning', windowId: 'w1', device: 'phone', event: 'lost', detail: 'link silent' }, T0 - 30 * 60_000)
  const lost = await f.board.ask('trace', { item: 'room.player' })
  assert.equal(lost.status, 'ok')
  assert.match(lost.text, /^Cause: the link to phone dropped at 10 Dec 11:30 UTC \(link silent\) while the morning window was open, and it has not been opened again since\./)
  assert.match(lost.text, /check room\.player: skipped: the room is closed/)
  // Closed by the user from the app.
  f.surfaces.window({ kind: 'morning', windowId: 'w2', device: 'mypc', event: 'opened' }, T0 - 20 * 60_000)
  f.surfaces.window({ kind: 'morning', windowId: 'w2', device: 'mypc', event: 'closed-app' }, T0 - 10 * 60_000)
  assert.match((await f.board.ask('trace', { item: 'morning' })).text, /^Cause: the morning window was closed from the app on mypc at 10 Dec 11:50 UTC/)
  // An older app refused it.
  f.surfaces.seen('mypc', false, T0 - 5 * 60_000)
  f.surfaces.hello('mypc', false, { platform: 'windows', build: '240', commit: '2ceeb6c', windowKinds: ['note', 'web', 'artifact'], notifyKinds: [] }, T0 - 5 * 60_000)
  f.surfaces.window({ kind: 'morning', windowId: 'w3', device: 'mypc', event: 'refused', detail: 'unknown window kind morning' }, T0 - 60_000)
  assert.match((await f.board.ask('trace', { item: 'room' })).text, /^Cause: mypc's app refused the morning window at 10 Dec 11:59 UTC \("unknown window kind morning"\): its build 240 predates that window kind\./)
  // A working item is fine.
  assert.match((await f.board.ask('trace', { item: 'relay.up' })).text, /^Fine: relay\.up is fine: up\./)
  const unknownItem = await f.board.ask('trace', { item: 'teleport.engine' })
  assert.equal(unknownItem.status, 'unknown')
  assert.match(unknownItem.text, /^Not known: the board knows no check, window or record that explains it\./)
})

test('trace rules: an open room is fine; Dan\'s own close is named', () => {
  assert.equal(windowKindOf('room.player', ['morning']), 'morning')
  assert.equal(windowKindOf('window:work', ['work']), 'work')
  assert.equal(windowKindOf('alfred.worker', ['morning']), undefined)
  const open = verdictOf({ item: 'morning', windowKind: 'morning', events: [{ at: T0, kind: 'morning', windowId: 'w', device: 'mypc', event: 'opened' }], oldApps: [], related: [] })
  assert.equal(open.state, 'fine')
  const dan = verdictOf({ item: 'morning', windowKind: 'morning', events: [{ at: T0, kind: 'morning', windowId: 'w', device: 'mypc', event: 'closed-dan' }], oldApps: [], related: [] })
  assert.match(dan.text, /^Dan closed the morning window on mypc/)
})

test('window events survive a restart, bounded and checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'surf-'))
  const file = join(dir, 'jarvis-surfaces.json')
  const a = new Surfaces()
  a.load(file)
  for (let i = 0; i < 70; i++) a.window({ kind: 'morning', windowId: `w${i}`, device: 'mypc', event: 'opened' }, T0 + i)
  const b = new Surfaces()
  b.load(file)
  assert.equal(b.windows().length, 60)
  assert.equal(b.windows().at(-1).windowId, 'w69')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.windows.push({ at: 1, kind: 'x; rm', windowId: 'w', device: 'd', event: 'opened' }, { at: 1, kind: 'm', windowId: 'w', device: 'd', event: 'deleted' })
  writeFileSync(file, JSON.stringify(saved))
  const c = new Surfaces()
  c.load(file)
  assert.equal(c.windows().length, 60, 'malformed rows are dropped')
})

// ── A8: read-only ─────────────────────────────────────────────────────────

test('A8: every new kind is read-only: no file changes but the board\'s own log, only reads reach Alfred', async () => {
  const f = fixture({ jobs: [job('j21', 'building')] })
  f.journal.look(undefined, true)
  f.surfaces.window({ kind: 'morning', windowId: 'w1', device: 'phone', event: 'lost' }, T0 - 60_000)
  openIt(f.board)
  const before = tree(f.home)
  const jobsBefore = JSON.stringify(f.state.jobs)
  const windowsBefore = JSON.stringify(f.surfaces.windows())
  const asks = [
    ['now', {}], ['resources', {}], ['code', { op: 'files' }], ['code', { op: 'grep', text: 'sport' }], ['code', { op: 'read', path: 'docs/sightglass.md' }],
    ['changes', {}], ['secrets', {}], ['sessions', {}], ['trace', { item: 'room.player' }], ['trace', { item: 'relay.up' }],
  ]
  for (const [kind, params] of asks) {
    const r = await f.board.ask(kind, params)
    assert.notEqual(r.status, 'refused', kind)
  }
  assert.deepEqual(tree(f.home), before, 'no file outside the board\'s session log changed')
  assert.equal(JSON.stringify(f.state.jobs), jobsBefore, 'Alfred\'s jobs untouched')
  assert.equal(JSON.stringify(f.surfaces.windows()), windowsBefore)
  assert.ok(f.alfred.calls.length > 0 && f.alfred.calls.every(c => / GET \//.test(c)), 'Alfred is only read')
  // By construction: the kinds' modules import no writer, process, network or model.
  for (const name of ['sightglass-kinds.ts', 'sightglass-sources.ts', 'cgroup.ts']) {
    const code = src(name)
    const fsNames = [...code.matchAll(/import \{([^}]+)\} from 'node:fs'/g)].flatMap(m => m[1].split(',').map(s => s.trim()))
    assert.ok(fsNames.every(n => ['readFileSync', 'readdirSync', 'statSync'].includes(n)), `${name} imports only fs readers: ${fsNames}`)
    assert.ok(!/from 'node:(child_process|net|http|https|dgram|worker_threads)'/.test(code), `${name} imports no process or network module`)
    assert.ok(!/\bfetch\(/.test(code.replace(/^\s*(\*|\/\/).*$/gm, '')), `${name} makes no network call of its own`)
    assert.ok(!/child_process|\.execute\(|ctx\.agents|dsh-agent|dsh-llm|eval\(|new Function/.test(code), `${name} imports no executor and no model`)
  }
})

test('now: a pull request GitHub could not be asked about is still listed, and says so', async () => {
  const off = fakeAlfred({ off: true })
  const states = await prStates(off.read, [114])
  assert.match(states.get(114).error, /ECONNREFUSED/)
  const text = renderNow({ now: T0, live: { jobs: [], helpers: [], cards: [], plans: [], questions: [], merges: [{ id: 'j19', pr: 114, github: states.get(114) }] }, proposals: [], slowChecks: [] })
  assert.match(text, /Alfred's pull request #114 \(j19\) waits for your yes to merge \(not checked on GitHub: .*ECONNREFUSED/)
  assert.match(text, /WHAT IS WAITING FOR YOU: 1\n/)
})

test('the page\'s Now screen: three sections as data, for the page that holds the open board only, read-only', async () => {
  const f = fixture({ jobs: [job('j21', 'building', { board: { todos: [{ content: 'Write the sport tile tests', status: 'in_progress' }], runs: [] } })] })
  f.state.cards.push({ tool: 'fs_write', reason: `Dan wants to save notes.md (${PLANTED.DEEPSEEK_API_KEY})`, device: 'mypc', kept: false })
  const id = openIt(f.board)
  const before = tree(f.home)
  const r = await post(f.board, `/session/${id}/now`)
  assert.equal(r.status, 200)
  const { view, cached } = JSON.parse(r.body)
  assert.equal(cached, false)
  assert.deepEqual(view.sections.map(s => [s.key, s.title]), [['happening', 'WHAT IS HAPPENING'], ['waiting', 'WHAT IS WAITING FOR YOU'], ['broken', 'WHAT IS BROKEN']])
  assert.equal(view.sections[0].count, 1)
  assert.match(view.sections[0].items[0], /^Alfred j21: building · step: Write the sport tile tests/)
  assert.equal(view.sections[1].count, 1)
  assert.ok(!r.body.includes(PLANTED.DEEPSEEK_API_KEY), 'no secret value on the screen')
  assert.match(view.footer, /^\(health: \d+ checks run/)
  // Read once per 15 s; a second look is the same view.
  assert.equal(JSON.parse((await post(f.board, `/session/${id}/now`)).body).cached, true)
  // Another page, or a closed board, gets nothing.
  const other = await handle(f.board, { method: 'POST', url: `${BASE}/session/${id}/now`, body: '{}', headers: { cookie: `sg_page=${'b'.repeat(32)}`, 'content-type': 'application/json', host: 'jarvis-brain.ts.net' } })
  assert.equal(other.status, 404)
  // Nothing changed but the board's own log, and nothing shows in the transcript.
  assert.deepEqual(tree(f.home), before)
  const state = await handle(f.board, { method: 'GET', url: `${BASE}/state.json`, body: '', headers: { cookie: `sg_page=${PAGE}` } })
  assert.equal(JSON.parse(state.body).exchanges.length, 0)
  post(f.board, `/session/${id}/close`, { reason: 'user' })
  assert.equal((await post(f.board, `/session/${id}/now`)).status, 409)
})
