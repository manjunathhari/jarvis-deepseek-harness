// End-to-end voice check: the real orb page (app/ui) in Chromium, with a fake microphone that
// plays a recorded request, talking through jarvis-gate to jarvis-voice. Only the brain is
// pretend: it answers after BRAIN_DELAY_MS, streaming word by word like Claude does.
//
//   GATE_URL=ws://127.0.0.1:8790/v1/voice JARVIS_TOKEN=... MIC_WAV=/tmp/req.wav \
//   SPEECH_END_S=3.1 node server/test/voice-orb.mjs     (or run server/test/run-voice-e2e.sh)
//
// Prints a timeline from the moment the user stops talking, and fails if Dan's first
// word (filler or answer) is later than the budget (VOICE_BUDGET_MS; CI uses 5 s). Fillers
// wait 1.5 s and never start once the reply's text has arrived (app/ui/filler.js).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? 'playwright')
const here = path.dirname(fileURLToPath(import.meta.url))
const UI = path.resolve(here, '../../app/ui')
const GATE_URL = process.env.GATE_URL ?? 'ws://127.0.0.1:8790/v1/voice'
const TOKEN = process.env.JARVIS_TOKEN
const MIC_WAV = process.env.MIC_WAV
const SPEECH_END_S = Number(process.env.SPEECH_END_S)   // when the request ends in the wav
const BRAIN_DELAY_MS = Number(process.env.BRAIN_DELAY_MS ?? 800)   // Claude's first words
const BUDGET_MS = Number(process.env.VOICE_BUDGET_MS ?? 2000)
const REPLY = 'Good afternoon, sir. It is twenty six degrees and sunny in Bangalore, with a light breeze from the east, so a fine day for a walk in Cubbon Park. Shall I put it on your calendar?'
assert(TOKEN && MIC_WAV && SPEECH_END_S, 'set JARVIS_TOKEN, MIC_WAV and SPEECH_END_S')

// Serve app/ui over http://127.0.0.1 (AudioWorklet needs a secure context).
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (req, res) => {
  try {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname).replace(/^\/+/, ''))
    if (!file.startsWith(UI)) throw new Error('outside')
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream' })
    res.end(await readFile(file))
  } catch { res.writeHead(404); res.end() }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${MIC_WAV}%noloop`, '--autoplay-policy=no-user-gesture-required'],
})
const page = await browser.newPage()
const log = []
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') log.push(`[page ${m.type()}] ${m.text()}`) })
page.on('pageerror', (e) => log.push(`[page error] ${e.message}`))

// ── the Rust side, pretend: voice commands go to the real gate ─────────────
let voice = null
const t0 = Date.now()
const events = []   // [ms since page start, what]
const mark = (what) => events.push([Date.now() - t0, what])
let requestId = null

await page.exposeFunction('__bridge', async (cmd, args) => {
  switch (cmd) {
    case 'voice_start':
      voice = new WebSocket(GATE_URL, { headers: { Authorization: `Bearer ${TOKEN}` } })
      await new Promise((resolve, reject) => { voice.once('open', resolve); voice.once('error', reject) })
      voice.on('message', (data, isBinary) => {
        if (!isBinary) {
          const f = JSON.parse(data.toString())
          if (f.type !== 'heard.partial') mark(`voice: ${f.type}${f.text ? ` "${f.text}"` : ''}${f.id ? ` ${f.id}` : ''}${f.makeMs != null ? ` made in ${f.makeMs} ms` : ''}`)
          page.evaluate(([id, s]) => window.__channels[id].onmessage(JSON.parse(s)), [args.onEvent, data.toString()]).catch(() => {})
        } else {
          page.evaluate(([id, b64]) => {
            const bin = atob(b64); const u = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
            window.__channels[id].onmessage(u.buffer)
          }, [args.onEvent, Buffer.from(data).toString('base64')]).catch(() => {})
        }
      })
      voice.on('close', () => page.evaluate((id) => window.__channels[id].onmessage({ type: 'closed' }), args.onEvent).catch(() => {}))
      return null
    case 'voice_audio':
      if (voice?.readyState === 1) voice.send(Buffer.from(args, 'base64'))
      return null
    case 'voice_control':
      if (args.frame.type === 'speak') mark(`orb: speak ${args.frame.id} "${args.frame.text}"`)
      if (args.frame.type === 'hush') mark('orb: hush')
      voice?.send(JSON.stringify({ v: 1, ...args.frame }))
      return null
    case 'voice_stop': voice?.close(); return null
    case 'say':
      requestId = `r-${Date.now()}`
      mark(`orb: say "${args.text}"`)
      fakeBrain(requestId)
      return requestId
    case 'link_status': return 'online'
    case 'orb_state': return { mode: 'normal', chat: { dock: 'right', sideSize: 380, bottomSize: 300, state: 'open' }, userName: 'Manj', closeAction: null, alwaysOnTop: true, windows: [] }
    default: return null
  }
})

function emit(name, payload) { return page.evaluate(([n, p]) => window.__emit(n, p), [name, payload]) }
async function fakeBrain(id) {
  await new Promise((r) => setTimeout(r, BRAIN_DELAY_MS))
  await emit('jarvis-frame', { v: 1, type: 'turn.start', requestId: id })
  mark('brain: first text')
  for (const word of REPLY.split(' ')) {
    await emit('jarvis-frame', { v: 1, type: 'text', requestId: id, delta: word + ' ' })
    await new Promise((r) => setTimeout(r, 25))
  }
  await emit('jarvis-frame', { v: 1, type: 'turn.end', requestId: id, status: 'completed', timings: { received: 0, firstText: 0, total: 0 } })
}

await page.addInitScript(() => {
  const listeners = {}
  window.__channels = {}
  let nextChannel = 1
  class Channel { constructor() { this.id = nextChannel++; window.__channels[this.id] = this; this.onmessage = () => {} } }
  window.__emit = (name, payload) => { for (const fn of listeners[name] ?? []) fn({ payload }) }
  window.__TAURI__ = {
    core: {
      Channel,
      invoke(cmd, args) {
        if (cmd === 'voice_audio') {
          let s = ''; for (const b of args) s += String.fromCharCode(b)
          return window.__bridge(cmd, btoa(s))
        }
        if (cmd === 'voice_start') return window.__bridge(cmd, { onEvent: args.onEvent.id })
        return window.__bridge(cmd, args ?? {})
      },
    },
    event: { listen(name, fn) { (listeners[name] ??= []).push(fn); return Promise.resolve(() => {}) } },
    window: { getCurrentWindow: () => ({ startDragging() {} }) },
  }
  // When the fake microphone starts playing its file.
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = async (c) => { const s = await gum(c); window.__micAt = performance.timeOrigin + performance.now(); return s }
  // Record when each piece of sound starts playing and how long it is.
  const start = AudioBufferSourceNode.prototype.start
  window.__played = []
  AudioBufferSourceNode.prototype.start = function (when = 0) {
    const ctx = this.context
    window.__played.push({ at: performance.timeOrigin + performance.now() + Math.max(0, when - ctx.currentTime) * 1000, dur: this.buffer.duration })
    return start.call(this, when)
  }
})

await page.goto(`${base}/orb.html`)
// Voice was on last time: the page turns it on by itself.
await page.evaluate(() => localStorage.setItem('jarvis.voice', 'on'))
await page.reload()
await page.waitForFunction(() => window.__played.length >= 3, null, { timeout: 30000 }).catch(() => {})
await new Promise((r) => setTimeout(r, 1500))
const played = await page.evaluate(() => window.__played)
const state = await page.evaluate(() => document.getElementById('app').className)

// The fake microphone plays its file from when getUserMedia answers; speech ends SPEECH_END_S in.
const micAt = await page.evaluate(() => window.__micAt)
const heardFinal = events.find(([, e]) => e.startsWith('voice: heard.final'))
const sayAt = events.find(([, e]) => e.startsWith('orb: say'))
assert(heardFinal, `nothing was heard:\n${events.map((e) => e.join(' ')).join('\n')}\n${log.join('\n')}`)
const firstSound = played.find((p) => p.at > t0 + sayAt[0])
const userStopped = micAt - t0 + SPEECH_END_S * 1000
console.log(`\nTimeline (ms after the user stopped talking, estimated):`)
for (const [at, e] of events) if (at >= userStopped - 4000) console.log(`  ${String(Math.round(at - userStopped)).padStart(6)}  ${e}`)
for (const p of played) console.log(`  ${String(Math.round(p.at - t0 - userStopped)).padStart(6)}  sound plays (${p.dur.toFixed(2)} s)`)
console.log(`\nOrb state at the end: ${state}`)
if (log.length) console.log(log.join('\n'))
const firstWord = firstSound ? firstSound.at - t0 - userStopped : Infinity
console.log(`George's first sound ${Math.round(firstWord)} ms after the user stopped (budget ${BUDGET_MS} ms)`)
assert(played.length >= 2, 'George should have played a filler or an answer, and more pieces')
assert(firstWord < BUDGET_MS, `first word over the ${BUDGET_MS} ms budget`)
voice?.close()
await browser.close()
server.close()
console.log('voice end-to-end: pass')
