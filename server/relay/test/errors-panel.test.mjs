// The Errors panel: its data (cleaned text only, filters bounded) and its page (finds its data).
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ErrorBook } from '../src/errors.ts'
import { PANEL_HTML, PANEL_PATH, panelData, registerErrorsPanel } from '../src/errors-panel.ts'

const T0 = Date.parse('2026-12-09T08:00:00Z')
const book = () => {
  const b = new ErrorBook(mkdtempSync(join(tmpdir(), 'panel-')), { now: () => T0 })
  b.add([
    { id: 'a', at: T0 - 60_000, source: 'pc', severity: 'fatal', kind: 'panic', message: 'index out of bounds', detail: 'at src/lib.rs:12, thread main, token sk-ABCdefGHIjklMNOpqr0123xyz' },
    { id: 'b', at: T0 - 120_000, source: 'phone', severity: 'warn', kind: 'link.offline', message: 'offline 4 min, mail manj@example.com' },
    { id: 'c', at: T0 - 3 * 3_600_000, source: 'relay', severity: 'error', kind: 'tool.morning_open', message: 'the PC did not answer' },
  ])
  return b
}

test('the panel shows cleaned messages and never the detail', () => {
  const data = panelData(book(), new URLSearchParams({ hours: '24' }))
  const json = JSON.stringify(data)
  assert.ok(!json.includes('manj@example.com'))
  assert.ok(!json.includes('src/lib.rs'), 'detail must not be served')
  assert.ok(!json.includes('sk-ABC'))
  assert.equal(data.entries.length, 3)
  assert.deepEqual(data.sources, ['pc', 'phone', 'relay'])
  assert.equal(data.days, 1)
  for (const c of data.summary.classes) assert.deepEqual(Object.keys(c).sort(), ['inPeriod', 'isNew', 'kind', 'lastAt', 'sample', 'severity'])
})

test('filters narrow the entries; odd values are bounded or ignored', () => {
  const b = book()
  assert.equal(panelData(b, new URLSearchParams({ hours: '1' })).entries.length, 2)
  assert.equal(panelData(b, new URLSearchParams({ severity: 'error' })).entries.length, 2)
  assert.equal(panelData(b, new URLSearchParams({ source: 'phone' })).entries.length, 1)
  assert.equal(panelData(b, new URLSearchParams({ text: 'bounds' })).entries.length, 1)
  assert.equal(panelData(b, new URLSearchParams({ severity: 'drop table' })).entries.length, 3)
  assert.equal(panelData(b, new URLSearchParams({ hours: '99999' })).hours, 336)
  assert.equal(panelData(b, new URLSearchParams({ hours: 'x' })).hours, 24)
  assert.equal(panelData(b, new URLSearchParams({ text: "' OR 1=1 --" })).entries.length, 0)
})

test('the page asks for its data beside itself, and writes text, never HTML', () => {
  assert.match(PANEL_HTML, /location\.pathname\.replace\(\/\\\/\+\$\/, ''\) \+ '\/panel\.json'/)
  assert.ok(!/innerHTML/.test(PANEL_HTML))
})

test('both routes are served on the web server, and the data route answers', async () => {
  const routes = new Map()
  const web = { register: r => { routes.set(r.path, r.resource); return () => routes.delete(r.path) }, getOrigin: () => 'http://127.0.0.1:3080' }
  const b = book()
  const ctx = {
    logger: { info() {}, warn() {} },
    inject: (_deps, fn) => fn({ webServer: web, effect: f => f() }),
  }
  const panel = registerErrorsPanel(ctx, () => b)
  assert.deepEqual([...routes.keys()].sort(), [PANEL_PATH, `${PANEL_PATH}/panel.json`])
  assert.equal(panel.address(), `http://127.0.0.1:3080${PANEL_PATH}`)
  const page = await routes.get(PANEL_PATH)(new Request(`http://x${PANEL_PATH}`))
  assert.match(page.headers.get('content-type'), /text\/html/)
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  const data = await routes.get(`${PANEL_PATH}/panel.json`)(new Request(`http://x${PANEL_PATH}/panel.json?severity=fatal`))
  assert.equal((await data.json()).entries.length, 1)
  const off = registerErrorsPanel(ctx, () => undefined)
  void off
})
