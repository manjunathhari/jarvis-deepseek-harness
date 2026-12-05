// End-to-end check of the relay with a pretend PC. Run against a live server:
//   JARVIS_URL=ws://127.0.0.1:8790/v1 JARVIS_TOKEN=... node server/test/fake-pc.mjs
// The go/no-go checks of the spike: send, stream, cancel, approvals, windows, auth.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'

const url = process.env.JARVIS_URL ?? 'ws://127.0.0.1:8790/v1'
const token = process.env.JARVIS_TOKEN
const results = []

function connect(bearer) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} })
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
    ws.once('error', reject)
  })
}

function makeClient(ws) {
  const queue = []
  const waiters = []
  const windows = new Map()
  let approvalAnswer = 'allowed-once'
  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString())
    // Behave like the app: open/close windows and answer approvals.
    if (frame.type === 'window.open') windows.set(frame.windowId, frame)
    if (frame.type === 'window.close') windows.delete(frame.windowId)
    if (frame.type.startsWith('window.')) ws.send(JSON.stringify({ v: 1, type: 'window.ack', windowId: frame.windowId, ok: true }))
    if (frame.type === 'approval.request') {
      setTimeout(() => ws.send(JSON.stringify({ v: 1, type: 'approval.answer', approvalId: frame.approvalId, outcome: approvalAnswer })), 200)
    }
    queue.push(frame)
    for (const w of [...waiters]) w()
  })
  return {
    windows,
    setApprovalAnswer(a) { approvalAnswer = a },
    send(frame) { ws.send(JSON.stringify({ v: 1, ...frame })) },
    async next(pred, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const i = queue.findIndex(pred)
        if (i >= 0) return queue.splice(i, 1)[0]
        if (Date.now() > deadline) throw new Error('timed out waiting for a frame')
        await new Promise(r => { waiters.push(r); setTimeout(r, 200) })
        waiters.length = 0
      }
    },
    drain() { queue.length = 0 },
  }
}

async function turn(c, text, { cancelAfterMs } = {}) {
  const requestId = randomUUID()
  const sentAt = Date.now()
  c.send({ type: 'say', requestId, text, sentAt })
  if (cancelAfterMs !== undefined) setTimeout(() => c.send({ type: 'cancel', requestId }), cancelAfterMs)
  let reply = ''
  let firstWordAt = null
  for (;;) {
    const f = await c.next(x => x.requestId === requestId)
    if (f.type === 'text') { firstWordAt ??= Date.now(); reply += f.delta }
    if (f.type === 'turn.end') return { ...f, reply, firstWordMs: firstWordAt && firstWordAt - sentAt }
    if (f.type === 'busy' || f.type === 'error') throw new Error(`${f.type}: ${f.message ?? ''}`)
  }
}

async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail })
    console.log(`PASS ${name}${detail ? `  (${detail})` : ''}`)
  } catch (error) {
    results.push({ name, ok: false, detail: error.message })
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

await check('wrong token is refused', async () => {
  await assert.rejects(connect('not-the-token-but-long-enough-123'), /401/)
  await assert.rejects(connect(undefined), /401/)
})

const ws = await connect(token)
const c = makeClient(ws)

await check('ready frame', async () => {
  const f = await c.next(x => x.type === 'ready')
  return `session ${f.sessionId}, model ${f.model}, DSH ${f.dshVersion}`
})

await check('send and streamed reply', async () => {
  const t = await turn(c, 'Good evening')
  assert.equal(t.status, 'completed')
  assert.match(t.reply, /Hello, sir/)
  return `first word ${t.firstWordMs} ms, total ${t.timings.total} ms`
})

await check('brain opens a window on the PC', async () => {
  const t = await turn(c, 'Please open a test window')
  assert.equal(t.status, 'completed')
  assert.equal(c.windows.size, 1)
  return `${[...c.windows.values()][0].title}; reply "${t.reply.trim()}"`
})

await check('brain closes the window', async () => {
  const t = await turn(c, 'clear the screen')
  assert.equal(t.status, 'completed')
  assert.equal(c.windows.size, 0)
})

await check('approval: yes on the orb lets it run', async () => {
  c.setApprovalAnswer('allowed-once')
  const t = await turn(c, 'test approval please')
  assert.equal(t.status, 'completed')
  assert.match(t.reply, /Approved/)
})

await check('approval: no on the orb blocks it', async () => {
  c.setApprovalAnswer('rejected')
  const t = await turn(c, 'test approval again')
  assert.equal(t.status, 'completed')
  assert.match(t.reply, /left it alone/)
})

await check('cancel stops a reply mid-sentence', async () => {
  const t = await turn(c, 'talk slowly', { cancelAfterMs: 1_000 })
  assert.equal(t.status, 'cancelled')
  assert.ok(t.reply.length > 0 && t.reply.length < 300, `reply length ${t.reply.length}`)
  return `stopped after ${t.reply.length} characters`
})

await check('next turn works after a cancel', async () => {
  const t = await turn(c, 'Are you still there')
  assert.equal(t.status, 'completed')
})

if (process.env.EXPECT_GATE === '1') {
  await check('gate refuses unknown frames', async () => {
    c.drain()
    c.send({ type: 'shell', cmd: 'rm -rf /' })
    const f = await c.next(x => x.type === 'error', 5_000)
    assert.equal(f.code, 'REFUSED_BY_GATE')
  })
  await check('gate refuses an approval nobody asked for', async () => {
    c.send({ type: 'approval.answer', approvalId: 'made-up', outcome: 'allowed-once' })
    const f = await c.next(x => x.type === 'error', 5_000)
    assert.equal(f.code, 'REFUSED_BY_GATE')
  })
}

ws.close()
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed === 0 ? 0 : 1)
