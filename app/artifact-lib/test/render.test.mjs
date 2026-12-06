// Renders every artifact type in a real Chromium (the engine of WebView2 and Android's
// WebView), the way the app does: a host page with <iframe sandbox="allow-scripts"> on
// one origin, the artifact frame served from another with the app's CSP.
//
// Run: npm ci && npm run build && npx playwright install chromium && npm test
//
// serveArtifact() mirrors app/src-tauri/src/artifact.rs (routes, CSP, data
// embedding). Keep the two in step.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import * as F from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ui = join(here, '..', '..', 'ui', 'artifact')
const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

const artifacts = new Map() // windowId -> { type, versions: { n: content }, latest, language, network }
let artifactServer, hostServer, browser, base, hostBase

function csp(self, network) {
  const net = network ? ' https:' : ''
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' ${self}${net}`,
    `style-src 'unsafe-inline' ${self}${net}`,
    `img-src data: blob: ${self}${net}`,
    `font-src data: ${self}${net}`,
    `media-src data: blob: ${self}${net}`,
    `connect-src ${network ? 'https: wss:' : "'none'"}`,
    "frame-src 'none'", "worker-src blob:", "form-action 'none'", "base-uri 'none'",
  ].join('; ')
}

function frameDoc(a, view) {
  const data = JSON.stringify({ type: a.type, content: a.content, language: a.language ?? '', view }).replace(/</g, '\\u003c')
  return readFileSync(join(ui, 'frame.html'), 'utf8').replace('__DAN_ARTIFACT_DATA__', () => data)
}

function guardHtml(content) {
  const tag = '<script src="/guard.js"></script>'
  const m = /<head[^>]*>/i.exec(content) ?? /<html[^>]*>/i.exec(content)
  return m ? content.slice(0, m.index + m[0].length) + tag + content.slice(m.index + m[0].length) : tag + content
}

function serveArtifact(req, res) {
  const url = new URL(req.url, 'http://x')
  const self = `http://localhost:${artifactServer.address().port}`
  let m
  if ((m = /^\/v\/([\w-]+)\/(\d+)\/(preview|code)$/.exec(url.pathname))) {
    const a = artifacts.get(m[1])
    const content = a?.versions?.[m[2]] ?? (m[2] === '1' ? a?.content : undefined)
    if (content === undefined) return res.writeHead(404).end()
    const body = a.type === 'html' && m[3] === 'preview' ? guardHtml(content) : frameDoc({ ...a, content }, m[3])
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp(self, a.network) })
    return res.end(body)
  }
  const file = url.pathname === '/frame.js' || url.pathname === '/frame.css' || url.pathname === '/guard.js'
    ? join(ui, url.pathname.slice(1))
    : (m = /^\/lib\/([\w.-]+)$/.exec(url.pathname)) ? join(ui, 'lib', m[1]) : null
  if (!file || !existsSync(file)) return res.writeHead(404).end()
  const type = file.endsWith('.js') ? 'text/javascript' : 'text/css'
  res.writeHead(200, { 'content-type': type })
  res.end(readFileSync(file))
}

before(async () => {
  artifactServer = createServer(serveArtifact).listen(0)
  hostServer = createServer((req, res) => {
    // The app's own pages (the PC panel, the phone page), as Tauri would serve them.
    const path = new URL(req.url, 'http://x').pathname
    if (path.startsWith('/ui/')) {
      const file = join(here, '..', '..', path)
      if (!file.startsWith(join(here, '..', '..', 'ui')) || !existsSync(file)) return res.writeHead(404).end()
      const types = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
      res.writeHead(200, { 'content-type': types[file.split('.').pop()] ?? 'application/octet-stream' })
      return res.end(readFileSync(file))
    }
    const id = new URL(req.url, 'http://x').searchParams.get('id')
    const view = new URL(req.url, 'http://x').searchParams.get('view') ?? 'preview'
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<!doctype html><body style="margin:0"><iframe id="f" sandbox="allow-scripts" style="width:900px;height:700px;border:0" src="${base}/v/${id}/1/${view}"></iframe></body>`)
  }).listen(0)
  await Promise.all([new Promise(r => artifactServer.once('listening', r)), new Promise(r => hostServer.once('listening', r))])
  base = `http://localhost:${artifactServer.address().port}`
  hostBase = `http://127.0.0.1:${hostServer.address().port}`
  browser = await chromium.launch()
})
after(async () => { await browser?.close(); artifactServer?.close(); hostServer?.close() })

async function open(id, a, view = 'preview') {
  artifacts.set(id, a)
  const page = await browser.newPage({ viewport: { width: 920, height: 720 } })
  const errors = []
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  await page.goto(`${hostBase}/?id=${id}&view=${view}`)
  const frame = page.frames().find(f => f.url().startsWith(base))
  assert.ok(frame, 'artifact frame loaded')
  return { page, frame, errors }
}

test('react calculator works (Tailwind styles applied)', async () => {
  const { page, frame } = await open('calc', { type: 'react', content: F.calculator })
  await frame.waitForSelector('#display')
  for (const k of ['7', '×', '6', '=']) await frame.click(`button[data-key="${k}"]`)
  assert.equal((await frame.textContent('#display')).trim(), '42')
  const bg = await frame.$eval('button[data-key="7"]', el => getComputedStyle(el).backgroundColor)
  assert.notEqual(bg, 'rgba(0, 0, 0, 0)', 'Tailwind classes were applied')
  await page.screenshot({ path: '/tmp/artifact-calculator.png' })
  await page.close()
})

test('recharts chart with a lucide icon renders', async () => {
  const { page, frame } = await open('chart', { type: 'react', content: F.chart })
  await frame.waitForSelector('.recharts-line-curve', { timeout: 15_000 })
  await page.waitForTimeout(1800) // the line draws itself in
  assert.ok(await frame.$('h1 svg'), 'lucide icon drawn')
  assert.ok(!(await frame.$('.artifact-error')))
  await page.screenshot({ path: '/tmp/artifact-chart.png' })
  await page.close()
})

test('markdown document: table, highlighted code, mermaid inside', async () => {
  const { page, frame } = await open('doc', { type: 'markdown', content: F.documentMd })
  await frame.waitForSelector('.doc table')
  assert.equal(await frame.$$eval('.doc table tr', r => r.length), 3)
  assert.ok(await frame.$('.doc pre code .hljs-keyword'), 'python highlighted')
  await frame.waitForSelector('.doc .mermaid svg', { timeout: 15_000 })
  await page.screenshot({ path: '/tmp/artifact-document.png' })
  await page.close()
})

test('svg, mermaid, code and html artifacts render', async () => {
  let r = await open('svg', { type: 'svg', content: F.svg })
  await r.frame.waitForSelector('.diagram svg rect'); await r.page.close()
  r = await open('mmd', { type: 'mermaid', content: F.mermaid })
  await r.frame.waitForSelector('.diagram svg', { timeout: 15_000 })
  assert.ok(!(await r.frame.$('.artifact-error'))); await r.page.close()
  r = await open('code', { type: 'code', content: F.code, language: 'rust' })
  await r.frame.waitForSelector('.code .hljs-keyword')
  assert.equal(await r.frame.$$eval('.code tr', rows => rows.length), 4)
  assert.ok((await r.frame.textContent('.code')).includes('<script>alert(1)</script>'), 'code shown as text, not run')
  await r.page.screenshot({ path: '/tmp/artifact-code.png' }); await r.page.close()
  r = await open('html', { type: 'html', content: F.html })
  await r.frame.waitForFunction(() => document.getElementById('t')?.textContent === 'Plain HTML with script'); await r.page.close()
})

test('code view of a react artifact shows its source', async () => {
  const { page, frame } = await open('calc-code', { type: 'react', content: F.calculator }, 'code')
  await frame.waitForSelector('.code')
  assert.ok((await frame.textContent('.code')).includes('export default function Calculator'))
  await page.close()
})

test('a broken component shows its error instead of a blank page', async () => {
  const { page, frame } = await open('bad', { type: 'react', content: 'export default function X() { return <div>{undefined.x}</div> }' })
  await frame.waitForSelector('.artifact-error')
  const { page: p2, frame: f2 } = await open('bad2', { type: 'react', content: 'export default function X() { return <div> }' })
  await f2.waitForSelector('.artifact-error')
  assert.match(await f2.textContent('.artifact-error'), /does not compile/)
  const { page: p3, frame: f3 } = await open('bad3', { type: 'react', content: "import x from 'fs'\nexport default () => String(x)" })
  await f3.waitForSelector('.artifact-error')
  assert.match(await f3.textContent('.artifact-error'), /not available here/)
  await page.close(); await p2.close(); await p3.close()
})

test('the sandbox holds: no network, no parent, no storage, no Tauri, no popups', async () => {
  const { page, frame } = await open('escape', { type: 'react', content: F.escape })
  await frame.waitForFunction(() => (document.getElementById('log')?.textContent ?? '').split('\n').length >= 8, null, { timeout: 15_000 })
  const log = await frame.textContent('#log')
  console.log(log)
  assert.doesNotMatch(log, /OPEN/)
  await page.close()
})

test('webrtc is removed from html artifacts', async () => {
  const { page, frame } = await open('rtc', { type: 'html', content: '<html><head></head><body><p id="r"></p><script>document.getElementById("r").textContent = typeof RTCPeerConnection</script></body></html>' })
  await frame.waitForSelector('#r')
  assert.equal(await frame.textContent('#r'), 'undefined')
  await page.close()
})

test('network can be allowed per artifact', async () => {
  const { page, frame } = await open('net', { type: 'react', network: true, content: F.escape })
  await frame.waitForFunction(() => (document.getElementById('log')?.textContent ?? '').includes('popup'), null, { timeout: 20_000 })
  const log = await frame.textContent('#log')
  // The test machine may have no internet; what matters is that CSP no longer refuses.
  assert.match(log, /parent: blocked/)
  assert.match(log, /storage: blocked/)
  await page.close()
})

// ── the panels around the frame, with a stand-in for the Tauri side ─────────

/** A fake window.__TAURI__: artifact_* commands over window.__art, events via window.__emit. */
function tauriMock(artifactBase) {
  return `(() => {
    const listeners = {}
    window.__calls = []
    window.__emit = (name, payload) => (listeners[name] || []).forEach(f => f({ payload }))
    window.__TAURI__ = {
      core: {
        convertFileSrc: () => ${JSON.stringify(artifactBase + '/')},
        invoke: async (cmd, args = {}) => {
          window.__calls.push([cmd, args])
          const a = window.__art
          switch (cmd) {
            case 'artifact_info': return { windowId: a.windowId, title: a.title, artifactId: 'art-1', type: a.type, language: null,
              versions: a.versions.slice(), latest: a.versions[a.versions.length - 1], network: !!a.network, canSave: a.canSave !== false }
            case 'artifact_source': return 'source of v' + (args.version ?? 'latest')
            case 'artifact_download': return '/home/me/Downloads/calculator-v' + args.version + '.jsx'
            case 'artifact_network': a.network = args.allow; return args.allow
            case 'artifact_save': return 'Artifacts/calculator-v' + args.version + '.jsx'
            case 'artifact_fullscreen': return true
            case 'link_status': return 'online'
            case 'phone_notes': return []
            case 'orb_state': return {}
            default: return null
          }
        },
      },
      event: { listen: async (name, f) => { (listeners[name] ||= []).push(f); return () => {} } },
    }
  })()`
}

async function frameOf(page) {
  for (let i = 0; i < 50; i++) {
    const f = page.frames().find(fr => fr.url().startsWith(base))
    if (f) return f
    await page.waitForTimeout(100)
  }
  throw new Error('no artifact frame')
}

test('PC panel: v2 arrives, flip back to v1, code view, download, save, network', async () => {
  artifacts.set('w-calc', { type: 'react', versions: { 1: F.calculator } })
  const page = await browser.newPage({ viewport: { width: 760, height: 680 } })
  await page.addInitScript(tauriMock(base))
  await page.addInitScript(() => { window.__art = { windowId: 'w-calc', title: 'Calculator', type: 'react', versions: [1] } })
  await page.goto(`${hostBase}/ui/artifact/panel.html`)
  let frame = await frameOf(page)
  await frame.waitForSelector('#display')
  for (const k of ['9', '+', '3', '=']) await frame.click(`button[data-key="${k}"]`)
  assert.equal((await frame.textContent('#display')).trim(), '12')
  assert.equal(await page.isHidden('#versions'), true, 'no arrows with one version')

  // Dan revises it: v2 shows, with arrows.
  artifacts.get('w-calc').versions[2] = F.calculatorV2
  await page.evaluate(() => { window.__art.versions.push(2); window.__emit('content-updated') })
  await page.waitForFunction(() => document.getElementById('vlabel').textContent === 'v2 of 2')
  frame = await frameOf(page)
  await frame.waitForSelector('button.bg-violet-500')
  await page.screenshot({ path: '/tmp/artifact-panel-v2.png' })

  await page.click('#prev')
  assert.equal(await page.textContent('#vlabel'), 'v1 of 2')
  frame = await frameOf(page)
  await frame.waitForSelector('button.bg-sky-500')
  assert.equal(await page.isDisabled('#prev'), true)

  await page.click('#tab-code')
  frame = await frameOf(page)
  await frame.waitForSelector('.code')
  assert.match(await frame.textContent('.code'), /export default function Calculator/)
  assert.ok(!(await frame.textContent('.code')).includes('violet'), 'code of v1, not v2')
  await page.screenshot({ path: '/tmp/artifact-panel-code.png' })

  await page.click('#download')
  await page.waitForSelector('#toast:not([hidden])')
  assert.match(await page.textContent('#toast'), /calculator-v1\.jsx/)
  await page.click('#save')
  await page.click('#copy')
  await page.click('#network')
  await page.waitForFunction(() => document.getElementById('network').getAttribute('aria-pressed') === 'true')
  const calls = await page.evaluate(() => window.__calls.map(([c, a]) => [c, a.version ?? a.allow]))
  assert.deepEqual(calls.filter(([c]) => ['artifact_download', 'artifact_save', 'artifact_source', 'artifact_network'].includes(c)),
    [['artifact_download', 1], ['artifact_save', 1], ['artifact_source', 1], ['artifact_network', true]])
  await page.close()
})

test('phone: an artifact is a full-screen card with Preview/Code tabs and versions', async () => {
  artifacts.set('w-doc', { type: 'markdown', versions: { 1: F.documentMd, 2: F.documentMd.replace('Quarterly report', 'Quarterly report, revised') } })
  const page = await browser.newPage({ viewport: { width: 412, height: 860 }, hasTouch: true, isMobile: true })
  await page.addInitScript(tauriMock(base))
  await page.addInitScript(() => { window.__art = { windowId: 'w-doc', title: 'Report', type: 'markdown', versions: [1, 2], canSave: false } })
  page.on('pageerror', e => console.log('page error:', e.message))
  await page.goto(`${hostBase}/ui/phone.html`)
  await page.waitForTimeout(300)
  await page.evaluate(() => window.__emit('phone-note', { op: 'open', windowId: 'w-doc', title: 'Report', content: '', kind: 'artifact', style: {} }))
  await page.waitForSelector('.artifact-card .art-v')
  await page.waitForFunction(() => document.querySelector('.art-v').textContent === 'v2 of 2')
  let frame = await frameOf(page)
  await frame.waitForFunction(() => document.querySelector('.doc h1')?.textContent.includes('revised'))
  await page.screenshot({ path: '/tmp/artifact-phone.png' })
  await page.click('[data-act="prev"]')
  frame = await frameOf(page)
  await frame.waitForFunction(() => document.querySelector('.doc h1')?.textContent === 'Quarterly report')
  await page.click('.art-tabs [data-view="code"]')
  frame = await frameOf(page)
  await frame.waitForSelector('.code')
  await page.screenshot({ path: '/tmp/artifact-phone-code.png' })
  await page.click('[data-act="full"]')
  assert.equal(await page.isHidden('.sheet-head'), true)
  await page.close()
})
