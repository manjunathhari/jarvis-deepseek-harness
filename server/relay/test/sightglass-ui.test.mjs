// Sightglass "ui": the surfaces each part registers (web routes, the apps' own client.hello,
// the admin screen's client plugins) and what is registered but never reachable.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ask, check, renderUi, unreachable, KINDS } from '../src/sightglass-questions.ts'
import { Surfaces, clientPlugins } from '../src/surfaces.ts'
import { parseClientFrame } from '../src/protocol.ts'

const T0 = Date.parse('2026-12-10T08:35:00Z')
const KINDS_SENT = ['note', 'web', 'artifact', 'morning', 'work']
const NOTIFY = ['approval', 'alfred', 'jeeves', 'helper', 'error']

const base = (surfaces, extra = {}) => ({
  routes: surfaces.routes(), relayBuild: '0.1.0-cabc', clients: surfaces.clients(), refusals: surfaces.refusals(),
  windowKinds: KINDS_SENT, pcOnly: ['work'], notifyKinds: NOTIFY, ...extra,
})
const deps = ui => ({ now: () => T0, tool: () => false, env: {}, ui: () => ui })

test('ui is the ninth kind and takes no parameters', () => {
  assert.equal(KINDS.length, 9)
  assert.ok(KINDS.includes('ui'))
  assert.deepEqual(check('ui', {}), { ok: true, params: {} })
  const refused = check('ui', { name: 'windows' })
  assert.equal(refused.ok, false)
  assert.match(refused.refusal, /"ui" takes no parameters/)
  assert.doesNotMatch(refused.refusal, /windows/)
})

test('without the registries ui is an honest "not known"', async () => {
  const a = await ask('ui', {}, { now: () => T0, tool: () => false, env: {} })
  assert.equal(a.status, 'unknown')
  assert.match(a.text, /^Not known: the surface registries are not available\.$/)
})

test('the 10 Dec case: an older PC app is named as such, and its refusal is shown', async () => {
  const s = new Surfaces()
  s.route({ path: '/jarvis-sightglass', kind: 'prefix', owner: 'jarvis-dsh-relay', what: 'the Sightglass board', served: true })
  s.seen('mypc', false, T0 - 60_000)
  s.refused('mypc', 'unknown window kind work', T0 - 30_000)
  const a = await ask('ui', {}, deps(base(s)))
  assert.equal(a.status, 'ok')
  assert.match(a.text, /PC app \(mypc\), last connected 08:34: build not known \(this app does not report itself; it is older than the build that does\)\./)
  assert.match(a.text, /08:34 mypc: unknown window kind work/)
  assert.match(a.text, /\/jarvis-sightglass\s+prefix served/)
  assert.match(a.text, /Other plugins' routes: not known/)
  assert.match(a.text, /Admin screen client plugins: not known/)
})

test('apps that report themselves: kinds they lack are registered-but-unreachable', async () => {
  const s = new Surfaces()
  s.hello('mypc', false, { platform: 'windows', build: '281', commit: 'abc1234', windowKinds: ['note', 'web', 'artifact', 'morning'], notifyKinds: [] }, T0)
  s.hello('phone', true, { platform: 'android', build: '151', commit: 'abc1234', windowKinds: ['note', 'web', 'artifact', 'morning'], notifyKinds: ['approval', 'alfred', 'helper', 'error'] }, T0)
  s.route({ path: '/jarvis-errors/panel', kind: 'exact', owner: 'jarvis-dsh-relay', what: 'the Errors panel', served: false, why: 'the web server refused it (path already taken)' })
  const f = base(s)
  const gaps = unreachable(f)
  assert.ok(gaps.some(g => /^window kind work: the harness sends it, PC app \(mypc\) build 281/.test(g)))
  // Work is PC only by design: the phone not showing it is no gap.
  assert.ok(!gaps.some(g => /work: .*Phone app/.test(g)))
  assert.ok(gaps.some(g => /^notification kind jeeves: the relay sends it, Phone app \(phone\) build 151/.test(g)))
  assert.ok(gaps.some(g => /^route \/jarvis-errors\/panel: registered by jarvis-dsh-relay but not served/.test(g)))
  const a = await ask('ui', {}, deps(f))
  assert.match(a.text, /Phone app \(phone\), build 151 \(android, commit abc1234\), reported 08:35:\n  cards: note, web, artifact, morning\n  notifications: approval, alfred, helper, error/)
  assert.match(a.text, /PC app \(mypc\), build 281 \(windows, commit abc1234\), reported 08:35:\n  windows: note, web, artifact, morning/)
  assert.ok(a.findings.some(x => x.startsWith('ui: window kind work')))
})

test('a kind an app shows that the harness never sends is a gap too; a full match is none', () => {
  const s = new Surfaces()
  s.hello('mypc', false, { platform: 'windows', build: '300', commit: 'def5678', windowKinds: [...KINDS_SENT, 'board'], notifyKinds: [] }, T0)
  assert.deepEqual(unreachable(base(s)), ['window kind board: PC app (mypc) can show it, but the harness never sends it'])
  const ok = new Surfaces()
  ok.hello('mypc', false, { platform: 'windows', build: '300', commit: 'def5678', windowKinds: KINDS_SENT, notifyKinds: [] }, T0)
  assert.match(renderUi(base(ok)), /Registered but never reachable: none found\./)
})

test('client plugins: version and where each came from; settings pages by name', () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-ui-'))
  const profile = join(home, 'profile'), dsh = join(home, 'dsh')
  const mod = (root, name, version) => {
    mkdirSync(join(root, 'node_modules', name), { recursive: true })
    writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
  }
  mod(dsh, '@deepseek-ai/dsh-client-ui-chat', '0.2.2-rc.5')
  mod(dsh, '@deepseek-ai/dsh-client-ui-settings-models', '0.2.2-rc.5')
  mod(profile, 'jarvis-dsh-relay', '0.1.0-cabc')
  mod(profile, 'jarvis-dsh-verify', '0.0.1')
  const graph = { release: { version: '0.2.2-rc.5', commit: '3f85d88' }, entries: [
    { id: '@deepseek-ai/dsh-client-ui-chat' }, { id: '@deepseek-ai/dsh-client-ui-settings-models' }, { id: 'jarvis-dsh-relay' }, { id: 'jarvis-dsh-verify' }, { id: '../evil' },
  ] }
  const cp = clientPlugins(graph, { profileDir: profile, dshDir: dsh, pinned: ['jarvis-dsh-relay'] })
  assert.deepEqual(cp.entries.map(e => [e.id, e.version, e.from]), [
    ['@deepseek-ai/dsh-client-ui-chat', '0.2.2-rc.5', 'dsh'],
    ['@deepseek-ai/dsh-client-ui-settings-models', '0.2.2-rc.5', 'dsh'],
    ['jarvis-dsh-relay', '0.1.0-cabc', 'image'],
    ['jarvis-dsh-verify', '0.0.1', 'runtime'],
    ['../evil', null, 'dsh'],
  ])
  const text = renderUi(base(new Surfaces(), { clientPlugins: cp }))
  assert.match(text, /Admin screen client plugins: 5 \(3 from the DSH install 0\.2\.2-rc\.5, commit 3f85d88, 2 from the profile\)\./)
  assert.match(text, /jarvis-dsh-verify\s+0\.0\.1\s+added at runtime/)
  assert.match(text, /Settings pages \(client plugins named \*settings\*\): models\./)
})

test('surfaces survive a restart; refusals and devices are bounded', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sg-ui-')), 'jarvis-surfaces.json')
  const a = new Surfaces()
  a.load(file)
  a.hello('phone', true, { platform: 'android', build: '151', commit: 'abc1234', windowKinds: ['note'], notifyKinds: ['approval'] }, T0)
  for (let i = 0; i < 15; i++) a.refused('mypc', `unknown window kind k${i}`, T0 + i)
  for (let i = 0; i < 20; i++) a.seen(`dev${i}`, false, T0 + 1000 + i)
  const b = new Surfaces()
  b.load(file)
  assert.equal(b.refusals().length, 10)
  assert.equal(b.refusals().at(-1).error, 'unknown window kind k14')
  assert.equal(b.clients().length, 12)
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).clients.length <= 12)
  const c = new Surfaces()
  c.load(join(file, 'missing'))
  assert.deepEqual(c.clients(), [])
})

test('client.hello: strict on the relay side', () => {
  const ok = parseClientFrame(JSON.stringify({ v: 1, type: 'client.hello', platform: 'windows', build: '281', commit: 'abc1234', windowKinds: ['note', 'note', 'web'] }))
  assert.deepEqual(ok, { v: 1, type: 'client.hello', platform: 'windows', build: '281', commit: 'abc1234', windowKinds: ['note', 'web'], notifyKinds: [] })
  const bad = [
    { platform: 'win dows', build: '1', commit: 'a', windowKinds: [] },
    { platform: 'windows', build: '', commit: 'a', windowKinds: [] },
    { platform: 'windows', build: '1', commit: 'a', windowKinds: 'note' },
    { platform: 'windows', build: '1', commit: 'a', windowKinds: Array(17).fill('note') },
    { platform: 'windows', build: '1', commit: 'a', windowKinds: ['<script>'] },
  ]
  for (const b of bad) assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'client.hello', ...b })), /invalid client.hello/)
})
