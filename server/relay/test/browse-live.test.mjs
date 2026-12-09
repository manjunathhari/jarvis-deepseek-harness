// Unit tests for the live view of Dan's browser (docs/browser.md): when pictures are taken, and sharing one between viewers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FRESH_MS, IDLE_MS, ShotCache, liveHtml } from '../src/browse-live.ts'

function deps(over = {}) {
  const state = { page: true, idle: 0, shots: 0, fail: false, ...over }
  return {
    state,
    hasPage: () => state.page,
    idleMs: () => state.idle,
    async shot() {
      state.shots += 1
      await new Promise(r => setTimeout(r, 5))
      if (state.fail) throw new Error('boom')
      return { body: Buffer.from([state.shots]), type: 'image/jpeg', url: 'https://example.com/', title: 'Example' }
    },
  }
}

test('no page or a long idle: no picture, and the browser is not touched', async () => {
  const d = deps({ page: false })
  assert.deepEqual(await new ShotCache(d).get(), { none: 'no page' })
  const idle = deps({ idle: IDLE_MS + 1 })
  assert.deepEqual(await new ShotCache(idle).get(), { none: 'idle' })
  assert.equal(d.state.shots + idle.state.shots, 0)
})

test('viewers at the same moment share one picture; a fresh one is reused', async () => {
  let now = 1_000
  const d = deps()
  const cache = new ShotCache(d, () => now)
  const [a, b, c] = await Promise.all([cache.get(), cache.get(), cache.get()])
  assert.equal(d.state.shots, 1)
  assert.equal(a.frame, b.frame); assert.equal(b.frame, c.frame)
  now += FRESH_MS - 1
  await cache.get()
  assert.equal(d.state.shots, 1)
  now += 2
  await cache.get()
  assert.equal(d.state.shots, 2)
})

test('a failed picture is reported, and the next viewer tries again', async () => {
  const d = deps({ fail: true })
  const cache = new ShotCache(d)
  assert.deepEqual(await cache.get(), { none: 'failed' })
  d.state.fail = false
  assert.ok('frame' in await cache.get())
})

test('the page asks for its own path\'s picture and writes titles as text', () => {
  const html = liveHtml()
  assert.match(html, /location\.pathname\.replace\(\/\\\/\+\$\/, ''\) \+ '\/shot\.jpg'/)
  assert.doesNotMatch(html, /innerHTML\s*=\s*[^']/)
  assert.match(html, /textContent = title/)
})

test('the live view address: admin host, then DSH_WEB_URL, then the server origin, then the bare path', async () => {
  const { liveAddress } = await import('../src/browse-live.ts')
  assert.equal(liveAddress('/jarvis-browser/watch', { adminHost: 'jarvis-brain.tail.ts.net', webUrl: 'http://x' }), 'https://jarvis-brain.tail.ts.net/jarvis-browser/watch')
  assert.equal(liveAddress('/jarvis-browser/watch', { webUrl: 'https://admin.example/' }), 'https://admin.example/jarvis-browser/watch')
  assert.equal(liveAddress('/jarvis-browser/watch', {}, () => 'http://127.0.0.1:3080'), 'http://127.0.0.1:3080/jarvis-browser/watch')
  assert.equal(liveAddress('/jarvis-browser/watch', {}, () => { throw new Error('not listening') }), '/jarvis-browser/watch')
})

test('the picture is taken with its own deadline, not a viewer\'s', async () => {
  let got
  const cache = new ShotCache({ hasPage: () => true, idleMs: () => 0, async shot(signal) { got = signal; return { body: Buffer.from([1]), type: 'image/jpeg', url: '', title: '' } } })
  await cache.get()
  assert.ok(got instanceof AbortSignal)
  assert.equal(got.aborted, false)
})
