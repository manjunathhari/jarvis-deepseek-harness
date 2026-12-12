// J-18: two asks for the same job at once open one job; a revised ask or other context opens its own.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { askKey, requestKey } from '../src/alfred.ts'
import { startAlfred } from '../src/alfred-link.ts'

test('combining marks are kept, so a changed Devanagari word is a new ask; context is part of the ask', () => {
  assert.notEqual(requestKey('फ़ाइल का नाम बदलो'), requestKey('फ़ाइल को नाम बदलो'))
  assert.equal(requestKey('Fix the  weather tile!'), requestKey('fix the weather tile'))
  assert.notEqual(askKey('Fix the weather tile', 'on the phone'), askKey('Fix the weather tile', 'on the PC'))
  assert.equal(askKey('', 'x'), '')
})

test('two alfred_start calls at once for the same request open one job', async () => {
  let gateJobs = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(obj)) }
      if (req.url === '/model/probe') return setTimeout(() => send(200, { ok: true, provider: 'x', model: 'y' }), 150)
      if (req.method === 'POST' && /^\/jobs\/j\d+$/.test(req.url)) { gateJobs++; return send(200, { ok: true }) }
      if (req.method === 'POST' && req.url === '/jobs') return send(200, { ok: true })
      return send(404, { error: 'no such job' }) // the watch loop ends at once
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const home = mkdtempSync(join(tmpdir(), 'alfred-dup-'))
  Object.assign(process.env, { ALFRED_URL: base, ALFRED_GATE_URL: base, ALFRED_SECRET: 's'.repeat(32), ALFRED_DIR: join(home, 'alfred') })
  const ctx = { logger: { info() {}, warn() {} }, tools: { register() {} }, on() {} }
  const rt = startAlfred({ ctx, dshHome: home, isDan: () => true, asker: () => undefined, notify() {}, phone() {} })
  try {
    const [a, b] = await Promise.all([rt.open('Add a sport tile', undefined, undefined), rt.open('add a sport tile.', undefined, undefined)])
    assert.equal([a, b].filter(r => r.ok).length, 1, `one opened: ${a.message} | ${b.message}`)
    assert.match([a, b].find(r => !r.ok).message, /opening a job for this exact request right now|already has this exact request/)
    assert.equal(gateJobs, 1)
    const other = await rt.open('Add a sport tile', 'cricket only', undefined)
    assert.equal(other.ok, true, 'other context is its own ask')
  } finally {
    await new Promise(r => setTimeout(r, 300))
    server.closeAllConnections()
    server.close()
  }
})
