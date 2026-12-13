// Jeeves's brief of 13 Dec 2026: J-29 (a window's commands go to its own device) and J-30 (a
// timed-out open is looked for once and retried once with the same id, never copied).
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ALREADY_OPEN, confirmOpen, routeWindow, unconfirmedText } from '../src/window-route.ts'
import { ArtifactStore, notShownText, registerArtifactTools, showArtifact } from '../src/artifacts.ts'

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
  assert.match(t, /may still appear/)
  assert.match(t, /list_windows/)
  assert.match(t, /never a second copy/)
  assert.match(notShownText({ unconfirmed: true, error: 'x' }), /^the panel has not confirmed it is on screen/)
  assert.match(notShownText({ error: 'the PC is offline' }), /^could not show it: the PC is offline/)
})

/** A fake device: answers opens from a script, keeps what it shows by id like the app does. */
function device(script) {
  const shown = new Map()
  const frames = []
  const bridge = {
    connected: () => true,
    openWindows: () => [],
    async command(f) {
      frames.push(f)
      const step = script.shift() ?? 'ok'
      if (step === 'unconfirmed') { shown.set(f.windowId, f); return { ok: false, error: 'the PC did not answer in time', unconfirmed: true } }
      if (f.type === 'window.open' && shown.has(f.windowId)) return { ok: true, already: true }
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
  assert.match(a.message, /has not confirmed it is on screen/)
  assert.doesNotMatch(a.message, /could not show it/)
  const b = await tools.open_artifact.execute(args)
  assert.equal(b.ok, true, b.message)
  assert.equal(b.artifactId, a.artifactId)
  assert.match(b.message, /no second copy/)
  assert.equal(store.list().length, 1)
  const ids = new Set(d.frames.filter(f => f.type === 'window.open').map(f => f.windowId))
  assert.equal(ids.size, 1)
})
