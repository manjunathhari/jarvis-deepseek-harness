// "Keep Dan running with the screen off", the page side (app/ui/awake.js) in a real Chromium
// over a pretend Android app: what the page reports to DanService (setting, idle time, voice,
// speaking, busy, on screen), what it does with the service's actions, the Settings rows and
// the one-time battery prompt. The service's own rules are tested in app/android/awake-test.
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
    }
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


const last = (page) => page.evaluate(() => window.__reports.at(-1))

test('reports the setting (on by default), idle time and what Dan is doing', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 800 } })
  const { page, errors } = await openPhone(context, { exempt: true })
  await page.waitForFunction(() => window.__reports.length > 0)
  assert.deepEqual(await last(page), { keep: true, idleMin: 30, voiceOn: false, speaking: false, busy: false, visible: true })
  // A reply being written counts as busy.
  await page.evaluate(() => window.__frame({ type: 'turn.start', requestId: 'r-1', origin: 'helper' }))
  await page.waitForFunction(() => window.__reports.at(-1).busy === true)
  await page.evaluate(() => window.__frame({ type: 'turn.end', requestId: 'r-1', status: 'completed' }))
  await page.waitForFunction(() => window.__reports.at(-1).busy === false)
  assert.deepEqual(errors, [])
  await context.close()
})

test('Settings: turning it off reports keep false; idle time is kept', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 800 } })
  const { page, errors } = await openPhone(context, { exempt: true })
  await page.click('#gear')
  assert.equal(await page.isVisible('#keep-running'), true)
  assert.equal(await page.isChecked('#keep-running'), true)
  assert.equal(await page.isVisible('#battery-ok'), true)
  await page.selectOption('#idle-min', '10')
  await page.waitForFunction(() => window.__reports.at(-1).idleMin === 10)
  await page.uncheck('#keep-running')
  await page.waitForFunction(() => window.__reports.at(-1).keep === false)
  assert.equal(await page.evaluate(() => localStorage.getItem('dan.keepRunning')), 'off')
  assert.equal(await page.isVisible('#idle-min'), false, 'the rest of the rows hide with it off')
  assert.deepEqual(errors, [])
  await context.close()
})

test('the battery prompt shows once in plain words and opens Android\'s own prompt', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 800 } })
  const { page, errors } = await openPhone(context, { exempt: false })
  await page.waitForSelector('#battery-ask:not([hidden])', { timeout: 8000 })
  assert.match(await page.textContent('#battery-ask'), /screen is off/)
  await page.click('#battery-ask-yes')
  assert.deepEqual(await page.evaluate(() => window.__native), ['askBattery'])
  assert.equal(await page.evaluate(() => localStorage.getItem('dan.askedBattery')), '1')
  // Settings keeps the button for later.
  await page.click('#gear')
  assert.equal(await page.isVisible('#battery-allow'), true)
  await page.click('#battery-phone')
  assert.deepEqual(await page.evaluate(() => window.__native), ['askBattery', 'appSettings'])
  assert.deepEqual(errors, [])
  await context.close()
})

test('the prompt does not come back once asked', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 800 } })
  const { page } = await openPhone(context, { exempt: false, storage: { 'dan.askedBattery': '1' } })
  await page.waitForTimeout(5000)
  assert.equal(await page.isVisible('#battery-ask'), false)
  await context.close()
})

test('the service\'s actions reach the page: network and wake reconnect at once', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 800 } })
  const { page, errors } = await openPhone(context, { exempt: true })
  await page.waitForFunction(() => typeof window.danNative === 'function')
  await page.evaluate(() => window.danNative('network'))
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'link_kick'))
  // Unknown actions are ignored.
  await page.evaluate(() => window.danNative('format-the-phone'))
  for (const a of ['stop', 'pause', 'resume', 'duck', 'unduck', 'rest', 'wake', 'mute', 'disconnect']) await page.evaluate((a) => window.danNative(a), a)
  assert.deepEqual(errors, [])
  await context.close()
})

test('with no Android bridge (the PC, a browser) none of it shows', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 800 } })
  const page = await context.newPage()
  await page.addInitScript(() => {
    window.__TAURI__ = { core: { Channel: class {}, convertFileSrc: (p) => p, invoke: async (cmd) => (cmd === 'link_status' ? 'online' : cmd === 'phone_notes' ? [] : null) }, event: { listen: async () => () => {} } }
  })
  await page.goto(`${origin}/phone.html`)
  await page.waitForFunction(() => document.getElementById('log'))
  await page.click('#gear')
  assert.equal(await page.isVisible('#keep-running'), false)
  assert.equal(await page.evaluate(() => typeof window.danNative), 'undefined')
  await context.close()
})
