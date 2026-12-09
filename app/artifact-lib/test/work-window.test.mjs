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
    for (let i = 0; i < n; i++) add({ id: `f:${slug}/f${i}.md`, kind: 'file', label: `f${i}.md`, area: slug, layer: 'memory', path: `dan:${slug}/f${i}.md`, changed: Math.floor(Date.now() / 1000) - ((i * 37 + a * 11) % 45) * 86_400 }, thing)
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
    jobs: { items: JOBS, asOf: NOW },
  }
}
const JOBS = [
  { id: 'j12', what: 'Add a health_check tool for Dan', state: 'awaiting_review', section: 'waiting', ask: 'Plan v1 is ready for your yes, changes or no.', steps: [], stepState: [], spent: 0.4, budget: 5, at: NOW - 120_000 },
  {
    id: 'j11', what: 'Reminder snooze <img src=x>', state: 'testing', section: 'running', spent: 2.15, budget: 8, at: NOW - 30_000,
    steps: ['Read the reminder code', 'Write a failing test', 'Add snooze', 'Wire the tool', 'Run the tests', 'Open the PR', 'Fix CI'],
    stepState: ['d', 'd', 'd', 'r', 'p', 'p', 'p'],
    action: 'npm test -- reminders', tests: { passed: 3, failed: 1, last: 'npm test', lastPass: false },
    failure: { step: 'Run the tests', error: 'expected snoozed, got due', log: 'not ok 4 - snooze\n  at reminders.test.mjs:88' },
  },
  { id: 'j10', what: 'Phone battery tile', state: 'done', section: 'recent', steps: [], stepState: [], spent: 1.1, pr: 86, at: NOW - 7_200_000 },
]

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

test('the six views: tabs and Dan switch them, each draws, the camera keeps a focus', async () => {
  const { page, errors } = await openWork()
  await drawn(page)
  const shots = {}
  for (const name of ['circle', 'areas', 'links', 'timeline', 'orbit', 'rings']) {
    await page.locator(`.wk-tab[data-view="${name}"]`).click()
    await page.waitForFunction((n) => document.querySelector('.wk-tab.on')?.dataset.view === n, name)
    await page.waitForTimeout(150)
    shots[name] = await painted(page)
    assert.ok(shots[name] > 3000, `${name} has dots on the canvas (${shots[name]})`)
    // Every view puts the Registry hub somewhere on the canvas (the timeline keeps hubs off it).
    const at = await page.evaluate(() => window.WorkWindow.screenOf('f:clinic/f3.md'))
    assert.ok(at.every(Number.isFinite), `${name}: a file has a place`)
  }
  assert.equal(new Set(Object.values(shots)).size, 6, 'each view draws differently')
  // Dan switches the view, and a focus survives the switch (the card stays, the camera flies there).
  await page.evaluate(() => window.__emit('work-cmd', { view: { view: 'areas', focus: 'clinic:5', names: false, motion: false } }))
  await page.waitForFunction(() => document.querySelector('.wk-tab.on')?.dataset.view === 'areas')
  await page.waitForSelector('#card:not([hidden])')
  await page.evaluate(() => window.__emit('work-cmd', { view: { view: 'orbit', focus: 'clinic:5', names: false, motion: true } }))
  await page.waitForFunction(() => document.querySelector('.wk-tab.on')?.dataset.view === 'orbit')
  await page.waitForTimeout(600)
  assert.match(await page.locator('#card h3').innerText(), /^Clinic audit$/)
  // The globe turns with motion on.
  const a = await page.evaluate(() => window.WorkWindow.screenOf('f:clinic/f3.md'))
  await page.waitForTimeout(400)
  const b = await page.evaluate(() => window.WorkWindow.screenOf('f:clinic/f3.md'))
  assert.notDeepEqual(a, b, 'the orbit turns')
  assert.deepEqual(errors, [])
  await page.close()
})

test('search lists the best matches, Enter flies to the first; the card lists linked things', async () => {
  const { page, errors } = await openWork()
  await drawn(page)
  await page.locator('#t-search').fill('audit')
  await page.waitForSelector('#found:not([hidden]) li')
  const list = await page.locator('#found li').allInnerTexts()
  assert.ok(list.length >= 6 && list.length <= 8, list.join(' | '))
  assert.match(list[0], /audit/i)
  await page.keyboard.press('ArrowDown')
  assert.match(await page.locator('#found li.sel').innerText(), /audit/i)
  await page.keyboard.press('Enter')
  await page.waitForSelector('#card:not([hidden])')
  assert.match(await page.locator('#card h3').innerText(), /audit$/)
  assert.equal(await page.locator('#found').isHidden(), true)
  // The card's linked list: its hub first, each a button that moves the focus.
  const first = page.locator('#card .wk-linked button').first()
  const hub = await first.innerText()
  assert.match(hub, /^(Clinic|Research|Registry|Learning|Personal|Home)$/)
  await first.click()
  await page.waitForFunction((h) => document.querySelector('#card h3')?.textContent === h, hub)
  assert.match(await page.locator('#card .wk-linked').innerText(), /MAP.md/, 'a hub links to MAP.md')
  await page.locator('#t-search').fill('zzzz')
  await page.waitForSelector('#found li.none')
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
  // Every other view of the big brain lays out and draws quickly too (links is the force layout).
  for (const name of ['circle', 'areas', 'links', 'timeline', 'orbit']) {
    const t1 = Date.now()
    await b.page.locator(`.wk-tab[data-view="${name}"]`).click()
    await b.page.waitForFunction(async (n) => document.querySelector('.wk-tab.on')?.dataset.view === n, name)
    await b.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    assert.ok(Date.now() - t1 < 3000, `${name} within 3 s (${Date.now() - t1} ms)`)
  }
  assert.deepEqual(b.errors, [])
  await b.page.close()
})

test("Alfred's jobs: waiting first, live steps round the current one, tests and where it stopped; updates come alone", async () => {
  const { page, errors } = await openWork()
  await drawn(page)
  const jobs = page.locator('#jobs-list')
  assert.match(await page.locator('#jobs-count').innerText(), /2 live · 1 finished/)
  assert.equal(await jobs.locator('.wk-job').count(), 3)
  assert.match(await jobs.locator('.wk-job').nth(0).innerText(), /j12[\s\S]*your yes[\s\S]*\$0\.40 of \$5[\s\S]*Plan v1 is ready/)
  const run = jobs.locator('.wk-job').nth(1)
  assert.match(await run.innerText(), /j11[\s\S]*Reminder snooze <img src=x>[\s\S]*\$2\.15 of \$8/)
  assert.equal(await jobs.locator('img').count(), 0, 'job text is never markup')
  assert.deepEqual(await run.locator('.wk-steps li').allInnerTexts(), ['✓ +2 done', '✓ Add snooze', '● Wire the tool', '○ Run the tests', '○ Open the PR', '○ Fix CI'])
  assert.match(await run.locator('.wk-job-now').innerText(), /Now: npm test -- reminders/)
  assert.match(await run.locator('.wk-job-tests.bad').innerText(), /3 passed · 1 failed · last failed: npm test/)
  assert.match(await run.locator('.wk-job-fail').innerText(), /Stopped at: Run the tests[\s\S]*expected snoozed, got due[\s\S]*not ok 4 - snooze\s+at reminders/)
  assert.match(await jobs.locator('.wk-job').nth(2).innerText(), /j10[\s\S]*done[\s\S]*PR 86 · \$1\.10/)
  assert.match(await page.locator('#p-jobs .wk-age').innerText(), /server · /)
  // A jobs-only update (the app merges it into the window's data): the panel follows, the brain stays.
  const calls = await page.evaluate(() => window.__calls.length)
  await page.evaluate(() => {
    window.__data = { ...window.__data, jobs: { items: [{ id: 'j11', what: 'Reminder snooze', state: 'pushing', section: 'running', steps: ['a', 'b'], stepState: ['d', 'r'], action: 'git push', at: Date.now() }], asOf: Date.now() } }
    window.__emit('content-updated', {})
  })
  await page.waitForFunction(() => document.getElementById('jobs-count').textContent === '1 live · 0 finished')
  assert.match(await jobs.innerText(), /pushing[\s\S]*✓ a[\s\S]*● b[\s\S]*Now: git push/)
  assert.ok(await page.evaluate(() => window.__calls.filter(c => c.cmd === 'window_content').length) >= 1)
  assert.ok(calls > 0)
  assert.match(await page.locator('#counts').innerText(), /items/)
  // Alfred off on the server; no jobs yet.
  await page.evaluate(() => { window.__data = { ...window.__data, jobs: { items: [], asOf: Date.now(), off: true } }; window.__emit('content-updated', {}) })
  await page.waitForFunction(() => document.getElementById('jobs-count').textContent === 'Alfred is off on this server.')
  await page.evaluate(() => { window.__data = { ...window.__data, jobs: { items: [], asOf: Date.now() } }; window.__emit('content-updated', {}) })
  await page.waitForFunction(() => document.getElementById('jobs-list').textContent.includes('No jobs yet'))
  assert.deepEqual(errors, [])
  await page.close()
})

// WORK_SHOT=path: a picture of the window with a full brain (for a person to look at).
// WORK_SHOT_VIEWS=dir: one picture per view, dir/<view>.png.
if (process.env.WORK_SHOT || process.env.WORK_SHOT_VIEWS) test('screenshot', async () => {
  const { page } = await openWork()
  await page.setViewportSize({ width: 1500, height: 940 })
  await drawn(page)
  await page.addStyleTag({ content: 'html, body { background: radial-gradient(ellipse at 30% 0%,#2a3fb0 0,#13207a 45%,#0a0f4a 100%) !important }' })
  await page.waitForTimeout(300)
  if (process.env.WORK_SHOT) await page.screenshot({ path: process.env.WORK_SHOT })
  if (process.env.WORK_SHOT_VIEWS) {
    for (const name of ['rings', 'circle', 'areas', 'links', 'timeline', 'orbit']) {
      await page.evaluate((n) => window.__emit('work-cmd', { view: { view: n, names: false, motion: false } }), name)
      await page.waitForTimeout(400)
      await page.screenshot({ path: join(process.env.WORK_SHOT_VIEWS, `${name}.png`) })
    }
  }
  await page.close()
})
