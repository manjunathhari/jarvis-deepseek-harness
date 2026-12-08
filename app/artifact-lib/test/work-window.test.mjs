// The Work window page (app/ui/work) in a real Chromium, the way the app serves it: its
// data comes from a stand-in for the app's commands, and the layout runs as WebAssembly in
// a worker. Nothing may load from outside the app.
//
// Needs app/ui/work/work.wasm: sh app/work-wasm/build.sh
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const ui = join(here, '..', '..', 'ui')
const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml' }

/** A brain like brain.json: MAP.md, `areas` hubs, things and ~`files` files spread over them, routines and apps. */
function makeBrain(areas = ['Clinic', 'Research', 'Registry', 'Learning', 'Personal', 'Home'], files = 600) {
  const nodes = [{ id: 'root', kind: 'root', label: 'MAP.md', area: '', layer: 'core', path: '', note: '', changed: 0, links: 0 }]
  const links = []
  const add = (n, from) => { nodes.push({ note: '', changed: 0, links: 0, path: '', ...n }); if (from !== undefined) links.push({ s: from, t: nodes.length - 1 }); return nodes.length - 1 }
  const info = []
  areas.forEach((title, a) => {
    const slug = title.toLowerCase()
    const hub = add({ id: `area:${slug}`, kind: 'area', label: title, area: slug, layer: 'core', path: `areas/${slug}.md` }, 0)
    const thing = add({ id: `${slug}:4`, kind: 'file', label: `${title} notes`, area: slug, layer: 'memory', path: `dan:${slug}`, note: 'the main folder' }, hub)
    add({ id: `${slug}:5`, kind: 'skill', label: `${title} audit`, area: slug, layer: 'skills', path: 'memory:audit' }, hub)
    add({ id: `${slug}:6`, kind: 'app', label: `${title} portal`, area: slug, layer: 'apps', path: 'https://example.org' }, hub)
    const n = Math.round(files / areas.length) - a * 5
    for (let i = 0; i < n; i++) add({ id: `f:${slug}/f${i}.md`, kind: 'file', label: `f${i}.md`, area: slug, layer: 'memory', path: `dan:${slug}/f${i}.md`, changed: 1765000000 }, thing)
    info.push({ slug, title, count: n + 3 })
  })
  for (const r of ['morning-review', 'work-map-check', 'jeeves-daily']) add({ id: `routine:${r}`, kind: 'routine', label: r, area: '', layer: 'routines' }, 0)
  for (const l of links) { nodes[l.s].links++; nodes[l.t].links++ }
  return { nodes, links, areas: info, dropped: 0 }
}

const NOW = Date.now()
function workData(brain = makeBrain()) {
  return {
    view: { view: 'rings', names: false, motion: false },
    zone: 'Asia/Kolkata', today: new Date(NOW).toISOString().slice(0, 10), brain,
    status: { builtAt: NOW - 3_600_000, pc: true, walked: 6, checkedAt: NOW - 7_200_000, errors: 0, warnings: 1, areas: 6, entries: 18 },
    next: { items: [{ id: 1, text: 'Clinic audit <b>pull</b>', due: '2026-12-01', overdue: true }, { id: 2, text: 'Paper draft', due: '2026-12-10', time: '18:00', tag: 'research', overdue: false }], asOf: NOW },
    waiting: { items: [{ what: "Alfred's plan for j9 needs your OK on the orb", who: 'you' }], asOf: NOW },
    routines: { items: [{ id: 'morning-review', name: 'Morning review', when: 'daily 07:30', next: NOW + 3_600_000, last: NOW - 60_000, outcome: 'ran' }, { id: 'jeeves-daily', name: 'Jeeves idea scout', when: 'daily', next: NOW + 7_200_000 }], asOf: NOW - 3_600_000 },
    activity: { items: [{ at: NOW - 86_400_000, op: 'add', message: 'Added Registry to Clinic.' }], asOf: NOW },
  }
}

let browser
before(async () => {
  assert.ok(existsSync(join(ui, 'work', 'work.wasm')), 'build the layout first: sh app/work-wasm/build.sh')
  browser = await chromium.launch()
})
after(async () => { await browser?.close() })

async function openWork(data = workData(), { cmd = null } = {}) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 780 } })
  const errors = []
  const requests = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('request', r => requests.push(r.url()))
  await page.context().route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://app.test') return route.abort()
    const file = join(ui, decodeURIComponent(url.pathname))
    if (!file.startsWith(ui) || !existsSync(file)) return route.fulfill({ status: 404, body: '' })
    return route.fulfill({ status: 200, contentType: TYPES[extname(file)] ?? 'text/plain', body: readFileSync(file) })
  })
  await page.addInitScript(({ data, cmd }) => {
    window.__calls = []
    window.__data = data
    const listeners = {}
    window.__TAURI__ = {
      core: { invoke: async (c, args) => { window.__calls.push({ cmd: c, args }); if (c === 'window_content') return { title: 'Work', kind: 'work', work: { data: window.__data, cmd } }; return null } },
      event: { listen: async (name, fn) => { listeners[name] = fn } },
      window: { getCurrentWindow: () => ({ label: 'w-1', ...Object.fromEntries(['minimize', 'toggleMaximize', 'close', 'startDragging'].map(m => [m, async () => { window.__calls.push({ cmd: `window.${m}` }) }])) }) },
    }
    window.__emit = (name, payload) => listeners[name]?.({ payload })
  }, { data, cmd })
  await page.goto('http://app.test/work/work.html')
  return { page, errors, requests }
}

/** Waits until the brain is laid out and drawn (MAP.md has a place on screen). */
const drawn = async (page) => {
  await page.waitForFunction(() => document.getElementById('counts').textContent.includes('items'))
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
}
/** How many canvas pixels are not blank. */
const painted = (page) => page.evaluate(() => {
  const c = document.getElementById('canvas')
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++
  return n
})

test('the window draws the brain, its chips and every panel, from its own files only', async () => {
  const { page, errors, requests } = await openWork()
  await drawn(page)
  assert.match(await page.locator('#counts').innerText(), /^\d+ items · \d+ links · 525 files from the PC$/)
  assert.equal(await page.locator('#area-chips .wk-chip').count(), 7)
  assert.match(await page.locator('#area-chips').innerText(), /Clinic\s+103/)
  assert.match(await page.locator('#kind-chips').innerText(), /routine\s+3/)
  assert.ok(await painted(page) > 5000, 'dots on the canvas')
  // Panels: text only (markup in a to-do stays text), ages, stale marks.
  assert.match(await page.locator('#next-list').innerText(), /late[\s\S]*Clinic audit <b>pull<\/b>[\s\S]*18:00[\s\S]*Paper draft\s*research/)
  assert.equal(await page.locator('#next-list b').count(), 0)
  assert.match(await page.locator('#waiting-list').innerText(), /j9 needs your OK/)
  assert.match(await page.locator('#routines-list').innerText(), /Morning review\s+ok[\s\S]*Jeeves idea scout\s+next/)
  assert.match(await page.locator('#p-routines .wk-age').innerText(), /server · 1 h/)
  assert.equal(await page.locator('#p-routines .wk-age.stale').count(), 1, 'a panel an hour old is marked')
  assert.match(await page.locator('#status').innerText(), /BRAIN · built 1 h ago[\s\S]*PC · 6 folders listed[\s\S]*MAP · checked 2 h ago · 1 to fix/)
  assert.match(await page.locator('#today-time').innerText(), /^\d\d:\d\d/)
  // The layout ran in the worker, from the app's own files.
  assert.ok(requests.some(u => u.endsWith('/work/layout-worker.js')), 'the worker loaded')
  assert.ok(requests.every(u => u.startsWith('http://app.test/')), `only the app's own files: ${requests.filter(u => !u.startsWith('http://app.test/'))}`)
  assert.deepEqual(errors, [])
  await page.close()
})

test('Dan\'s work_view isolates an area, a kind, a search, and focuses a thing with its card', async () => {
  const { page, errors } = await openWork()
  await drawn(page)
  await page.evaluate(() => window.__emit('work-cmd', { view: { view: 'rings', area: 'clinic', names: true, motion: false } }))
  assert.match(await page.locator('#area-chips .wk-chip.on').innerText(), /Clinic/)
  assert.match(await page.locator('#counts').innerText(), /· 105 shown/)
  assert.ok(await page.locator('#t-names').evaluate(e => e.classList.contains('on')))
  await page.evaluate(() => window.__emit('work-cmd', { view: { view: 'rings', kind: 'skill', names: false, motion: false } }))
  assert.match(await page.locator('#counts').innerText(), /· 13 shown/, 'six skills, the six hubs and MAP.md')
  await page.evaluate(() => window.__emit('work-cmd', { view: { view: 'rings', search: 'f12.md', names: false, motion: false } }))
  assert.match(await page.locator('#counts').innerText(), /· 7 shown/)
  assert.equal(await page.locator('#t-search').inputValue(), 'f12.md')
  await page.evaluate(() => window.__emit('work-cmd', { view: { view: 'rings', focus: 'research:4', names: false, motion: false } }))
  await page.waitForSelector('#card:not([hidden])')
  assert.match(await page.locator('#card').innerText(), /Research notes[\s\S]*file[\s\S]*Research[\s\S]*dan:research[\s\S]*the main folder/)
  await page.locator('#card .wk-x').click()
  assert.equal(await page.locator('#card').isHidden(), true)
  assert.deepEqual(errors, [])
  await page.close()
})

test('the mouse: a click on a dot opens its card, chips filter, the wheel zooms', async () => {
  const { page, errors } = await openWork()
  await drawn(page)
  await page.waitForTimeout(100)
  const at = await page.evaluate(() => {
    const r = document.getElementById('canvas').getBoundingClientRect()
    // The Registry hub: pick it through the page's own drawing.
    const hub = [...document.querySelectorAll('#area-chips .wk-chip')].length
    return { r: { x: r.x, y: r.y }, hub }
  })
  assert.equal(at.hub, 7)
  const pos = await page.evaluate(() => window.WorkWindow.screenOf('area:registry'))
  {
    await page.mouse.click(at.r.x + pos[0], at.r.y + pos[1])
    await page.waitForSelector('#card:not([hidden])')
    assert.match(await page.locator('#card h3').innerText(), /^Registry$/)
  }
  await page.locator('#area-chips .wk-chip', { hasText: 'Home' }).click()
  assert.match(await page.locator('#counts').innerText(), /shown/)
  await page.locator('#area-chips .wk-chip', { hasText: 'all areas' }).click()
  assert.doesNotMatch(await page.locator('#counts').innerText(), /shown/)
  const before = await painted(page)
  await page.mouse.move(at.r.x + 400, at.r.y + 300)
  await page.mouse.wheel(0, -600)
  await page.waitForTimeout(100)
  assert.notEqual(await painted(page), before, 'zoomed')
  await page.locator('#t-full').click()
  assert.ok(await page.locator('#lay').evaluate(e => e.classList.contains('full')))
  assert.deepEqual(errors, [])
  await page.close()
})

test('an empty map says how to start, and a big brain stays quick', async () => {
  const empty = workData({ nodes: [{ id: 'root', kind: 'root', label: 'MAP.md', area: '', layer: 'core', path: '', note: '', changed: 0, links: 0 }], links: [], areas: [], dropped: 0 })
  const a = await openWork(empty)
  await drawn(a.page)
  assert.match(await a.page.locator('#empty').innerText(), /work map has no areas yet/)
  assert.deepEqual(a.errors, [])
  await a.page.close()

  const b = await openWork(workData(makeBrain(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'], 2900)))
  const t0 = Date.now()
  await drawn(b.page)
  assert.ok(Date.now() - t0 < 3000, 'laid out and drawn within 3 s')
  // Hovering redraws quickly.
  const ms = await b.page.evaluate(async () => {
    const c = document.getElementById('canvas').getBoundingClientRect()
    const t = performance.now()
    for (let i = 0; i < 20; i++) window.dispatchEvent(Object.assign(new MouseEvent('mousemove', { clientX: c.x + 300 + i * 5, clientY: c.y + 250, bubbles: true })))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    return performance.now() - t
  })
  assert.ok(ms < 1000, `20 hovers took ${ms} ms`)
  assert.deepEqual(b.errors, [])
  await b.page.close()
})

// WORK_SHOT=path: a picture of the window with a full brain (for a person to look at).
if (process.env.WORK_SHOT) test('screenshot', async () => {
  const { page } = await openWork()
  await page.setViewportSize({ width: 1500, height: 940 })
  await drawn(page)
  await page.addStyleTag({ content: 'html, body { background: radial-gradient(ellipse at 30% 0%,#2a3fb0 0,#13207a 45%,#0a0f4a 100%) !important }' })
  await page.waitForTimeout(300)
  await page.screenshot({ path: process.env.WORK_SHOT })
  await page.close()
})
