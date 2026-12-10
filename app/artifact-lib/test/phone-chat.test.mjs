// The phone page keeps its chat when the app is closed (app/ui/phone.js + chat-store.js), in a
// real Chromium with a pretend app underneath: messages come back after a reload (the same
// storage the Android webview keeps), the server's copy merges without duplicates, the
// offline note shows, Alfred's questions come back, and "Clear chat on this phone" works.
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

/** The phone page over a pretend app; the link is up or down as localStorage 'test.link' says. */
async function openPhone(context) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => {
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
  })
  await page.goto(`${origin}/phone.html`)
  await page.waitForFunction(() => window.DanChat && document.getElementById('log'))
  return { page, errors }
}

const texts = (page) => page.$$eval('#log li .bubble', els => els.map(e => e.textContent))

test('five messages come back after the app is closed, in order, at the bottom; the server copy adds nothing twice', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 700 } })
  const { page, errors } = await openPhone(context)
  const ids = []
  for (let i = 1; i <= 5; i++) {
    const before = await page.evaluate(() => window.__calls.filter(c => c.cmd === 'say').length)
    await page.fill('#chat-input', `message ${i}`)
    await page.press('#chat-input', 'Enter')
    await page.waitForFunction((b) => window.__calls.filter(c => c.cmd === 'say').length > b && document.querySelector('#log li.jarvis.pending'), before)
    const id = await page.evaluate(() => window.__lastSay)
    ids.push(id)
    await page.evaluate((id) => {
      window.__frame({ type: 'turn.start', requestId: id })
      window.__frame({ type: 'text', requestId: id, delta: 'Very good, sir. ' })
      window.__frame({ type: 'text', requestId: id, delta: `Reply ${id.split('-').at(-1)}.` })
      window.__frame({ type: 'turn.end', requestId: id, status: 'completed', timings: { received: 0, firstText: 0, total: 0 } })
    }, id)
  }
  assert.equal((await texts(page)).length, 10)
  await page.waitForTimeout(500) // the save after the last change
  await page.close()

  // Reopened: shown at once from the phone's own copy, before the server answers.
  const again = await openPhone(context)
  const shown = await texts(again.page)
  assert.deepEqual(shown.filter((_, i) => i % 2 === 0), ['message 1', 'message 2', 'message 3', 'message 4', 'message 5'])
  assert.ok(shown.filter((_, i) => i % 2 === 1).every(t => /^Very good, sir\. Reply \d+\.$/.test(t)))
  const atBottom = await again.page.$eval('#log', l => l.scrollHeight - l.scrollTop - l.clientHeight < 48)
  assert.ok(atBottom, 'scrolled to the latest message')
  // The link comes up: the page asks only for what is newer, and the server's lines merge by id.
  await again.page.evaluate(() => window.__frame({ type: 'ready', relayVersion: 'x', dshVersion: 'x', sessionId: 's', model: 'm' }))
  const ask = await again.page.evaluate(() => window.__calls.filter(c => c.cmd === 'chat_history').at(-1).args)
  assert.deepEqual(ask, {}, 'first sync: no cursor yet')
  await again.page.evaluate((ids) => {
    const lines = ids.flatMap((id, i) => [
      { seq: i * 2 + 1, id: `${id}:me`, who: 'me', text: `message ${i + 1}`, at: Date.now() - 60000 + i * 1000, device: 'phone' },
      { seq: i * 2 + 2, id: `${id}:dan`, who: 'dan', text: `Very good, sir. Reply ${id.split('-').at(-1)}.`, at: Date.now() - 59500 + i * 1000, device: 'phone' },
    ])
    window.__frame({ type: 'history', lines, latestSeq: 10, reset: false, pending: [{ kind: 'alfred', id: 'j7', text: 'Alfred asks (j7, add a to-do tool): SQLite or a JSON file?' }] })
  }, ids)
  assert.equal((await texts(again.page)).length, 10, 'nothing twice')
  assert.match(await again.page.textContent('#waiting'), /Alfred asks \(j7/)
  assert.equal(await again.page.isVisible('#waiting'), true)
  // Answering the waiting question starts a reply to Dan about it.
  await again.page.click('#waiting .wait-reply')
  assert.match(await again.page.inputValue('#chat-input'), /^About Alfred's j7: /)
  // The X hides the card without answering; it stays hidden on the next sync, and a new question shows.
  await again.page.click('#waiting .wait-close')
  assert.equal(await again.page.isVisible('#waiting'), false, 'card hidden')
  assert.equal(await again.page.textContent('#waiting-btn'), 'Waiting 1', 'the Waiting tab counts it')
  const j7 = { kind: 'alfred', id: 'j7', text: 'Alfred asks (j7, add a to-do tool): SQLite or a JSON file?' }
  await again.page.evaluate((j7) => window.__frame({ type: 'history', lines: [], latestSeq: 10, reset: false, pending: [j7] }), j7)
  assert.equal(await again.page.isVisible('#waiting'), false, 'still hidden after a resync')
  await again.page.evaluate((j7) => window.__frame({ type: 'history', lines: [], latestSeq: 10, reset: false, pending: [j7, { kind: 'alfred', id: 'j8', text: 'Alfred asks (j8, x): ' + 'long question. '.repeat(200) }] }), j7)
  assert.equal(await again.page.locator('#waiting .wait').count(), 1, 'only the new question shows')
  assert.match(await again.page.textContent('#waiting'), /j8/)
  const scrolls = await again.page.$eval('#waiting .wait-text', (el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto')
  assert.ok(scrolls, 'long question scrolls inside the card')
  // The Waiting tab brings the closed question back to answer later.
  await again.page.click('#waiting-btn')
  assert.equal(await again.page.locator('#waiting .wait').count(), 2, 'closed question back')
  assert.equal(await again.page.isVisible('#waiting-btn'), false, 'tab gone when nothing is closed')
  // The next reconnect asks only for lines after 10.
  await again.page.evaluate(() => window.__frame({ type: 'ready', relayVersion: 'x', dshVersion: 'x', sessionId: 's', model: 'm' }))
  assert.deepEqual(await again.page.evaluate(() => window.__calls.filter(c => c.cmd === 'chat_history').at(-1).args), { afterSeq: 10 })
  assert.deepEqual([...errors, ...again.errors], [])
  await context.close()
})

test('offline: the saved chat shows with a note; a reply finished while away is taken in', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 700 } })
  // The copy a closed app left behind (written from a blank page of the same origin).
  const first = { page: await context.newPage() }
  await first.page.goto(`${origin}/blank`)
  await first.page.evaluate(() => {
    localStorage.setItem('dan.chat.v1', JSON.stringify({ v: 1, lastSeq: 2, clearedSeq: 0, clearedAt: 0, messages: [
      { id: 'a:me', who: 'me', text: 'What is on today?', at: 1000, seq: 1 },
      { id: 'a:dan', who: 'dan', text: 'Two meetings, sir.', at: 2000, seq: 2 },
    ] }))
    localStorage.setItem('test.link', 'offline')
  })
  await first.page.close()
  const { page, errors } = await openPhone(context)
  assert.deepEqual(await texts(page), ['What is on today?', 'Two meetings, sir.'])
  assert.equal(await page.isVisible('#chat-offline'), true)
  // Back online: the note goes, and the sync brings a line added meanwhile, once.
  await page.evaluate(() => { window.__emit('jarvis-status', 'online'); window.__frame({ type: 'ready', relayVersion: 'x', dshVersion: 'x', sessionId: 's', model: 'm' }) })
  assert.equal(await page.isVisible('#chat-offline'), false)
  assert.deepEqual(await page.evaluate(() => window.__calls.filter(c => c.cmd === 'chat_history').at(-1).args), { afterSeq: 2 })
  const more = { type: 'history', lines: [{ seq: 3, id: 'b:dan', who: 'dan', text: 'Alfred has finished, sir.', at: 3000, device: 'phone', origin: 'helper' }], latestSeq: 3, reset: false, pending: [] }
  await page.evaluate((f) => { window.__frame(f); window.__frame(f) }, more)
  assert.deepEqual(await texts(page), ['What is on today?', 'Two meetings, sir.', 'Alfred has finished, sir.'])
  assert.deepEqual(errors, [])
  await context.close()
})

test('Clear chat on this phone empties the screen and the saved copy; older server lines stay away', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 700 } })
  const { page, errors } = await openPhone(context)
  await page.evaluate(() => window.__frame({ type: 'history', lines: [
    { seq: 1, id: 'a:me', who: 'me', text: 'hello', at: 1000, device: 'phone' },
    { seq: 2, id: 'a:dan', who: 'dan', text: 'Good evening.', at: 2000, device: 'phone' },
  ], latestSeq: 2, reset: false, pending: [] }))
  assert.equal((await texts(page)).length, 2)
  await page.evaluate(() => document.getElementById('chat-clear').click())
  assert.deepEqual(await texts(page), [])
  await page.waitForTimeout(450)
  assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('dan.chat.v1'))).messages, [])
  // A full reload from the server (as after a reinstall of the cursor) does not bring them back.
  await page.evaluate(() => window.__frame({ type: 'history', lines: [
    { seq: 1, id: 'a:me', who: 'me', text: 'hello', at: 1000, device: 'phone' },
    { seq: 2, id: 'a:dan', who: 'dan', text: 'Good evening.', at: 2000, device: 'phone' },
  ], latestSeq: 2, reset: false, pending: [] }))
  assert.deepEqual(await texts(page), [])
  assert.deepEqual(errors, [])
  await context.close()
})

test('no token or server address is kept with the chat', async () => {
  const context = await browser.newContext()
  const { page } = await openPhone(context)
  await page.evaluate(() => window.__frame({ type: 'history', lines: [
    { seq: 1, id: 'a:me', who: 'me', text: 'my token is ghp_abcdefghijklmnopqrstuvwxyz0123', at: 1000, device: 'phone' },
  ], latestSeq: 1, reset: false, pending: [] }))
  const saved = await page.evaluate(() => localStorage.getItem('dan.chat.v1'))
  assert.doesNotMatch(saved, /ghp_|Bearer|ws:\/\//)
  await context.close()
})

test('force stop: when Dan is busy with a reply the phone did not ask for, the phone can stop it', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 700 } })
  const { page, errors } = await openPhone(context)
  await page.evaluate(() => window.__frame({ type: 'busy', requestId: 'req-mine', activeRequestId: 'req-from-the-pc' }))
  await page.waitForSelector('#log li .force-stop')
  assert.match((await texts(page)).at(-1), /Dan is still busy/)
  await page.click('#log li .force-stop')
  const cancel = await page.evaluate(() => window.__calls.filter(c => c.cmd === 'cancel').at(-1)?.args)
  assert.deepEqual(cancel, { requestId: 'req-from-the-pc' })
  assert.equal(await page.isDisabled('#log li .force-stop'), true)
  // A busy note is not kept: it is gone after the app is reopened.
  await page.evaluate(() => window.__frame({ type: 'turn.end', requestId: 'req-from-the-pc', status: 'cancelled', timings: { received: 0, firstText: 0, total: 0 } }))
  await page.waitForTimeout(500)
  await page.close()
  const again = await openPhone(context)
  assert.ok(!(await texts(again.page)).some(t => /still busy/.test(t)))
  assert.deepEqual([...errors, ...again.errors], [])
  await context.close()
})

test('cards stay up while the user talks: a yes or a no answers them, by number when there are several', async () => {
  const context = await browser.newContext({ viewport: { width: 412, height: 700 } })
  const { page, errors } = await openPhone(context)
  const calls = (cmd) => page.evaluate((cmd) => window.__calls.filter(c => c.cmd === cmd).map(c => c.args), cmd)
  const type = async (text) => { await page.fill('#chat-input', text); await page.press('#chat-input', 'Enter'); await page.waitForTimeout(100) }
  await type('save a note called test')
  const asked = await page.evaluate(() => window.__lastSay)
  await page.evaluate((id) => {
    window.__frame({ type: 'turn.start', requestId: id })
    window.__frame({ type: 'approval.request', approvalId: 'a1', toolName: 'fs_write', reason: 'Save notes/test.md', expiresAt: Date.now() + 60000,
      card: { title: 'Save notes/test.md', detail: 'test' } })
  }, asked)
  assert.equal(await page.isVisible('#approval'), true)
  // Something else: sent, the reply the card came up in is not stopped, the card stays.
  await type('what time is it')
  assert.deepEqual(await calls('cancel'), [], 'nothing stopped the reply the card belongs to')
  assert.equal((await calls('say')).at(-1).text, 'what time is it')
  assert.equal(await page.isVisible('#approval'), true, 'the card is still up')
  // The server kept the card for later and ended that reply; a second card comes up.
  await page.evaluate((id) => {
    window.__frame({ type: 'turn.end', requestId: id, status: 'completed', timings: { received: 0, firstText: 0, total: 0 } })
    window.__frame({ type: 'approval.request', approvalId: 'a2', toolName: 'fs_delete', reason: 'Delete notes/old.md', expiresAt: Date.now() + 60000 })
  }, asked)
  assert.match(await page.textContent('#approval-title'), /\(2 cards\)/)
  assert.match(await page.textContent('#approval-reason'), /^2\) Delete notes\/old\.md/)
  assert.match(await page.textContent('#approval-more'), /1\) Save notes\/test\.md/)
  // A plain yes with two cards up does not say which: the server asks.
  const says = (await calls('say')).length
  await type('yes')
  assert.deepEqual(await calls('answer_approval'), [])
  assert.equal((await calls('say')).at(-1).text, 'yes')
  await page.evaluate(() => {
    const id = window.__lastSay
    window.__frame({ type: 'turn.start', requestId: id })
    window.__frame({ type: 'text', requestId: id, delta: 'Which card? 1) Save notes/test.md; 2) Delete notes/old.md.' })
    window.__frame({ type: 'turn.end', requestId: id, status: 'completed', timings: { received: 0, firstText: 0, total: 0 } })
  })
  // "no to the second one, and read me the news": that card refused here, the rest asked.
  await type('no to the second one, and read me the news')
  assert.deepEqual(await calls('answer_approval'), [{ approvalId: 'a2', approve: false }])
  assert.equal((await calls('say')).at(-1).text, 'read me the news')
  assert.equal(await page.isVisible('#approval-more'), false)
  // "yes please": the last card (a file change, which needs this phone's own yes) is answered here; nothing sent.
  const before = (await calls('say')).length
  await type('yes please')
  assert.deepEqual((await calls('answer_approval')).at(-1), { approvalId: 'a1', approve: true })
  assert.equal((await calls('say')).length, before, 'a plain yes is not sent as a request')
  assert.equal(await page.isVisible('#approval'), false)
  assert.ok(says > 0)
  // An older card's own buttons work too.
  await page.evaluate(() => {
    window.__frame({ type: 'approval.request', approvalId: 'b1', reason: 'One', expiresAt: Date.now() + 60000 })
    window.__frame({ type: 'approval.request', approvalId: 'b2', reason: 'Two', expiresAt: Date.now() + 60000 })
  })
  await page.click('#approval-more .card-more button.yes')
  assert.deepEqual((await calls('answer_approval')).at(-1), { approvalId: 'b1', approve: true })
  await page.evaluate(() => window.__frame({ type: 'approval.closed', approvalId: 'b2', outcome: 'cancelled' }))
  assert.equal(await page.isVisible('#approval'), false)
  assert.deepEqual(await calls('cancel'), [])
  assert.deepEqual(errors, [])
  await context.close()
})
