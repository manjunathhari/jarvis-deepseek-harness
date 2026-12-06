// The voice layer (app/ui/voice.js) and the spoken morning review, in a real Chromium:
// a line of the review (a turn of origin "room") is read out, and once its sound has
// played the page tells the app (review_spoken), so the server reads the next line.
// The voice link is a stand-in that answers each "speak" with 0.2 s of silence.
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
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
  // A real local server (the mic's audio worklet is fetched outside page routing); localhost
  // is a secure context, so the page may open the (fake) microphone.
  server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    if (path === '/voice-test.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return }
    const file = join(ui, path)
    if (!file.startsWith(ui) || !existsSync(file)) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'text/plain' })
    res.end(readFileSync(file))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  origin = `http://localhost:${server.address().port}`
})
after(async () => { await browser?.close(); server?.close() })

const PAGE = `<!doctype html><html><body>
<div id="orb"></div><div id="heard"></div><button id="mic" class="mic"></button><form id="chat-box"><textarea id="chat-input"></textarea></form>
<script>
  // The orb, as voice.js sees it (orb.js): frames in, what was heard out.
  const listeners = new Set();
  window.__said = [];
  window.jarvisOrb = { setVoiceState() {}, say: (t) => window.__said.push(t), onFrame: (fn) => listeners.add(fn), stop() {}, mode: () => 'normal' };
  window.__frame = (f) => { for (const fn of listeners) fn(f); };
</script>
<script src="voice.js"></script></body></html>`

async function openVoice() {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => {
    localStorage.setItem('jarvis.voice', 'on')
    window.__calls = []
    let channel = null
    class Channel { constructor() { this.onmessage = null } }
    window.__TAURI__ = {
      core: {
        Channel,
        invoke: async (cmd, args) => {
          window.__calls.push({ cmd, args })
          if (cmd === 'link_status') return 'online'
          if (cmd === 'voice_start') { channel = args.onEvent; setTimeout(() => channel.onmessage({ type: 'ready', hearing: true }), 0); return null }
          if (cmd === 'voice_control' && args.frame.type === 'speak') {
            const id = args.frame.id
            setTimeout(() => {
              channel.onmessage({ type: 'audio.start', id, rate: 24000 })
              channel.onmessage(new Int16Array(4800).buffer)   // 0.2 s of silence
              channel.onmessage({ type: 'audio.end', id })
            }, 30)
          }
          return null
        },
      },
      event: { listen: async () => () => {} },
    }
    window.__heard = (text) => channel.onmessage({ type: 'heard.final', text })
  })
  await page.goto(`${origin}/voice-test.html`)
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'voice_start'), null, { timeout: 5000 }).catch((e) => { throw new Error(`no voice link: ${errors.join('; ')}`) })
  const spoken = () => page.evaluate(() => window.__calls.filter(c => c.cmd === 'review_spoken').map(c => c.args.requestId))
  const line = (requestId, text, origin = 'room') => page.evaluate(({ requestId, text, origin }) => {
    window.__frame({ v: 1, type: 'turn.start', requestId, ...(origin ? { origin } : {}) })
    window.__frame({ v: 1, type: 'text', requestId, delta: text })
    window.__frame({ v: 1, type: 'turn.end', requestId, status: 'completed', timings: { received: 0, firstText: 0, total: 0 } })
  }, { requestId, text, origin })
  return { page, errors, spoken, line }
}

test('a review line is reported once its sound has played, and only then', async () => {
  const { page, errors, spoken, line } = await openVoice()
  await line('room-1', 'Story A, from BBC. One of five outlets on it.')
  assert.deepEqual(await spoken(), [], 'not before the sound has played')
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'review_spoken'), null, { timeout: 5000 })
  assert.deepEqual(await spoken(), ['room-1'])
  const speaks = await page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && !c.args.frame.id.startsWith('filler')).length)
  assert.ok(speaks >= 1)
  // An ordinary reply is never reported.
  await line('r-7', 'Good morning, sir.', null)
  await page.waitForTimeout(800)
  assert.deepEqual(await spoken(), ['room-1'])
  // A line with nothing to say aloud is reported at once.
  await line('room-2', '✓')
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'review_spoken').length === 2, null, { timeout: 3000 })
  assert.deepEqual(errors, [])
  await page.close()
})

test('"stop" during the review goes to the server too, so the review stops', async () => {
  const { page, line } = await openVoice()
  await line('room-1', 'From around the world.')
  await page.evaluate(() => window.__heard('stop'))
  assert.deepEqual(await page.evaluate(() => window.__said), ['stop'])
  await page.close()
})

test('"stop" with no review running stays on the device, as before', async () => {
  const { page } = await openVoice()
  await page.evaluate(() => window.__heard('stop'))
  assert.deepEqual(await page.evaluate(() => window.__said), [])
  await page.close()
})
