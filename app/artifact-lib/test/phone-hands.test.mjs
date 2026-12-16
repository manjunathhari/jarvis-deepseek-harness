// Dan's hands on the phone, the page side (app/ui/hands.js) in a real Chromium over a pretend
// Android app: phone.call frames go to DanAndroid.handsCall and the answers back as
// phone_result; phone.control follows the helper's state; the Settings rows. The helper's own
// rules are tested in app/android/awake-test (DanHandsRulesTest).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'

const here = dirname(fileURLToPath(import.meta.url))
const ui = join(here, '..', '..', 'ui')
const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

let browser, server, origin
before(async () => {
  browser = await chromium.launch()
  server = createServer((req, res) => {
    const file = join(ui, decodeURIComponent(new URL(req.url, 'http://x').pathname))
    if (!file.startsWith(ui) || !existsSync(file)) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'text/plain' })
    res.end(readFileSync(file))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  origin = `http://localhost:${server.address().port}`
})
after(async () => { await browser?.close(); server?.close() })

/** The phone page over a pretend Android app (DanAndroid recorded). */
async function openPhone(context, setup = {}) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript((setup) => {
    for (const [k, v] of Object.entries(setup.storage ?? {})) localStorage.setItem(k, v)
    // The Android app's bridge (app/android/patch.py), as a recorder.
    window.__reports = []
    window.__native = []
    window.__exempt = setup.exempt ?? false
    window.DanAndroid = {
      report: (json) => window.__reports.push(JSON.parse(json)),
      touch: () => {},
      batteryExempt: () => window.__exempt,
      askBatteryExemption: () => window.__native.push('askBattery'),
      openAppSettings: () => window.__native.push('appSettings'),
      openYouTube: () => {},
      handsState: () => JSON.stringify(window.__hands),
      handsCall: (id, json) => window.__native.push({ id, req: JSON.parse(json) }),
      handsPick: () => window.__native.push('pick'),
      handsOpenSettings: () => window.__native.push('a11y'),
      handsResume: () => { window.__hands.stopped = false; window.__native.push('resume') },
    }
    window.__hands = setup.hands ?? { enabled: false, stopped: false, apps: [] }
    window.__calls = []
    const handlers = {}
    let n = 0
    window.__TAURI__ = {
      core: {
        Channel: class { constructor() { this.onmessage = null } },
        convertFileSrc: (p) => p,
        invoke: async (cmd, args) => {
          window.__calls.push({ cmd, args })
          if (cmd === 'link_status') return localStorage.getItem('test.link') || 'online'
          if (cmd === 'say') { window.__lastSay = `req-${Date.now()}-${++n}`; return window.__lastSay }
          if (cmd === 'phone_notes') return []
          if (cmd === 'files_settings') return { paused: false, sync: false }
          return null
        },
      },
      event: { listen: async (name, fn) => { (handlers[name] ||= []).push(fn); return () => {} } },
    }
    window.__emit = (name, payload) => { for (const fn of handlers[name] ?? []) fn({ payload }) }
    window.__frame = (f) => window.__emit('jarvis-frame', { v: 1, ...f })
  }, setup)
  await page.goto(`${origin}/phone.html`)
  await page.waitForFunction(() => window.DanChat && document.getElementById('log'))
  return { page, errors }
}



const calls = (page, cmd) => page.evaluate((cmd) => window.__calls.filter(c => c.cmd === cmd).map(c => c.args), cmd)
const ON = { enabled: true, stopped: false, apps: [{ pkg: 'com.rapido.passenger', name: 'Rapido', installed: true }, { pkg: 'com.gone', name: 'Gone', installed: false }] }

test('phone.control: on with installed folder apps, off with a reason, again on ready', async () => {
  const context = await browser.newContext()
  try {
    const { page, errors } = await openPhone(context, { hands: ON })
    await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'phone_control'))
    assert.deepEqual((await calls(page, 'phone_control')).at(-1), { on: true, apps: ['Rapido'], reason: null })
    // Stopped from the bar: the helper tells the page, which says off.
    await page.evaluate(() => { window.__hands.stopped = true; window.danNative('hands') })
    const off = (await calls(page, 'phone_control')).at(-1)
    assert.equal(off.on, false)
    assert.match(off.reason, /stopped/)
    assert.equal(await page.locator('#hands-resume').evaluate(e => e.hidden), false)
    // A new link gets the state again even when nothing changed.
    const before = (await calls(page, 'phone_control')).length
    await page.evaluate(() => window.__frame({ type: 'ready' }))
    assert.equal((await calls(page, 'phone_control')).length, before + 1)
    // Other danNative actions still reach awake.js.
    await page.evaluate(() => window.danNative('network'))
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})

test('phone.call goes to the helper; its answer comes back as phone_result, once', async () => {
  const context = await browser.newContext()
  try {
    const { page, errors } = await openPhone(context, { hands: ON })
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'r-1', tool: 'look', args: { app: 'Rapido' } }))
    const sent = await page.evaluate(() => window.__native.filter(n => typeof n === 'object'))
    assert.deepEqual(sent, [{ id: 'r-1', req: { tool: 'look', app: 'Rapido' } }])
    await page.evaluate(() => window.danHandsDone('r-1', JSON.stringify({ ok: true, text: '{"app":"Rapido","elements":[],"more":0}' })))
    await page.evaluate(() => window.danHandsDone('r-1', JSON.stringify({ ok: true, text: 'again' })))
    assert.deepEqual(await calls(page, 'phone_result'), [{ requestId: 'r-1', ok: true, text: '{"app":"Rapido","elements":[],"more":0}', error: null }])
    // A refusal carries only its code.
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'r-2', tool: 'look', args: {} }))
    await page.evaluate(() => window.danHandsDone('r-2', JSON.stringify({ ok: false, error: 'LOCKED' })))
    assert.deepEqual((await calls(page, 'phone_result')).at(-1), { requestId: 'r-2', ok: false, text: null, error: 'LOCKED' })
    // A bad request id is ignored; an unasked answer is ignored.
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'bad id!', tool: 'look', args: {} }))
    await page.evaluate(() => window.danHandsDone('r-9', '{"ok":true,"text":"x"}'))
    assert.equal((await calls(page, 'phone_result')).length, 2)
    // Phase 2 steps carry their item number, text and direction, and nothing else.
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'r-3', tool: 'type', args: { ref: 2, text: 'MG Road', extra: 'x' } }))
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'r-4', tool: 'scroll', args: { dir: 'sideways', ref: 1.5 } }))
    const steps = await page.evaluate(() => window.__native.filter(n => typeof n === 'object').slice(-2))
    assert.deepEqual(steps, [{ id: 'r-3', req: { tool: 'type', ref: 2, text: 'MG Road' } }, { id: 'r-4', req: { tool: 'scroll' } }])
    // Phase 3: a press carries its item number and Dan's note for the phone's yes box.
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'r-5', tool: 'press', args: { ref: 3, note: 'Bike to MG Road', text: 'x' } }))
    await page.evaluate(() => window.__frame({ type: 'phone.call', requestId: 'r-6', tool: 'press', args: { ref: 3, note: 7 } }))
    const presses = await page.evaluate(() => window.__native.filter(n => typeof n === 'object').slice(-2))
    assert.deepEqual(presses, [{ id: 'r-5', req: { tool: 'press', ref: 3, note: 'Bike to MG Road', text: 'x' } }, { id: 'r-6', req: { tool: 'press', ref: 3 } }])
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})

test('Settings: status, apps, picker and Android switch buttons', async () => {
  const context = await browser.newContext()
  try {
    const { page, errors } = await openPhone(context, { hands: { enabled: false, stopped: false, apps: [] } })
    assert.equal(await page.locator('#hands-settings').evaluate(e => e.hidden), false)
    assert.match(await page.locator('#hands-status').textContent(), /off/)
    assert.deepEqual((await calls(page, 'phone_control')).at(-1)?.on, false)
    await page.evaluate(() => { window.__hands = { enabled: true, stopped: false, apps: [{ pkg: 'p', name: 'Uber', installed: true }] }; window.danNative('hands') })
    assert.match(await page.locator('#hands-status').textContent(), /On/)
    assert.match(await page.locator('#hands-apps').textContent(), /Uber/)
    await page.evaluate(() => { document.getElementById('hands-pick').click(); document.getElementById('hands-android').click() })
    assert.deepEqual(await page.evaluate(() => window.__native.filter(n => typeof n === 'string' && n !== 'appSettings')), ['pick', 'a11y'])
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})

test('without the hands bridge (older app, PC) nothing runs', async () => {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await page.addInitScript(() => {
      window.__TAURI__ = { core: { invoke: async () => null }, event: { listen: async () => () => {} } }
    })
    await page.goto(`${origin}/hands.js`)
    await page.addScriptTag({ url: `${origin}/hands.js` })
    assert.equal(await page.evaluate(() => typeof window.danHandsDone), 'undefined')
  } finally { await context.close() }
})
