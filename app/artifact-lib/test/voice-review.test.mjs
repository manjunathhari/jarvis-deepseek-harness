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
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ogg': 'audio/ogg' }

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

const PAGE = `<!doctype html><html><body data-sleep="on">
<div id="orb"></div><div id="heard"></div><button id="mic" class="mic"></button><form id="chat-box"><textarea id="chat-input"></textarea></form>
<select id="wait-sound"><option value="tone">t</option><option value="words">w</option><option value="off">o</option></select><select id="filler-after"></select><select id="wait-volume"></select>
<script>
  // The orb, as voice.js sees it (orb.js): frames in, what was heard out.
  const listeners = new Set();
  window.__said = [];
  window.jarvisOrb = { setVoiceState() {}, say: (t) => window.__said.push(t), onFrame: (fn) => listeners.add(fn), stop() {}, mode: () => 'normal' };
  window.__frame = (f) => { for (const fn of listeners) fn(f); };
</script>
<script src="filler.js"></script><script src="hold.js"></script><script src="wait-tone.js"></script><script src="sleep.js"></script><script src="voice.js"></script></body></html>`

// waitSound: what plays while Dan thinks ('words' for the filler tests, null for the default).
async function openVoice({ waitSound = 'words', gate = false, ear = false } = {}) {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(({ waitSound, gate, ear }) => {
    localStorage.setItem('jarvis.voice', 'on')
    // The phone app's wake phrase listener (DanWake.kt through DanAndroid): record each start/stop.
    if (ear) { window.__ear = []; window.DanAndroid = { wakeListen: (on) => { window.__ear.push(on); return true }, wakeStats: () => '{}' } }
    window.__danLinesAfterMs = 300   // Dan's sleep lines: made once the voice is idle (20 s in the app)
    if (waitSound) localStorage.setItem('dan.waitSound', waitSound)
    window.__calls = []
    let channel = null
    class Channel { constructor() { this.onmessage = null } }
    window.__TAURI__ = {
      core: {
        Channel,
        invoke: async (cmd, args) => {
          window.__calls.push({ cmd, args })
          if (cmd === 'link_status') return 'online'
          if (cmd === 'voice_start') { channel = args.onEvent; setTimeout(() => channel.onmessage({ type: 'ready', hearing: true, ...(gate ? { gate: true } : {}) }), 0); return null }
          if (cmd === 'voice_control' && args.frame.type === 'speak') {
            const id = args.frame.id
            window.__spoke = (window.__spoke || []).concat(id)
            setTimeout(() => {
              channel.onmessage({ type: 'audio.start', id, rate: 24000 })
              channel.onmessage(new Int16Array(id.startsWith('filler') ? 36000 : 4800).buffer)   // filler 1.5 s, else 0.2 s of silence
              channel.onmessage({ type: 'audio.end', id })
            }, 30)
          }
          return null
        },
      },
      event: { listen: async () => () => {} },
    }
    window.__heard = (text, ms) => channel.onmessage({ type: 'heard.final', text, ...(ms ? { ms } : {}) })
    window.__server = (f) => channel.onmessage(f)
    // The waiting tone: count starts and record how each one was stopped.
    window.__tones = []
    const wrapTone = () => {
      const T = window.DanTone
      if (!T || T.__wrapped) return
      const start = T.start
      T.start = (ctx, dest, vol, onGiveUp) => {
        const rec = { at: performance.now(), stoppedWith: null, vol }
        window.__tones.push(rec)
        const h = start(ctx, dest, vol, onGiveUp)
        return { stop: (ms) => { if (rec.stoppedWith === null) rec.stoppedWith = ms ?? 'default'; h.stop(ms) }, get stopped() { return h.stopped } }
      }
      T.__wrapped = true
    }
    document.addEventListener('DOMContentLoaded', wrapTone)
    // Which fillers started: voice.js plays them through their own gain node.
    window.__fillersPlayed = 0
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...a) { if (this.danTone) { window.__toneSrc = this; return start.apply(this, a) } if (this.filler) { window.__fillersPlayed++; (window.__fillerOrder ||= []).push(this.which) } window.__last = this; return start.apply(this, a) }
  }, { waitSound, gate, ear })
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
  const speaks = await page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && !/^(filler|line|hold)-/.test(c.args.frame.id)).length)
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

// ── keeping Dan running with the screen off (the phone's DanService talks to voice.js) ──

test('a call pauses the review line; it is reported only after the call ends', async () => {
  const { page, errors, spoken, line } = await openVoice()
  await line('room-1', 'Story A, from BBC. One of five outlets on it.')
  // The phone loses audio focus to a call as soon as the sound is scheduled.
  await page.waitForFunction(() => window.jarvisVoice.speaking(), null, { timeout: 3000 })
  await page.evaluate(() => window.jarvisVoice.native('pause'))
  await page.waitForTimeout(1500)
  assert.deepEqual(await spoken(), [], 'not reported while paused for the call')
  await page.evaluate(() => window.jarvisVoice.native('resume'))
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'review_spoken'), null, { timeout: 5000 })
  assert.deepEqual(await spoken(), ['room-1'])
  assert.deepEqual(errors, [])
  await page.close()
})

test('Stop speaking from the notification ends this reply\'s voice; the rest is not spoken', async () => {
  const { page, errors } = await openVoice()
  await page.evaluate(() => {
    window.__frame({ v: 1, type: 'turn.start', requestId: 'r-1' })
    window.__frame({ v: 1, type: 'text', requestId: 'r-1', delta: 'The first sentence is here. ' })
  })
  await page.waitForFunction(() => window.jarvisVoice.speaking(), null, { timeout: 3000 })
  const before = await page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && !/^(filler|line|hold)-/.test(c.args.frame.id)).length)
  await page.evaluate(() => window.jarvisVoice.stopTurn())
  assert.equal(await page.evaluate(() => window.jarvisVoice.speaking()), false)
  await page.evaluate(() => {
    window.__frame({ v: 1, type: 'text', requestId: 'r-1', delta: 'A second sentence that must stay silent. ' })
    window.__frame({ v: 1, type: 'turn.end', requestId: 'r-1', status: 'completed' })
  })
  await page.waitForTimeout(300)
  const after = await page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && !/^(filler|line|hold)-/.test(c.args.frame.id)).length)
  assert.equal(after, before, 'nothing more sent to be spoken')
  assert.ok(await page.evaluate(() => window.__calls.some(c => c.cmd === 'voice_control' && c.args.frame.type === 'hush')))
  assert.deepEqual(await page.evaluate(() => window.__said), [], 'an ordinary reply asks nothing of the brain')
  assert.deepEqual(errors, [])
  await page.close()
})

test('Stop speaking during the morning review asks the brain to stop the review', async () => {
  const { page, line } = await openVoice()
  await line('room-1', 'From around the world.')
  await page.evaluate(() => window.jarvisVoice.stopTurn())
  assert.deepEqual(await page.evaluate(() => window.__said), ['Stop the morning review.'])
  await page.close()
})

test('resting closes the microphone and waking opens it again', async () => {
  const { page, errors } = await openVoice()
  const listens = () => page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen').map(c => c.args.frame.on))
  const start = (await listens()).length
  await page.evaluate(() => window.jarvisVoice.rest(true))
  assert.deepEqual((await listens()).slice(start), [false])
  await page.evaluate(() => window.jarvisVoice.rest(false))
  assert.deepEqual((await listens()).slice(start), [false, true])
  assert.equal(await page.evaluate(() => window.jarvisVoice.enabled()), true, 'voice stays on')
  assert.deepEqual(errors, [])
  await page.close()
})

// ── fillers (app/ui/filler.js rules, played by voice.js) ──────────────────────

async function ask(page, text) { await page.evaluate((t) => window.__heard(t), text) }
const reply = (page, requestId, text) => page.evaluate(({ requestId, text }) => {
  window.__frame({ v: 1, type: 'turn.start', requestId })
  window.__frame({ v: 1, type: 'text', requestId, delta: text })
  window.__frame({ v: 1, type: 'turn.end', requestId, status: 'completed' })
}, { requestId, text })
const fillersReady = (page) => page.waitForFunction(() => (window.__spoke || []).filter(id => id.startsWith('filler')).length === 3, null, { timeout: 3000 })

test('a quick reply ("Yes, sir?") plays with no filler', async () => {
  const { page, errors } = await openVoice()
  await fillersReady(page)
  await ask(page, 'Dan')
  await page.waitForTimeout(300)   // Dan answers within the threshold
  await reply(page, 'r-1', 'Yes, sir?')
  await page.waitForTimeout(1500)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

test('a slow reply gets exactly one filler, cut off when the answer is ready', async () => {
  const { page, errors } = await openVoice()
  await fillersReady(page)
  await ask(page, 'what is the news')
  await page.waitForFunction(() => window.__fillersPlayed === 1, null, { timeout: 2000 })
  const filler = await page.evaluateHandle(() => window.__last)
  await page.waitForTimeout(200)   // the filler (1.5 s) has just started
  await reply(page, 'r-1', 'Here is the news.')
  // The answer starts within the fade, not after the filler's 1.5 s.
  await page.waitForFunction(() => window.__last && !window.__last.filler, null, { timeout: 2000 })
  const gap = await page.evaluate((f) => f.endAt - f.context.currentTime, filler)
  assert.ok(gap <= 0.1, `filler ends within 100 ms (${gap})`)
  await page.waitForTimeout(2500)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 1, 'never two')
  assert.deepEqual(errors, [])
  await page.close()
})

test('no filler once the first words have arrived, even if their sound is late', async () => {
  const { page } = await openVoice()
  await fillersReady(page)
  await ask(page, 'tell me')
  await page.evaluate(() => {
    window.__frame({ v: 1, type: 'turn.start', requestId: 'r-1' })
    window.__frame({ v: 1, type: 'text', requestId: 'r-1', delta: 'Well' })   // no full piece yet
  })
  await page.waitForTimeout(1500)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0)
  await page.close()
})

test('fillers never repeat twice in a row, and Off means none', async () => {
  const { page } = await openVoice()
  await fillersReady(page)
  for (let i = 0; i < 10; i++) {
    await ask(page, `question ${i}`)
    await page.waitForFunction((n) => window.__fillersPlayed === n, i + 1, { timeout: 2000 })
    await reply(page, `r-${i}`, 'Done.')
    await page.waitForTimeout(150)
  }
  const order = await page.evaluate(() => window.__fillerOrder)
  assert.equal(order.length, 10)
  for (let i = 1; i < order.length; i++) assert.notEqual(order[i], order[i - 1])
  await page.evaluate(() => localStorage.setItem('dan.waitSound', 'off'))
  await ask(page, 'one more')
  await page.waitForTimeout(1500)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 10)
  await page.close()
})

// ── the waiting tone (Settings > While Dan thinks: A low tone, the default) ───────

test('the tone is the default: it starts on a slow reply and fades out as Dan speaks', async () => {
  const { page, errors } = await openVoice({ waitSound: null })
  await ask(page, 'what is the news')
  await page.waitForFunction(() => window.__tones.length === 1, null, { timeout: 2500 })
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0, 'no filler line with the tone')
  await page.waitForTimeout(300)
  await reply(page, 'r-1', 'Here is the news.')
  await page.waitForFunction(() => window.__last && !window.__last.filler, null, { timeout: 2000 })
  assert.equal(await page.evaluate(() => window.__tones[0].stoppedWith), 'default', 'the slow fade (600 ms)')
  // Dan's words start at once, under the fade.
  const lead = await page.evaluate(() => window.__last.endAt - window.__last.buffer.duration - window.__last.context.currentTime)
  assert.ok(lead < 0.1, `answer starts within 100 ms (${lead})`)
  await page.waitForTimeout(1500)
  assert.equal(await page.evaluate(() => window.__tones.length), 1, 'never two')
  assert.deepEqual(errors, [])
  await page.close()
})

test('the tone is Manj\'s sound file, looping after its swell, at the volume chosen in Settings', async () => {
  const { page, errors } = await openVoice({ waitSound: null })
  await page.evaluate(() => localStorage.setItem('dan.waitVolume', '30'))
  await ask(page, 'what is the news')
  await page.waitForFunction(() => window.__tones.length === 1, null, { timeout: 2500 })
  assert.equal(await page.evaluate(() => window.__tones[0].vol), 30)
  const src = await page.evaluate(() => window.__toneSrc && { loop: window.__toneSrc.loop, from: window.__toneSrc.loopStart, to: window.__toneSrc.loopEnd, dur: window.__toneSrc.buffer.duration })
  assert.ok(src, 'the file played (not the made-up chord)')
  assert.equal(src.loop, true)
  assert.equal(src.from, 6)
  assert.ok(Math.abs(src.to - src.dur) < 1e-6 && src.dur > 29 && src.dur < 31, JSON.stringify(src))
  await reply(page, 'r-1', 'Here is the news.')
  await page.waitForFunction(() => window.__tones[0].stoppedWith !== null, null, { timeout: 2000 })
  assert.deepEqual(errors, [])
  await page.close()
})

test('the volume choice is kept on the device and plays the tone briefly to judge it', async () => {
  const { page, errors } = await openVoice({ waitSound: null })
  assert.equal(await page.inputValue('#wait-volume'), '60', 'the default')
  await page.selectOption('#wait-volume', '80')
  assert.equal(await page.evaluate(() => localStorage.getItem('dan.waitVolume')), '80')
  await page.waitForFunction(() => window.__tones.length === 1 && window.__tones[0].vol === 80, null, { timeout: 3000 })
  await page.waitForFunction(() => window.__tones[0].stoppedWith !== null, null, { timeout: 5000 })
  await page.selectOption('#wait-sound', 'words')
  assert.equal(await page.isDisabled('#wait-volume'), true, 'only for the tone')
  assert.deepEqual(errors, [])
  await page.close()
})

test('the tone waits for the server\'s own quiet: a long hold counts toward the wait', async () => {
  const { page } = await openVoice({ waitSound: null })
  const t0 = await page.evaluate(() => performance.now())
  await page.evaluate(() => window.__heard('then book a table', { quiet: 1400, speech: 3000, flush: 40 }))
  await page.waitForFunction(() => window.__tones.length >= 1, null, { timeout: 2500 })
  const after = await page.evaluate((t0) => window.__tones.at(-1).at - t0, t0)
  assert.ok(after < 500, `1.5 s minus the 1.4 s already waited (${after} ms)`)
  await page.close()
})

test('no tone for a quick reply; a reply with nothing to say, or "stop", ends it', async () => {
  const { page, errors } = await openVoice({ waitSound: null })
  await ask(page, 'Dan')
  await page.waitForTimeout(300)
  await reply(page, 'r-1', 'Yes, sir?')
  await page.waitForTimeout(1800)
  assert.equal(await page.evaluate(() => window.__tones.length), 0)
  await ask(page, 'close the windows')
  await page.waitForFunction(() => window.__tones.length === 1, null, { timeout: 2500 })
  await page.evaluate(() => {
    window.__frame({ v: 1, type: 'turn.start', requestId: 'r-2' })
    window.__frame({ v: 1, type: 'turn.end', requestId: 'r-2', status: 'completed' })
  })
  assert.notEqual(await page.evaluate(() => window.__tones[0].stoppedWith), null)
  await ask(page, 'what about the weather')
  await page.waitForFunction(() => window.__tones.length === 2, null, { timeout: 2500 })
  await page.evaluate(() => window.__server({ type: 'speech.start' }))   // the user talks again
  assert.equal(await page.evaluate(() => window.__tones[1].stoppedWith), 300)
  assert.deepEqual(errors, [])
  await page.close()
})

test('Nothing means no tone and no filler line', async () => {
  const { page } = await openVoice({ waitSound: 'off' })
  await ask(page, 'what is the news')
  await page.waitForTimeout(2200)
  assert.equal(await page.evaluate(() => window.__tones.length + window.__fillersPlayed), 0)
  await page.close()
})

// ── push-to-talk opens the server's loudness gate (only when the server says it may) ──

const listens = (page) => page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen').map(c => c.args.frame))

// (The heard line above the button grows while held, so the button moves: let go on it.)
const letGo = (page) => page.locator('#mic').dispatchEvent('pointerup')
async function hold(page, ms) {
  const box = await page.locator('#mic').boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(ms)
}

test('holding the mic opens the gate, letting go closes it again', async () => {
  const { page, errors } = await openVoice({ gate: true })
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen'), null, { timeout: 3000 })
  await hold(page, 500)
  assert.deepEqual((await listens(page)).at(-1), { type: 'listen', on: true, open: true })
  await letGo(page)
  await page.evaluate(() => window.__heard('set a timer for ten minutes'))
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen').length >= 3, null, { timeout: 3000 })
  assert.deepEqual((await listens(page)).at(-1), { type: 'listen', on: true, open: false })
  assert.deepEqual(errors, [])
  await page.close()
})

test('an older server (no gate in ready) is never sent the open flag', async () => {
  const { page } = await openVoice({ gate: false })
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen'), null, { timeout: 3000 })
  await hold(page, 500)
  await letGo(page)
  assert.ok((await listens(page)).every(f => !('open' in f)))
  await page.close()
})

// ── sleep and wake (app/ui/sleep.js words, held by voice.js; docs/voice-sleep.md) ──────────

const audioSent = (page) => page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_audio').length)
const states = (page) => page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_state').map(c => c.args))
const listenFrames = (page) => page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen').map(c => c.args.frame.on))
const lineSpeaks = (page) => page.evaluate(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && c.args.frame.id.startsWith('line-')).map(c => c.args.frame.id))

test('"go to sleep": no sound is sent, the server stops listening, health is told; the mic button wakes him', async () => {
  const { page, errors } = await openVoice()
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_audio').length > 5, null, { timeout: 5000 })
  // The two lines are made once, while the link is up, so waking needs no network.
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && /^line-(sleep|wake)$/.test(c.args.frame.id)).length === 2, null, { timeout: 3000 })
  const t0 = Date.now()
  await page.evaluate(() => window.__heard('Go to sleep, Dan.'))
  assert.ok(await page.evaluate(() => window.jarvisVoice.asleep() !== null), 'asleep at once')
  assert.ok(Date.now() - t0 < 1000)
  assert.equal((await listenFrames(page)).at(-1), false, 'the server is told to stop listening')
  const st = (await states(page)).at(-1)
  assert.equal(st.asleep, true); assert.equal(st.voice, 'on'); assert.equal(st.by, 'phrase'); assert.equal(st.until, null)
  assert.deepEqual(await page.evaluate(() => window.__said), [], 'the brain is not asked')
  assert.ok(await page.evaluate(() => document.querySelector('#mic').classList.contains('asleep')), 'the mic shows he is asleep')
  assert.match(await page.evaluate(() => document.querySelector('#heard').textContent), /^Asleep since \d\d:\d\d\. Tap the mic/)
  // Nothing at all leaves the device while asleep.
  await page.waitForTimeout(200)
  const sent = await audioSent(page)
  await page.waitForTimeout(1200)
  assert.equal(await audioSent(page), sent, 'no audio frames while asleep')
  // A stray heard.final (a turn already open as he fell asleep) is dropped, not sent to Dan.
  await page.evaluate(() => window.__heard('what is the weather'))
  assert.deepEqual(await page.evaluate(() => window.__said), [])
  // The mic button wakes him within a second, and the next sentence is heard normally.
  const t1 = Date.now()
  await page.click('#mic')
  await page.waitForFunction(() => window.jarvisVoice.asleep() === null, null, { timeout: 1000 })
  // The mic is open and the server listening again, all within a second of the tap.
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'listen').at(-1)?.args.frame.on === true, null, { timeout: 1000 })
  assert.ok(Date.now() - t1 < 1000)
  assert.equal(await page.evaluate(() => window.jarvisVoice.enabled()), true, 'a tap while asleep wakes him; it does not switch voice off')
  const woke = (await states(page)).at(-1)
  assert.equal(woke.asleep, false); assert.equal(woke.by, 'button')
  await page.waitForFunction((n) => window.__calls.filter(c => c.cmd === 'voice_audio').length > n + 3, sent, { timeout: 3000 })
  await page.evaluate(() => window.__heard('what is the weather'))
  assert.deepEqual(await page.evaluate(() => window.__said), ['what is the weather'])
  assert.deepEqual(await lineSpeaks(page), ['line-sleep', 'line-wake'], 'both lines came from the kept copies')
  assert.deepEqual(errors, [])
  await page.close()
})

test('"wake up Dan": the phone listens for it only while asleep, after the mic has closed, and wakes him', async () => {
  const { page, errors } = await openVoice({ ear: true })
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_audio').length > 3, null, { timeout: 5000 })
  assert.deepEqual(await page.evaluate(() => window.__ear), [], 'not listening for the phrase while awake')
  await page.evaluate(() => window.__heard('go to sleep'))
  assert.deepEqual(await page.evaluate(() => window.__ear), [], 'not before the page has let go of the microphone')
  await page.waitForFunction(() => window.__ear.length === 1, null, { timeout: 1500 })
  assert.deepEqual(await page.evaluate(() => window.__ear), [true])
  assert.match(await page.evaluate(() => document.querySelector('#heard').textContent), /Say "wake up Dan" or tap the mic/)
  // The phone heard the phrase (awake.js passes DanService's "wake-phrase" on as this).
  const sent = await audioSent(page)
  await page.evaluate(() => window.jarvisVoice.wake('wake-phrase'))
  await page.waitForFunction(() => window.jarvisVoice.asleep() === null, null, { timeout: 1000 })
  assert.deepEqual(await page.evaluate(() => window.__ear), [true, false], 'the listener stops before the page opens its own microphone')
  assert.equal((await states(page)).at(-1).by, 'wake-phrase')
  await page.waitForFunction((n) => window.__calls.filter(c => c.cmd === 'voice_audio').length > n + 2, sent, { timeout: 3000 })
  // Settings off: the next sleep does not start it, and the asleep line says tap only.
  await page.evaluate(() => localStorage.setItem('dan.wakePhrase', 'off'))
  await page.evaluate(() => window.__heard('mute'))
  await page.waitForTimeout(600)
  assert.deepEqual(await page.evaluate(() => window.__ear), [true, false])
  assert.match(await page.evaluate(() => document.querySelector('#heard').textContent), /Tap the mic to wake me/)
  // Back on while asleep: it starts now; voice switched off stops it.
  await page.evaluate(() => { localStorage.removeItem('dan.wakePhrase'); window.jarvisVoice.phraseSettingChanged() })
  assert.deepEqual(await page.evaluate(() => window.__ear), [true, false, true])
  await page.evaluate(() => window.jarvisVoice.setEnabled(false))
  assert.deepEqual(await page.evaluate(() => window.__ear), [true, false, true, false])
  assert.deepEqual(errors, [])
  await page.close()
})

test('resting stops the wake phrase listener, and waking from rest while still asleep starts it again', async () => {
  const { page, errors } = await openVoice({ ear: true })
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_audio').length > 3, null, { timeout: 5000 })
  await page.evaluate(() => window.__heard('stop listening'))
  await page.waitForFunction(() => window.__ear.length === 1, null, { timeout: 1500 })
  await page.evaluate(() => window.jarvisVoice.rest(true))
  assert.deepEqual(await page.evaluate(() => window.__ear), [true, false])
  const sent = await audioSent(page)
  await page.evaluate(() => window.jarvisVoice.rest(false))
  assert.deepEqual(await page.evaluate(() => window.__ear), [true, false, true])
  await page.waitForTimeout(500)
  assert.equal(await audioSent(page), sent, 'still asleep: the page keeps its microphone closed')
  assert.ok(await page.evaluate(() => window.jarvisVoice.asleep() !== null))
  assert.deepEqual(errors, [])
  await page.close()
})

test('the mic button wakes him with the link down (no network), from the kept line', async () => {
  const { page, errors } = await openVoice()
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && /^line-/.test(c.args.frame.id)).length === 2, null, { timeout: 3000 })
  await page.waitForTimeout(200)
  await page.evaluate(() => window.__heard('mute'))
  assert.ok(await page.evaluate(() => window.jarvisVoice.asleep() !== null))
  // The network goes: the voice link closes, and any call to the server would fail.
  await page.evaluate(() => {
    window.__server({ type: 'closed' })
    const inv = window.__TAURI__.core.invoke
    window.__TAURI__.core.invoke = async (cmd, args) => { if (cmd === 'voice_start') throw new Error('offline'); return inv(cmd, args) }
  })
  const plays = await page.evaluate(() => (window.__plays = 0, window.__lastStart = AudioBufferSourceNode.prototype.start, AudioBufferSourceNode.prototype.start = function (...a) { window.__plays++; return window.__lastStart.apply(this, a) }, 0))
  const t = Date.now()
  await page.click('#mic')
  await page.waitForFunction(() => window.jarvisVoice.asleep() === null, null, { timeout: 1000 })
  assert.ok(Date.now() - t < 1000)
  assert.ok(await page.evaluate(() => window.__plays) > plays, 'Dan says his wake line from the copy on the device')
  assert.equal(await page.evaluate(() => document.querySelector('#mic').classList.contains('asleep')), false)
  assert.deepEqual(errors, [])
  await page.close()
})

test('"sleep for ten minutes" ends by itself, with no turn in between', async () => {
  const { page, errors } = await openVoice()
  await page.evaluate(() => window.__heard('sleep for ten minutes'))
  const st = (await states(page)).at(-1)
  assert.equal(st.asleep, true)
  assert.equal(st.until - st.since, 10 * 60_000)
  assert.match(await page.evaluate(() => document.querySelector('#heard').textContent), /until \d\d:\d\d/)
  // Ten minutes on (the timer may have slept with the screen: coming back checks it too).
  await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 10 * 60_000 + 1000; document.dispatchEvent(new Event('visibilitychange')) })
  await page.waitForFunction(() => window.jarvisVoice.asleep() === null, null, { timeout: 1000 })
  assert.equal((await states(page)).at(-1).by, 'timer')
  assert.deepEqual(await page.evaluate(() => window.__said), [])
  assert.deepEqual(errors, [])
  await page.close()
})

test('Dan\'s voice_listen: sleep and wake answered with the same id, and no line of the device\'s own', async () => {
  const { page, errors } = await openVoice()
  await page.waitForFunction(() => window.__calls.filter(c => c.cmd === 'voice_control' && c.args.frame.type === 'speak' && /^line-/.test(c.args.frame.id)).length === 2, null, { timeout: 3000 })
  await page.evaluate(() => window.__frame({ v: 1, type: 'voice.listen', requestId: 'vl-1', action: 'sleep', minutes: 5 }))
  let st = (await states(page)).at(-1)
  assert.equal(st.requestId, 'vl-1'); assert.equal(st.asleep, true); assert.equal(st.by, 'dan'); assert.equal(st.until - st.since, 5 * 60_000)
  await page.evaluate(() => window.__frame({ v: 1, type: 'voice.listen', requestId: 'vl-2', action: 'wake' }))
  st = (await states(page)).at(-1)
  assert.equal(st.requestId, 'vl-2'); assert.equal(st.asleep, false)
  assert.equal(await page.evaluate(() => window.jarvisVoice.asleep()), null)
  assert.equal(await page.evaluate(() => window.jarvisVoice.speaking()), false, 'Dan\'s own reply is the line: the device adds none')
  // Minutes out of range are ignored: a plain sleep.
  await page.evaluate(() => window.__frame({ v: 1, type: 'voice.listen', requestId: 'vl-3', action: 'sleep', minutes: 100000 }))
  assert.equal((await states(page)).at(-1).until, null)
  assert.deepEqual(errors, [])
  await page.close()
})

test('a sentence that only mentions sleep goes to Dan as usual; a restart comes back awake', async () => {
  const { page, errors } = await openVoice()
  await page.evaluate(() => window.__heard("I couldn't sleep last night"))
  assert.deepEqual(await page.evaluate(() => window.__said), ["I couldn't sleep last night"])
  assert.equal(await page.evaluate(() => window.jarvisVoice.asleep()), null)
  await page.evaluate(() => window.__heard('sleep'))
  assert.ok(await page.evaluate(() => window.jarvisVoice.asleep() !== null))
  await page.reload()
  await page.waitForFunction(() => window.__calls.some(c => c.cmd === 'voice_start'), null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.jarvisVoice.asleep()), null, 'never saved: a new run is awake')
  assert.equal((await listenFrames(page)).at(-1), true)
  assert.deepEqual(errors, [])
  await page.close()
})

test('switching voice off while asleep ends the sleep; resting never reopens the mic of a sleeping Dan', async () => {
  const { page, errors } = await openVoice()
  await page.evaluate(() => window.__heard('stop listening'))
  await page.evaluate(() => window.jarvisVoice.rest(true))
  await page.evaluate(() => window.jarvisVoice.rest(false))
  assert.equal((await listenFrames(page)).at(-1), false, 'still not listening after the screen came back')
  assert.ok(await page.evaluate(() => window.jarvisVoice.asleep() !== null))
  await page.evaluate(() => window.jarvisVoice.setEnabled(false))
  assert.equal(await page.evaluate(() => window.jarvisVoice.asleep()), null)
  const st = (await states(page)).at(-1)
  assert.equal(st.voice, 'off'); assert.equal(st.asleep, false)
  assert.deepEqual(errors, [])
  await page.close()
})

// ── holding line (app/ui/hold.js rules, played by voice.js; docs/hold-line.md) ──────────
// The tone and fillers are off here, so every "filler" source that starts is a holding line.
const holdsReady = (page) => page.waitForFunction(() => (window.__spoke || []).filter(id => /^hold-\d+$/.test(id)).length === 3, null, { timeout: 3000 })
const holdFrame = (page, requestId, n) => page.evaluate(({ requestId, n }) => window.__frame({ v: 1, type: 'hold', requestId, n }), { requestId, n })

test('a hold frame plays one short line on a spoken request that waits in silence', async () => {
  const { page, errors } = await openVoice({ waitSound: 'off' })
  await holdsReady(page)
  await ask(page, 'save a note on the PC')
  await page.evaluate(() => window.__frame({ v: 1, type: 'turn.start', requestId: 'r-h' }))
  await holdFrame(page, 'r-h', 1)
  await page.waitForFunction(() => window.__fillersPlayed === 1, null, { timeout: 2000 })
  await holdFrame(page, 'r-other', 2)   // another request's line: ignored
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 1)
  await page.waitForTimeout(300)
  await holdFrame(page, 'r-h', 2)
  await page.waitForFunction(() => window.__fillersPlayed === 2, null, { timeout: 2000 })
  const order = await page.evaluate(() => window.__fillerOrder)
  assert.equal(order.length, 2)
  // His answer: no line after it.
  await page.evaluate(() => window.__frame({ v: 1, type: 'text', requestId: 'r-h', delta: 'Saved, sir. ' }))
  await holdFrame(page, 'r-h', 3)
  await page.waitForTimeout(400)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 2, 'none once his words have arrived')
  assert.deepEqual(errors, [])
  await page.close()
})

test('with the tone on, the tone comes first: a due line waits until the tone gives up', async () => {
  const { page, errors } = await openVoice({ waitSound: 'tone' })
  await page.evaluate(() => { window.__danToneMaxS = 2.5 })   // 45 s in the app
  await holdsReady(page)
  await ask(page, 'check my list quietly')
  await page.evaluate(() => window.__frame({ v: 1, type: 'turn.start', requestId: 'r-q' }))
  await page.waitForFunction(() => window.__tones.length === 1, null, { timeout: 4000 })
  await holdFrame(page, 'r-q', 1)
  await page.waitForTimeout(400)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0, 'no line over the tone')
  assert.equal(await page.evaluate(() => window.__tones[0].stoppedWith), null, 'the tone keeps playing')
  // The tone gives up on the long wait: the line that waited is said then.
  await page.waitForFunction(() => window.__fillersPlayed === 1, null, { timeout: 4000 })
  await page.waitForTimeout(400)   // the line has finished
  await holdFrame(page, 'r-q', 2)
  await page.waitForFunction(() => window.__fillersPlayed === 2, null, { timeout: 2000 })
  assert.equal(await page.evaluate(() => window.__tones.length), 1, 'the tone does not start again')
  assert.deepEqual(errors, [])
  await page.close()
})

test('no holding line while the user talks, for a typed request, or when switched off', async () => {
  const { page, errors } = await openVoice({ waitSound: 'off' })
  await holdsReady(page)
  // Typed: nothing was heard, so no one waits at the speaker.
  await page.evaluate(() => window.__frame({ v: 1, type: 'turn.start', requestId: 'r-t' }))
  await holdFrame(page, 'r-t', 1)
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0, 'typed request')
  await page.evaluate(() => window.__frame({ v: 1, type: 'turn.end', requestId: 'r-t', status: 'completed' }))
  // Spoken, but the user has started talking again.
  await ask(page, 'find my notes')
  await page.evaluate(() => window.__frame({ v: 1, type: 'turn.start', requestId: 'r-s' }))
  await page.evaluate(() => window.__server({ type: 'speech.start' }))
  await holdFrame(page, 'r-s', 1)
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0, 'the user is talking')
  // Switched off in Settings.
  await page.evaluate(() => { window.__server({ type: 'heard.none' }); localStorage.setItem('dan.holdLines', 'off') })
  await page.waitForTimeout(1600)
  await holdFrame(page, 'r-s', 2)
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => window.__fillersPlayed), 0, 'switched off')
  await page.evaluate(() => localStorage.setItem('dan.holdLines', 'on'))
  await holdFrame(page, 'r-s', 3)
  await page.waitForFunction(() => window.__fillersPlayed === 1, null, { timeout: 2000 })
  assert.deepEqual(errors, [])
  await page.close()
})
