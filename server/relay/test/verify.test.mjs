// Unit tests for verify (docs/verify.md): checks, folder and address guards, the log.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as v from '../src/verify.ts'

async function folder() {
  const dir = await mkdtemp(join(tmpdir(), 'verify-'))
  const [root] = await v.realRoots([dir])
  return root
}

test('file: contains, notContains, size and absence, inside the folders', async () => {
  const root = await folder()
  try {
    await writeFile(join(root, 'note.md'), 'line one\nSaved settings\n')
    const opts = { roots: [root] }
    assert.equal((await v.runCheck({ kind: 'file', path: 'note.md', contains: 'saved settings' }, opts)).ok, true)
    assert.match((await v.runCheck({ kind: 'file', path: 'note.md', contains: 'saved settings' }, opts)).evidence[0], /note\.md:2/)
    assert.equal((await v.runCheck({ kind: 'file', path: 'note.md', contains: 'Saved', caseSensitive: true, notContains: 'error' }, opts)).ok, true)
    assert.equal((await v.runCheck({ kind: 'file', path: 'note.md', notContains: 'one' }, opts)).ok, false)
    assert.equal((await v.runCheck({ kind: 'file', path: 'note.md', minBytes: 9999 }, opts)).ok, false)
    assert.equal((await v.runCheck({ kind: 'file', path: 'gone.md', exists: false }, opts)).ok, true)
    assert.equal((await v.runCheck({ kind: 'file', path: 'gone.md' }, opts)).ok, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('file and search refuse paths outside the folders, symlink escapes and secret files', async () => {
  const root = await folder()
  const outside = await folder()
  try {
    await writeFile(join(outside, 'private.txt'), 'secret words')
    await symlink(join(outside, 'private.txt'), join(root, 'link.txt'))
    await symlink(outside, join(root, 'linkdir'))
    await writeFile(join(root, '.env'), 'DEEPSEEK_API_KEY=sk-1')
    await mkdir(join(root, 'secrets'))
    await writeFile(join(root, 'secrets', 'a.txt'), 'x')
    await writeFile(join(root, 'youtube-cookies.txt'), 'x')
    const opts = { roots: [root] }
    for (const path of [join(outside, 'private.txt'), '../' + outside.split('/').pop() + '/private.txt', 'link.txt', 'linkdir/private.txt', '/etc/passwd', '.env', 'secrets/a.txt', 'youtube-cookies.txt']) {
      const r = await v.runCheck({ kind: 'file', path, contains: 'x' }, opts)
      assert.equal(r.ok, false, path)
      assert.match(r.detail, /outside the folders|key, token or cookie/, path)
    }
    const s = await v.runCheck({ kind: 'search', path: '.', query: 'secret words' }, opts)
    assert.equal(s.ok, false, 'search does not follow a symlinked folder out')
    const k = await v.runCheck({ kind: 'search', path: '.', query: 'DEEPSEEK_API_KEY' }, opts)
    assert.equal(k.ok, false, 'search skips .env')
    assert.equal((await v.runCheck({ kind: 'file', path: 'x', contains: 'x' }, { roots: [] })).ok, false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('search: finds evidence, honours minMatches and extensions', async () => {
  const root = await folder()
  try {
    await mkdir(join(root, 'notes'))
    await writeFile(join(root, 'notes', 'a.md'), 'alpha\nthe plan is approved\n')
    await writeFile(join(root, 'notes', 'b.txt'), 'the plan is approved\n')
    const opts = { roots: [root] }
    const one = await v.runCheck({ kind: 'search', path: 'notes', query: 'plan is approved' }, opts)
    assert.equal(one.ok, true)
    assert.equal((await v.runCheck({ kind: 'search', path: 'notes', query: 'plan is approved', minMatches: 2 }, opts)).ok, true)
    assert.equal((await v.runCheck({ kind: 'search', path: 'notes', query: 'plan is approved', minMatches: 2, extensions: ['md'] }, opts)).ok, false)
    assert.equal((await v.runCheck({ kind: 'search', path: 'notes/a.md', query: 'alpha' }, opts)).ok, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('url: private, local and tailnet addresses are refused, also after DNS', async () => {
  const opts = { roots: [], lookup: async () => [{ address: '10.0.0.5', family: 4 }] }
  for (const url of ['http://127.0.0.1:8791/', 'http://localhost:3080', 'http://jarvis-brain.tail60283a.ts.net/', 'http://browser:8931/', 'file:///etc/passwd', 'http://169.254.169.254/']) {
    assert.equal((await v.runCheck({ kind: 'url', url }, { roots: [] })).ok, false, url)
  }
  const rebinding = await v.runCheck({ kind: 'url', url: 'https://example.com/' }, opts)
  assert.equal(rebinding.ok, false)
  assert.match(rebinding.detail, /private address/)
  const v6 = await v.publicAddress('https://example.com/', { roots: [], lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }] })
  assert.ok('error' in v6)
})

test('url: a redirect to a private address is refused', async () => {
  const fakeFetch = async (url) => url.startsWith('https://example.com')
    ? new Response('', { status: 302, headers: { location: 'http://127.0.0.1:8791/secret' } })
    : new Response('should not be reached')
  const r = await v.runCheck({ kind: 'url', url: 'https://example.com/' }, { roots: [], fetch: fakeFetch, lookup: async () => [{ address: '93.184.215.14', family: 4 }] })
  assert.equal(r.ok, false)
  assert.match(r.detail, /127\.0\.0\.1/)
})

test('url: status and text against a local server (tests only)', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ready, version 2.4.1') }
    else if (req.url === '/moved') { res.writeHead(301, { location: '/health' }); res.end() }
    else { res.writeHead(404); res.end('no') }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const opts = { roots: [], allowPrivateUrls: true }
  try {
    assert.equal((await v.runCheck({ kind: 'url', url: `${base}/health`, contains: ['ready', 'version 2.4.1'] }, opts)).ok, true)
    assert.equal((await v.runCheck({ kind: 'url', url: `${base}/moved`, contains: 'ready' }, opts)).ok, true)
    assert.equal((await v.runCheck({ kind: 'url', url: `${base}/health`, contains: 'deployed' }, opts)).ok, false)
    assert.equal((await v.runCheck({ kind: 'url', url: `${base}/nothing` }, opts)).ok, false)
    assert.equal((await v.runCheck({ kind: 'url', url: `${base}/nothing`, status: 404 }, opts)).ok, true)
  } finally { server.close() }
})

test('validate: command and git are refused with a reason, malformed lists run nothing', () => {
  assert.deepEqual(v.validate({ claim: 'x', checks: [{ kind: 'file', path: 'a' }] }), [])
  assert.match(v.validate({ claim: 'x', checks: [{ kind: 'command', shell: 'id' }] }).join(), /no shell/)
  assert.match(v.validate({ claim: 'x', checks: [{ kind: 'git' }] }).join(), /no shell/)
  assert.ok(v.validate({ claim: '', checks: [] }).length >= 2)
  assert.ok(v.validate({ claim: 'x', checks: Array(21).fill({ kind: 'file', path: 'a' }) }).some(p => /at most/.test(p)))
  assert.match(v.validate({ claim: 'x', checks: [{ kind: 'url' }] }).join(), /url: required/)
})

test('verdicts: all vs any, and the report', async () => {
  const root = await folder()
  try {
    await writeFile(join(root, 'a.txt'), 'yes')
    const checks = [{ kind: 'file', path: 'a.txt', contains: 'yes' }, { kind: 'file', path: 'a.txt', contains: 'no' }]
    const all = await v.verifyChecks('two checks', checks, 'all', { roots: [root] })
    const any = await v.verifyChecks('two checks', checks, 'any', { roots: [root] })
    assert.equal(all.verified, false)
    assert.equal(any.verified, true)
    assert.match(v.formatReport(all), /^NOT VERIFIED: 1\/2 checks passed for "two checks"/)
    assert.match(v.formatReport(any), /^VERIFIED/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('log: owner-only, no evidence kept, filters failures and days', async () => {
  const dir = join(await folder(), 'verify')
  try {
    const now = Date.now()
    const report = { claim: 'it saved', mode: 'all', verified: true, ms: 3, checks: [{ kind: 'file', ok: true, detail: 'a passed', evidence: ['a:1: private text'] }] }
    await v.appendVerdict(dir, report, now - 10 * 86_400_000)
    await v.appendVerdict(dir, report, now - 1000)
    await v.appendVerdict(dir, { ...report, claim: 'it failed', verified: false }, now)
    const file = join(dir, v.VERDICTS_FILE)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.doesNotMatch(await readFile(file, 'utf8'), /private text/)
    const week = await v.readVerdicts(dir, { limit: 20, days: 7, failuresOnly: false }, now)
    assert.equal(week.total, 2)
    assert.equal(week.rows[0].claim, 'it failed')
    assert.equal((await v.readVerdicts(dir, { limit: 20, days: 7, failuresOnly: true }, now)).total, 1)
    assert.equal((await v.readVerdicts(dir, { limit: 20, days: 30, failuresOnly: false }, now)).total, 3)
    assert.equal((await v.readVerdicts(join(dir, 'none'), { limit: 5, days: 7, failuresOnly: false }, now)).total, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('the tools register and run through a fake ctx', async () => {
  const root = await folder()
  const tools = new Map()
  const ctx = { tools: { register: def => tools.set(def.name, def) } }
  try {
    await writeFile(join(root, 'answer.txt'), 'forty-two')
    v.registerVerifyTools(ctx, { roots: async () => [root], dir: join(root, '.log') })
    assert.deepEqual([...tools.keys()], ['verify', 'verify_log'])
    const ok = await tools.get('verify').execute({ claim: 'the answer is on disk', checks: [{ kind: 'file', path: 'answer.txt', contains: ['forty-two'] }] }, {})
    assert.equal(ok.verified, true)
    // A command check is refused by the schema before anything runs.
    await assert.rejects(tools.get('verify').execute({ claim: 'x', checks: [{ kind: 'command', argv: ['id'] }] }, {}))
    const log = await tools.get('verify_log').execute({}, {})
    assert.match(log.message, /1 verdict in the last 7 days: 1 passed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
