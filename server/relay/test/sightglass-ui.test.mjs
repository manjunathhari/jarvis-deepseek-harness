// Sightglass "ui": the surfaces each part registers (web routes, the apps' own client.hello,
// the admin screen's client plugins) and what is registered but never reachable.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ask, check, renderUi, unreachable, KINDS, STALE_CLIENT_MS } from '../src/sightglass-questions.ts'
import { Surfaces, clientPlugins } from '../src/surfaces.ts'
import { parseClientFrame } from '../src/protocol.ts'

const T0 = Date.parse('2026-12-10T08:35:00Z')
const KINDS_SENT = ['note', 'web', 'artifact', 'morning', 'work']
const NOTIFY = ['approval', 'alfred', 'jeeves', 'helper', 'error']

const base = (surfaces, extra = {}) => ({
  routes: surfaces.routes(), relayBuild: '0.1.0-cabc', clients: surfaces.clients(), refusals: surfaces.refusals(),
  windowKinds: KINDS_SENT, pcOnly: ['work'], notifyKinds: NOTIFY, now: T0, ...extra,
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
  assert.match(a.text, /PC app \(mypc\), last connected 10 Dec 08:34 UTC: build not known \(it did not report itself on this link: an older build, or its hello was not sent or refused\)\./)
  assert.match(a.text, /10 Dec 08:34 UTC mypc: unknown window kind work/)
  assert.match(a.text, /\/jarvis-sightglass\s+prefix served/)
  assert.match(a.text, /Other plugins' routes: not known/)
  assert.match(a.text, /Admin screen client plugins: not known/)
})

test('apps that report themselves: kinds they lack are registered-but-unreachable', async () => {
  const s = new Surfaces()
  s.seen('mypc', false, T0); s.seen('phone', true, T0)
  s.hello('mypc', false, { platform: 'windows', build: '281', commit: 'abc1234', windowKinds: ['note', 'web', 'artifact', 'morning'], notifyKinds: [] }, T0)
  s.hello('phone', true, { platform: 'android', build: '151', commit: 'abc1234', windowKinds: ['note', 'web', 'artifact', 'morning'], notifyKinds: ['approval', 'alfred'] }, T0)
  s.route({ path: '/jarvis-errors/panel', kind: 'exact', owner: 'jarvis-dsh-relay', what: 'the Errors panel', served: false, why: 'the web server refused it (path already taken)' })
  const f = base(s)
  const { gaps } = unreachable(f)
  assert.ok(gaps.some(g => /^window kind work: the harness sends it, PC app \(mypc\) build 281/.test(g)))
  // Work is PC only by design: the phone not showing it is no gap.
  assert.ok(!gaps.some(g => /work: .*Phone app/.test(g)))
  // The phone shows any notification kind: its list is what it handles on its own, never a gap.
  assert.ok(!gaps.some(g => /notification/.test(g)))
  assert.ok(gaps.some(g => /^route \/jarvis-errors\/panel: registered by jarvis-dsh-relay but not served/.test(g)))
  const a = await ask('ui', {}, deps(f))
  assert.match(a.text, /Phone app \(phone\), build 151 \(android, commit abc1234\), reported 10 Dec 08:35 UTC:\n  cards: note, web, artifact, morning\n  notifications handled on their own: approval, alfred/)
  assert.match(a.text, /PC app \(mypc\), build 281 \(windows, commit abc1234\), reported 10 Dec 08:35 UTC:\n  windows: note, web, artifact, morning/)
  assert.ok(a.findings.some(x => x.startsWith('ui: window kind work')))
})

test('an app newer than the relay is a note, not a fault; a full match is none', async () => {
  const s = new Surfaces()
  s.hello('mypc', false, { platform: 'windows', build: '300', commit: 'def5678', windowKinds: [...KINDS_SENT, 'board'], notifyKinds: [] }, T0)
  const r = unreachable(base(s))
  assert.deepEqual(r.gaps, [])
  assert.deepEqual(r.notes, ['window kind board: PC app (mypc) can show it; this relay does not send it'])
  const a = await ask('ui', {}, deps(base(s)))
  assert.equal(a.findings, undefined)
  assert.match(a.text, /Notes \(not faults\):\n  - window kind board/)
  const ok = new Surfaces()
  ok.hello('mypc', false, { platform: 'windows', build: '300', commit: 'def5678', windowKinds: KINDS_SENT, notifyKinds: [] }, T0)
  assert.match(renderUi(base(ok)), /Registered but never reachable: none found\./)
})

test('M1: a reconnect forgets the last hello; the board never shows a stale build', () => {
  const s = new Surfaces()
  s.seen('mypc', false, T0)
  s.hello('mypc', false, { platform: 'windows', build: '281', commit: 'abc1234', windowKinds: KINDS_SENT, notifyKinds: [] }, T0)
  s.seen('mypc', false, T0 + 60_000) // back on a new link, maybe another build, no hello yet
  assert.equal(s.clients()[0].hello, undefined)
  assert.match(renderUi(base(s)), /PC app \(mypc\), last connected .*: build not known/)
  assert.doesNotMatch(renderUi(base(s)), /build 281/)
})

test('M3: one hello per link; a replay is ignored and writes nothing', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sg-ui-')), 'jarvis-surfaces.json')
  const s = new Surfaces()
  s.load(file)
  s.seen('mypc', false, T0)
  const h = { platform: 'windows', build: '281', commit: 'abc1234', windowKinds: KINDS_SENT, notifyKinds: [] }
  assert.equal(s.hello('mypc', false, h, T0), true)
  const written = statSync(file).mtimeMs
  const before = readFileSync(file, 'utf8')
  for (let i = 0; i < 50; i++) assert.equal(s.hello('mypc', false, { ...h, build: `${i}` }, T0 + i), false)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(statSync(file).mtimeMs, written)
  assert.equal(s.clients()[0].hello.build, '281')
  s.seen('mypc', false, T0 + 100)
  assert.equal(s.hello('mypc', false, { ...h, build: '282' }, T0 + 101), true)
})

test('M2: a route its plugin took away is no longer "served"', () => {
  const s = new Surfaces()
  s.route({ path: '/jarvis-sightglass', kind: 'prefix', owner: 'jarvis-dsh-relay', what: 'the board', served: true })
  s.unroute('/jarvis-sightglass', 'prefix')
  s.unroute('/never-there', 'exact')
  assert.deepEqual(s.routes().map(r => [r.path, r.served, r.why]), [['/jarvis-sightglass', false, 'unregistered since (its plugin stopped)']])
  assert.ok(unreachable(base(s)).gaps.some(g => /^route \/jarvis-sightglass: .*not served \(unregistered since/.test(g)))
})

test('S9: an app not seen for over 7 days is listed but not checked', () => {
  const s = new Surfaces()
  s.hello('oldphone', true, { platform: 'android', build: '90', commit: 'aaa', windowKinds: ['note'], notifyKinds: [] }, T0 - STALE_CLIENT_MS - 1)
  assert.deepEqual(unreachable(base(s)).gaps, [])
  assert.match(renderUi(base(s)), /Phone app \(oldphone\), build 90 .*\(not seen for over 7 days; not checked\)/)
})

test('client plugins: from DSH\'s own bundle paths; settings pages are what plugs into the settings base', () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-ui-'))
  const profile = join(home, 'profile'), dsh = join(home, 'dsh')
  const paths = {}
  const mod = (root, name, version) => {
    const dir = join(root, 'node_modules', name)
    mkdirSync(join(dir, 'lib', 'client'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }))
    paths[name] = join(dir, 'lib', 'client', 'index.js')
  }
  const BASE = '@deepseek-ai/dsh-client-ui-settings'
  mod(dsh, '@deepseek-ai/dsh-client-ui-chat', '0.2.2-rc.5')
  mod(dsh, BASE, '0.2.2-rc.5')
  mod(dsh, `${BASE}-models`, '0.2.2-rc.5')
  mod(dsh, `${BASE}-shell`, '0.2.2-rc.5')
  mod(profile, 'jarvis-dsh-relay', '0.1.0-cabc')
  mod(profile, 'jarvis-dsh-verify', '0.0.1')
  const reg = {
    graph: () => ({ release: { version: '0.2.2-rc.5', commit: '3f85d88' }, entries: [
      { id: '@deepseek-ai/dsh-client-ui-chat' }, { id: BASE }, { id: `${BASE}-models`, inject: [BASE, '@deepseek-ai/dsh-client-ui-chat'] },
      { id: `${BASE}-shell`, inject: [BASE] }, { id: 'jarvis-dsh-relay' }, { id: 'jarvis-dsh-verify' }, { id: '../evil' }, { id: 'gone-plugin' },
    ] }),
    clientPath: id => paths[id],
  }
  const cp = clientPlugins(reg, { profileDir: profile, pinned: ['jarvis-dsh-relay'] })
  assert.equal(cp.total, 8)
  assert.deepEqual(cp.entries.map(e => [e.id, e.version, e.from]), [
    ['@deepseek-ai/dsh-client-ui-chat', '0.2.2-rc.5', 'dsh'],
    [BASE, '0.2.2-rc.5', 'dsh'],
    [`${BASE}-models`, '0.2.2-rc.5', 'dsh'],
    [`${BASE}-shell`, '0.2.2-rc.5', 'dsh'],
    ['jarvis-dsh-relay', '0.1.0-cabc', 'image'],
    ['jarvis-dsh-verify', '0.0.1', 'profile'],
    ['../evil', null, 'unknown'],
    ['gone-plugin', null, 'unknown'],
  ])
  const text = renderUi(base(new Surfaces(), { clientPlugins: cp }))
  assert.match(text, /Admin screen client plugins: 8: 4 from the DSH install 0\.2\.2-rc\.5, commit 3f85d88, 2 from the profile, 2 not known\./)
  assert.match(text, /jarvis-dsh-verify\s+0\.0\.1\s+installed in the profile, not in its bundles/)
  assert.match(text, /Settings pages \(client plugins that plug into @deepseek-ai\/dsh-client-ui-settings\): models, shell\./)
  // More than the board reads: it says how many it read.
  const many = { graph: () => ({ entries: Array.from({ length: 310 }, (_, i) => ({ id: `p${i}` })) }), clientPath: () => undefined }
  assert.match(renderUi(base(new Surfaces(), { clientPlugins: clientPlugins(many, {}) })), /Admin screen client plugins: 310 \(the first 300 are read\)/)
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

test('S6/S5: a hand-edited file is bounded and checked; refusals are redacted on disk', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sg-ui-')), 'jarvis-surfaces.json')
  writeFileSync(file, JSON.stringify({
    clients: [
      ...Array.from({ length: 500 }, (_, i) => ({ device: `d${i}`, phone: false, seenAt: T0 + i })),
      { device: 'bad1', phone: 'yes', seenAt: T0 }, { device: 'bad2', phone: false, seenAt: 'soon' },
      { device: 'bad3', phone: false, seenAt: T0, hello: { platform: '<b>', build: '1', commit: 'a', windowKinds: [], notifyKinds: [], at: T0 } },
    ],
    refusals: [{ device: 'x', at: T0, error: 'opened https://h/x?token=sk-PLANTEDsecretVALUE0123456789' }, { nope: 1 }],
  }))
  const s = new Surfaces()
  s.load(file)
  assert.equal(s.clients().length, 12)
  assert.ok(!s.clients().some(c => c.device.startsWith('bad')))
  assert.equal(s.refusals().length, 1)
  assert.doesNotMatch(s.refusals()[0].error, /PLANTED/)
  assert.doesNotThrow(() => renderUi(base(s)))
  s.refused('mypc', 'failed: Authorization: Bearer sk-ANOTHERsecretVALUE0123456789')
  assert.doesNotMatch(readFileSync(file, 'utf8'), /PLANTED|ANOTHERsecret/)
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
