#!/usr/bin/env node
// alfred-screenshot <url> <out.png> [--width 1280] [--height 800] [--wait 500] [--full]
// A screenshot with the headless Chromium in Alfred's box, to look at with read_image.
'use strict'
const { chromium } = require(process.env.ALFRED_PLAYWRIGHT || '/usr/local/lib/node_modules/playwright')

const args = process.argv.slice(2)
const flag = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : d }
const width = Number(flag('width', 1280))
const height = Number(flag('height', 800))
const wait = Number(flag('wait', 500))
const full = args.includes('--full') ? (args.splice(args.indexOf('--full'), 1), true) : false
const [url, out] = args
if (!url || !out || !/^(https?|file):/.test(url)) {
  console.error('usage: alfred-screenshot <http(s) or file url> <out.png> [--width 1280] [--height 800] [--wait 500] [--full]')
  process.exit(2)
}

;(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage({ viewport: { width, height } })
    const errors = []
    page.on('pageerror', e => errors.push(String(e.message || e)))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    const res = await page.goto(url, { waitUntil: 'load', timeout: 30_000 })
    await page.waitForTimeout(wait)
    await page.screenshot({ path: out, fullPage: full })
    console.log(`saved ${out} (${width}x${height}${full ? ', full page' : ''}), HTTP ${res ? res.status() : '?'}`)
    if (errors.length) console.log(`page errors:\n${errors.slice(0, 20).join('\n')}`)
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(String(e && e.message || e)); process.exit(1) })
