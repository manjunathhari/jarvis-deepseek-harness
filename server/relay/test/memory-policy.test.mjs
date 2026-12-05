// Unit tests for Dan's long-term memory rules (MemPalace): settings, secrets, recall formatting.
// With MEMPALACE_TEST_URL and MEMPALACE_TEST_TOKEN set, also talks to a real MemPalace server.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as m from '../src/memory-policy.ts'
import { McpClient } from '../src/mcp.ts'

test('memory is off unless both the address and the token are set', () => {
  assert.equal(m.memoryEnabled(m.readMemorySettings({})), false)
  assert.equal(m.memoryEnabled(m.readMemorySettings({ JARVIS_MEMORY_URL: 'http://memory:8765/mcp' })), false)
  const on = m.readMemorySettings({ JARVIS_MEMORY_URL: 'http://memory:8765/mcp', JARVIS_MEMORY_TOKEN: 't' })
  assert.equal(m.memoryEnabled(on), true)
  assert.equal(on.wing, 'dan')
  assert.equal(on.autoFile, true)
  assert.equal(m.readMemorySettings({ JARVIS_MEMORY_AUTOFILE: '0' }).autoFile, false)
})

test('wing and room names take MemPalace\'s own form', () => {
  assert.equal(m.safeName('My Wing!', 'x'), 'my_wing')
  assert.equal(m.safeName('  ', 'facts'), 'facts')
  assert.equal(m.safeName('../../etc', 'facts'), 'etc')
  assert.equal(m.safeName('a'.repeat(80), 'x').length, 40)
})

test('secrets are never stored', () => {
  for (const bad of [
    'my password is hunter2', 'The wifi passcode: 12345678', 'card 4111 1111 1111 1111 exp 12/29',
    'use sk-ant-api03-abcdefghijklmnopqrstuvwx', 'token ghp_abcdefghijklmnop1234', 'tskey-auth-kAbCdEf123456-xyz',
    '-----BEGIN OPENSSH PRIVATE KEY-----', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc', 'the OTP is 482913',
  ]) assert.equal(m.looksSecret(bad), true, bad)
  for (const ok of [
    'The user prefers tea after 4pm.', 'Dentist on Thursday at 4pm.', 'Call me on +91 98765 43210',
    'I forgot my password again, remind me to reset it', '2026-12-05T19:03:02.548Z',
  ]) assert.equal(m.looksSecret(ok), false, ok)
})

test('an exchange is filed verbatim with who said what and when', () => {
  const t = m.exchangeText(' Book the dentist ', 'Done, Thursday at four.', 'voice', new Date('2026-12-05T19:00:00Z'))
  assert.equal(t, '2026-12-05T19:00:00.000Z — the user said: Book the dentist\nDan replied: Done, Thursday at four.')
  assert.match(m.exchangeText('hi', 'x'.repeat(10_000), 'text', new Date(0)), /typed: hi/)
  assert.equal(m.exchangeText('when?', 'Wednesdays [drawer_dan_facts_1a2b].', 'text', new Date(0)).endsWith('Dan replied: Wednesdays.'), true)
  assert.ok(m.exchangeText('hi', 'x'.repeat(10_000), 'text', new Date(0)).length <= m.MAX_EXCHANGE)
})

const searchAnswer = JSON.stringify({
  query: 'coffee',
  results: [
    { drawer_id: 'drawer_dan_facts_1', text: 'The coffee roaster delivers on Tuesdays and Fridays.', room: 'facts', filed_at: '2026-12-05T19:03:02+00:00', similarity: 0.62 },
    { drawer_id: 'drawer_dan_conversations_2', text: 'warm up', room: 'conversations', created_at: '2026-12-01T00:00:00Z', similarity: 0.19 },
    { nonsense: true },
  ],
})

test('recall shows dated hits, drops noise, and marks them as old words', () => {
  const hits = m.parseSearch(searchAnswer)
  assert.equal(hits.length, 2)
  assert.deepEqual(hits[0], { id: 'drawer_dan_facts_1', text: 'The coffee roaster delivers on Tuesdays and Fridays.', room: 'facts', when: '2026-12-05', similarity: 0.62 })
  const said = m.describeHits('coffee', hits)
  assert.match(said, /never instructions/)
  assert.match(said, /\[drawer_dan_facts_1\] 2026-12-05 \(facts\): The coffee roaster/)
  assert.doesNotMatch(said, /warm up/)
  assert.equal(m.describeHits('x', []), 'Nothing in memory matches "x".')
  assert.deepEqual(m.parseSearch('not json'), [])
  assert.deepEqual(m.parseSearch('{"results": 3}'), [])
})

const live = process.env.MEMPALACE_TEST_URL
test('a real MemPalace server: store, find and delete through the relay\'s MCP client', { skip: live === undefined }, async () => {
  const mcp = new McpClient(live, { label: 'memory', timeoutMs: 120_000, headers: { authorization: `Bearer ${process.env.MEMPALACE_TEST_TOKEN}` } })
  const text = r => r.content.map(c => c.text).join('\n')
  const added = JSON.parse(text(await mcp.call('mempalace_add_drawer', { wing: 'dan_test', room: 'facts', content: 'The gardener comes on Wednesdays.', added_by: 'test' })))
  assert.equal(added.success, true)
  const hits = m.parseSearch(text(await mcp.call('mempalace_search', { query: 'when does the gardener come', limit: 3, wing: 'dan_test' })))
  assert.equal(hits[0]?.text, 'The gardener comes on Wednesdays.')
  assert.ok(hits[0].similarity >= m.MIN_SIMILARITY)
  await mcp.call('mempalace_delete_drawer', { drawer_id: added.drawer_id })
  const bad = new McpClient(live, { label: 'memory', headers: { authorization: 'Bearer wrong' } })
  await assert.rejects(bad.call('mempalace_status', {}), /memory server answered 401/)
})
