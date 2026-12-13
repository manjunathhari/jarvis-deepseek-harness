// Jeeves's brief of 13 Dec 2026: J-29 (a window's commands go to its own device) and J-30 (a
// timed-out open is looked for once and retried once with the same id, never copied).
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ALREADY_OPEN, confirmOpen, routeWindow, unconfirmedText } from '../src/window-route.ts'
import { ArtifactStore, notShownText, registerArtifactTools, showArtifact } from '../src/artifacts.ts'
import { registerWindowTools } from '../src/tools.ts'

const pc = { device: 'pc-main', phone: false }
const phone = { device: 'pixel', phone: true }

test('J-29: a known window goes to its own device\'s live link, whatever link that is now', () => {
  const live = d => (d === 'pc-main' ? pc : undefined)
  const r = routeWindow({ device: 'pc-main', phone: false }, 'w-1', live, () => phone)
  assert.deepEqual(r, { target: pc })
})

test('J-29: a window whose device has no live link is refused with the reason, never sent to the other device', () => {
  const r = routeWindow({ device: 'pc-main', phone: false }, 'w-1', () => undefined, () => phone)
  assert.ok('error' in r)
  assert.match(r.error, /w-1 is on the PC \(pc-main\), which has no live link/)
  assert.match(r.error, /not sent anywhere else/)
  assert.doesNotMatch(r.error, /no device is connected/)
})

test('J-29: a window the relay knows nothing about goes where new windows go', () => {
  assert.deepEqual(routeWindow(undefined, 'w-9', () => undefined, () => pc), { target: pc })
  assert.deepEqual(routeWindow({}, 'w-9', () => undefined, () => phone), { target: phone })
})

test('J-30: a window the list shows is confirmed without a retry', async () => {
  let retried = 0
  const r = await confirmOpen({ probe: async () => true, retry: async () => { retried++; return { ok: true } } })
  assert.deepEqual(r, { ok: true, how: 'listed' })
  assert.equal(retried, 0)
})

test('J-30: one retry at most; the app\'s "already open" counts as up', async () => {
  let retried = 0
  const already = await confirmOpen({ probe: async () => false, retry: async () => { retried++; return { ok: false, error: ALREADY_OPEN } } })
  assert.deepEqual(already, { ok: true, how: 'already' })
  assert.equal(retried, 1)
  const late = await confirmOpen({ retry: async () => ({ ok: true }) })
  assert.deepEqual(late, { ok: true, how: 'retry' })
  const none = await confirmOpen({ probe: async () => undefined, retry: async () => ({ ok: false, error: 'the PC did not answer in time' }) })
  assert.deepEqual(none, { ok: false, error: 'the PC did not answer in time' })
  const broken = await confirmOpen({ probe: async () => { throw new Error('x') }, retry: async () => ({ ok: true }) })
  assert.equal(broken.ok, true)
})

test('J-30: the unconfirmed line says it may still be up and to look before saying otherwise', () => {
  const t = unconfirmedText('the PC did not answer in time (last heard from 11 s ago)')
  assert.match(t, /^not confirmed on screen yet: /)
  assert.match(t, /one look at its window list and one retry/)
  assert.match(t, /may still appear/)
  assert.match(t, /list_windows/)
  assert.match(t, /never a second copy/)
  assert.doesNotMatch(unconfirmedText('x', false), /look at its window list/, 'the phone has no list to look at')
  assert.match(notShownText({ unconfirmed: true, error: 'x' }), /^the panel is not confirmed on screen yet/)
  assert.match(notShownText({ error: 'the PC is offline' }), /^could not show it: the PC is offline/)
})

/** A fake device: answers opens from a script, keeps what it shows by id like the app does. */
function device(script, { where = () => 'mypc', alreadyFlag = true } = {}) {
  const shown = new Map()
  const frames = []
  const bridge = {
    connected: () => true,
    openWindows: () => [],
    whereNew: () => where(),
    async command(f) {
      frames.push(f)
      const step = script.shift() ?? 'ok'
      if (step === 'unconfirmed') { shown.set(f.windowId, f); return { ok: false, error: 'the PC did not answer in time', unconfirmed: true, looked: true, device: where() } }
      // alreadyFlag false: the confirm path said ok without saying it was already up (M1).
      if (f.type === 'window.open' && shown.has(f.windowId)) return alreadyFlag ? { ok: true, already: true } : { ok: true }
      shown.set(f.windowId, f)
      return { ok: true }
    },
  }
  return { bridge, frames, shown }
}

test('J-30: a show that was not confirmed reuses the same window next time, and brings it up to date', async () => {
  const store = new ArtifactStore(mkdtempSync(join(tmpdir(), 'dan-route-')))
  const d = device(['unconfirmed'])
  const r = store.create('markdown', 'Charts', '# v1')
  const first = await showArtifact(d.bridge, store, r)
  assert.equal(first.ok, false)
  assert.equal(first.unconfirmed, true)
  assert.equal(store.get(r.artifactId).windowId, first.windowId ?? store.get(r.artifactId).windowId)
  const kept = store.get(r.artifactId).windowId
  assert.ok(kept)
  store.update(r.artifactId, '# v2')
  const again = await showArtifact(d.bridge, store, store.get(r.artifactId))
  assert.equal(again.ok, true)
  assert.equal(again.windowId, kept)
  const opens = d.frames.filter(f => f.type === 'window.open')
  assert.equal(new Set(opens.map(f => f.windowId)).size, 1, 'one window id, never a second copy')
  assert.equal(d.frames.at(-1).type, 'window.update', 'the window that was up gets the new version')
})

test('J-30: open_artifact asked again with the same content, after an unconfirmed show, makes no second artifact', async () => {
  const store = new ArtifactStore(mkdtempSync(join(tmpdir(), 'dan-route-')))
  const d = device(['unconfirmed'])
  const tools = {}
  registerArtifactTools({ tools: { register: t => { tools[t.name] = t } }, logger: { info() {}, warn() {} } }, d.bridge, store)
  const args = { type: 'markdown', title: 'Six charts', content: '# charts' }
  const a = await tools.open_artifact.execute(args)
  assert.equal(a.ok, false)
  assert.match(a.message, /not confirmed on screen yet/)
  assert.doesNotMatch(a.message, /could not show it/)
  const b = await tools.open_artifact.execute(args)
  assert.equal(b.ok, true, b.message)
  assert.equal(b.artifactId, a.artifactId)
  assert.match(b.message, /no second copy/)
  assert.equal(store.list().length, 1)
  const ids = new Set(d.frames.filter(f => f.type === 'window.open').map(f => f.windowId))
  assert.equal(ids.size, 1)
})

test('M1: a reused window gets the new version even when the open came back plain ok', async () => {
  const store = new ArtifactStore(mkdtempSync(join(tmpdir(), 'dan-route-')))
  const d = device(['unconfirmed'], { alreadyFlag: false })
  const r = store.create('markdown', 'Charts', '# v1')
  await showArtifact(d.bridge, store, r)
  store.update(r.artifactId, '# v2')
  const again = await showArtifact(d.bridge, store, store.get(r.artifactId))
  assert.equal(again.ok, true)
  const last = d.frames.at(-1)
  assert.equal(last.type, 'window.update')
  assert.equal(last.artifact.version, 2)
})

test('an unconfirmed window id is reused only on the device it was sent to', async () => {
  const store = new ArtifactStore(mkdtempSync(join(tmpdir(), 'dan-route-')))
  let here = 'mypc'
  const d = device(['unconfirmed'], { where: () => here })
  const r = store.create('markdown', 'Charts', '# v1')
  const first = await showArtifact(d.bridge, store, r)
  const kept = store.get(r.artifactId).windowId
  assert.equal(first.unconfirmed, true)
  here = 'phone'
  const again = await showArtifact(d.bridge, store, store.get(r.artifactId))
  assert.equal(again.ok, true)
  assert.notEqual(again.windowId, kept, 'the phone gets its own window, not a second one under the PC\'s id')
})

test('the dedupe never folds an artifact built under another parent into the first', async () => {
  const store = new ArtifactStore(mkdtempSync(join(tmpdir(), 'dan-route-')))
  const d = device(['unconfirmed', 'unconfirmed'])
  const tools = {}
  registerArtifactTools({ tools: { register: t => { tools[t.name] = t } }, logger: { info() {}, warn() {} } }, d.bridge, store)
  const parent = store.create('markdown', 'Draft', '# draft')
  const a = await tools.open_artifact.execute({ type: 'markdown', title: 'Figure', content: '# fig' })
  const b = await tools.open_artifact.execute({ type: 'markdown', title: 'Figure', content: '# fig', parentId: parent.artifactId })
  assert.notEqual(a.artifactId, b.artifactId)
  // The same content again while still unconfirmed: nothing new saved, and the message says so.
  const c = await tools.open_artifact.execute({ type: 'markdown', title: 'Figure', content: '# fig', parentId: parent.artifactId })
  assert.equal(c.artifactId, b.artifactId)
})

function windowTools(bridge) {
  const tools = {}
  registerWindowTools({ tools: { register: t => { tools[t.name] = t } }, logger: { info() {}, warn() {} } }, bridge)
  return tools
}

test('close all tries every window and names the one that would not close', async () => {
  const closed = []
  const tools = windowTools({
    connected: () => true, pcConnected: () => false,
    openWindows: () => [{ windowId: 'w-1', kind: 'note', title: 'a' }, { windowId: 'w-2', kind: 'note', title: 'b' }, { windowId: 'w-3', kind: 'note', title: 'c' }],
    async command(f) { if (f.windowId === 'w-2') return { ok: false, error: 'window w-2 is on the PC (mypc), which has no live link right now' }; closed.push(f.windowId); return { ok: true } },
    async desk() { return { ok: false, error: 'the PC is offline' } },
    remember() {},
  })
  const r = await tools.close_window.execute({ windowId: 'all' })
  assert.equal(r.ok, false)
  assert.deepEqual(closed, ['w-1', 'w-3'])
  assert.equal(r.error, 'Closed 2 of 3 windows; w-2 did not close (window w-2 is on the PC (mypc), which has no live link right now).')
  assert.equal(tools.close_window.output.render({}, r)[0].text, r.error)
})

test('a close for an id the relay does not know looks it up on the PC first', async () => {
  const remembered = []
  const tools = windowTools({
    connected: () => true, pcConnected: () => true,
    openWindows: () => [],
    async command() { return { ok: true } },
    async desk(op) { return op === 'list' ? { ok: true, data: { windows: [{ windowId: 'w-pc', title: 'On the PC', x: 0, y: 0, width: 1, height: 1, state: 'normal', monitor: 0, focused: true, alwaysOnTop: false }] } } : { ok: false } },
    remember(id) { remembered.push(id) },
  })
  await tools.close_window.execute({ windowId: 'w-pc' })
  assert.deepEqual(remembered, ['w-pc'])
})

test('M4: list_windows says the PC is offline when only the phone is connected, and tags phone windows', async () => {
  const tools = windowTools({
    connected: () => true, pcConnected: () => false,
    openWindows: () => [{ windowId: 'w-ph', kind: 'note', title: 'Card', phone: true }],
    async command() { return { ok: true } },
    async desk() { throw new Error('not asked') },
    remember() {},
  })
  const r = await tools.list_windows.execute({})
  assert.equal(r.pcConnected, false)
  assert.deepEqual(r.windows, [{ windowId: 'w-ph', kind: 'note', title: 'Card', device: 'phone' }])
  assert.match(tools.list_windows.output.render({}, r)[0].text, /The PC is offline\. Last known windows \(unverified\): w-ph "Card" \(on the phone\)/)
})

test('M4: list_windows says plainly when the PC is connected but did not answer', async () => {
  const tools = windowTools({
    connected: () => true, pcConnected: () => true,
    openWindows: () => [{ windowId: 'w-1', kind: 'artifact', title: 'Charts' }],
    async command() { return { ok: true } },
    async desk() { return { ok: false, error: 'the PC did not answer in time' } },
    remember() {},
  })
  const r = await tools.list_windows.execute({})
  assert.equal(r.listed, false)
  const text = tools.list_windows.output.render({}, r)[0].text
  assert.match(text, /did not answer the window list/)
  assert.match(text, /unverified/)
  assert.doesNotMatch(text, /No windows are open/)
})

test('M3: an unconfirmed note window says to update it, not to open another', async () => {
  const tools = windowTools({
    connected: () => true, pcConnected: () => true, openWindows: () => [],
    async command() { return { ok: false, error: 'the PC did not answer in time', unconfirmed: true } },
    async desk() { return { ok: false } }, remember() {},
  })
  const r = await tools.open_window.execute({ kind: 'note', title: 'Plan', content: 'x' })
  assert.match(r.error, /^not confirmed on screen yet/)
  assert.match(r.error, new RegExp(`update_window on ${r.windowId}`))
  assert.match(r.error, /A new open_window makes a second window/)
  assert.match(tools.open_window.output.render({ title: 'Plan' }, r)[0].text, /^Window w-\w+: not confirmed/)
})
