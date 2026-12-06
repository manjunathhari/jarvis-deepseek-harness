// The chat a device keeps between runs (app/ui/chat-store.js): merge and dedupe by message
// id, the cap, the cursor, "Clear chat on this device", and that nothing secret is stored.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', '..', 'ui', 'chat-store.js'), 'utf8')

function fresh() {
  const store = new Map()
  const localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) }
  const window = { localStorage }
  new Function('window', source)(window) // same realm, so results compare as plain arrays
  return { DanChat: window.DanChat, store }
}

const line = (seq, id, who, text, at = seq * 1000) => ({ seq, id, who, text, at, device: 'phone' })

test('merge keeps one message per id, the server text winning, in time order', () => {
  const { DanChat } = fresh()
  const local = [
    { id: 'r1:me', who: 'me', text: 'hello', at: 1100 },
    { id: 'r1:dan', who: 'dan', text: 'Good eve', at: 1200 },
  ]
  const out = DanChat.merge(local, [line(1, 'r1:me', 'me', 'hello'), line(2, 'r1:dan', 'dan', 'Good evening, sir.')])
  assert.deepEqual(out.map(m => [m.id, m.text, m.seq]), [['r1:me', 'hello', 1], ['r1:dan', 'Good evening, sir.', 2]])
  // The same lines again change nothing.
  assert.deepEqual(DanChat.merge(out, [line(1, 'r1:me', 'me', 'hello')]), out)
})

test('an empty server line does not wipe a reply this device has', () => {
  const { DanChat } = fresh()
  const out = DanChat.merge([{ id: 'r1:dan', who: 'dan', text: 'Half a reply', at: 5 }], [{ ...line(4, 'r1:dan', 'dan', ''), status: 'cancelled' }])
  assert.equal(out[0].text, 'Half a reply')
  assert.equal(out[0].status, 'cancelled')
})

test('five messages survive a reload, in order, with nothing twice after a sync', () => {
  const { DanChat, store } = fresh()
  const state = DanChat.load()
  for (let i = 1; i <= 5; i++) state.messages = DanChat.merge(state.messages, [{ id: `r${i}:me`, who: 'me', text: `message ${i}`, at: i * 1000 }])
  DanChat.save(state)
  const again = DanChat.load()
  assert.deepEqual(again.messages.map(m => m.text), ['message 1', 'message 2', 'message 3', 'message 4', 'message 5'])
  const news = DanChat.applyHistory(again, { lines: [1, 2, 3, 4, 5].map(i => line(i, `r${i}:me`, 'me', `message ${i}`, i * 1000 + 5)), latestSeq: 5, reset: false, pending: [] })
  assert.equal(again.messages.length, 5)
  assert.equal(again.lastSeq, 5)
  assert.equal(news.length, 5) // numbers were new to this device
  assert.equal(DanChat.applyHistory(again, { lines: [line(5, 'r5:me', 'me', 'message 5', 5005)], latestSeq: 5, reset: false, pending: [] }).length, 0)
  assert.ok(store.get(DanChat.KEY).length > 0)
})

test('at most 200 messages are kept; the oldest roll off', () => {
  const { DanChat } = fresh()
  const many = Array.from({ length: 250 }, (_, i) => line(i + 1, `r${i}:me`, 'me', `m${i}`))
  const out = DanChat.merge([], many)
  assert.equal(out.length, 200)
  assert.equal(out[0].id, 'r50:me')
  assert.equal(out.at(-1).id, 'r249:me')
})

test('clear empties this device and keeps older server lines away', () => {
  const { DanChat } = fresh()
  const state = DanChat.load()
  DanChat.applyHistory(state, { lines: [line(1, 'a:me', 'me', 'old'), line(2, 'a:dan', 'dan', 'old reply')], latestSeq: 2, reset: false, pending: [] })
  DanChat.clear(state, 10_000)
  assert.equal(state.messages.length, 0)
  // A full reload from the server after clearing brings back only what came after.
  DanChat.applyHistory(state, { lines: [line(1, 'a:me', 'me', 'old'), line(2, 'a:dan', 'dan', 'old reply'), line(3, 'b:me', 'me', 'new', 20_000)], latestSeq: 3, reset: false, pending: [] })
  assert.deepEqual(state.messages.map(m => m.id), ['b:me'])
})

test('a server that lost its log (reset) is taken as it is', () => {
  const { DanChat } = fresh()
  const state = DanChat.load()
  state.lastSeq = 90
  DanChat.applyHistory(state, { lines: [line(1, 'x:me', 'me', 'hi')], latestSeq: 1, reset: true, pending: [] })
  assert.equal(state.lastSeq, 1)
  assert.equal(state.messages.length, 1)
})

test('no tokens or secrets reach storage, and only message fields are kept', () => {
  const { DanChat, store } = fresh()
  const state = DanChat.load()
  state.messages = DanChat.merge([], [{ id: 'r1:me', who: 'me', text: 'token: abc123def and ghp_abcdefghijklmnopqrstuvwxyz0123 sk-ant-abcdefghijklmnop', at: 1, deviceToken: 'secret-token-value', el: {} }])
  DanChat.save(state)
  const raw = store.get(DanChat.KEY)
  assert.doesNotMatch(raw, /abc123def|ghp_|sk-ant|secret-token-value|deviceToken/)
  assert.deepEqual(Object.keys(JSON.parse(raw).messages[0]).sort(), ['at', 'id', 'text', 'who'])
})

test('a broken copy in storage starts empty instead of failing', () => {
  const { DanChat, store } = fresh()
  store.set(DanChat.KEY, '{not json')
  assert.deepEqual(DanChat.load().messages, [])
})
