// Unit tests for the chat log devices reload after being closed (history.get).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ChatLog, KEEP_LINES, MAX_HISTORY_BYTES } from '../src/chat-log.ts'

const dir = mkdtempSync(join(tmpdir(), 'chat-log-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

test('lines get rising numbers and survive a restart', () => {
  const file = join(dir, 'a', 'chat.jsonl')
  const log = new ChatLog(file)
  log.add({ id: 'r1:me', who: 'me', text: 'hello', device: 'phone' })
  log.add({ id: 'r1:dan', who: 'dan', text: 'Good evening.', device: 'phone' })
  const again = new ChatLog(file)
  assert.equal(again.latestSeq, 2)
  assert.deepEqual(again.since('phone', undefined).lines.map(l => l.id), ['r1:me', 'r1:dan'])
  assert.deepEqual(again.since('phone', 1).lines.map(l => l.id), ['r1:dan'])
  assert.deepEqual(again.since('phone', 2).lines, [])
  assert.equal(again.since('phone', 2).reset, false)
})

test('an unknown cursor (log wiped) sends the newest lines with reset', () => {
  const log = new ChatLog(undefined)
  log.add({ id: 'r1:me', who: 'me', text: 'x', device: 'pc' })
  const out = log.since('pc', 99)
  assert.equal(out.reset, true)
  assert.equal(out.lines.length, 1)
})

test('secrets are redacted before they are kept', () => {
  const file = join(dir, 'b.jsonl')
  const log = new ChatLog(file)
  log.add({ id: 'r1:me', who: 'me', text: 'my token: ghp_abcdefghijklmnopqrstuvwxyz0123 and password=hunter2', device: 'phone' })
  const disk = readFileSync(file, 'utf8')
  assert.doesNotMatch(disk, /ghp_|hunter2/)
  assert.doesNotMatch(log.since('phone', undefined).lines[0].text, /ghp_|hunter2/)
})

test('old lines roll off and the file is compacted', () => {
  const file = join(dir, 'c.jsonl')
  const log = new ChatLog(file)
  for (let i = 0; i < KEEP_LINES * 2 + 10; i++) log.add({ id: `r${i}:me`, who: 'me', text: `m${i}`, device: 'pc' })
  const again = new ChatLog(file)
  assert.equal(again.since('pc', undefined, 300).lines.length, 300)
  assert.equal(again.since('pc', undefined, 300).lines.at(-1).id, `r${KEEP_LINES * 2 + 9}:me`)
  assert.ok(readFileSync(file, 'utf8').trim().split('\n').length <= KEEP_LINES * 2)
})

test('limit and frame size are respected', () => {
  const log = new ChatLog(undefined)
  for (let i = 0; i < 100; i++) log.add({ id: `r${i}:dan`, who: 'dan', text: 'word '.repeat(3_800), device: 'pc' })
  const { lines } = log.since('pc', undefined, 300)
  assert.ok(lines.length < 100)
  assert.ok(JSON.stringify(lines).length <= MAX_HISTORY_BYTES + 1000)
  assert.equal(lines.at(-1).id, 'r99:dan')
  assert.equal(log.since('pc', undefined, 5).lines.length, 5)
})

test('each device gets only its own chat', () => {
  const log = new ChatLog(undefined)
  log.add({ id: 'a:me', who: 'me', text: 'from the pc', device: 'pc' })
  log.add({ id: 'b:me', who: 'me', text: 'from the phone', device: 'phone' })
  log.add({ id: 'b:dan', who: 'dan', text: 'to the phone', device: 'phone' })
  assert.deepEqual(log.since('phone', undefined).lines.map(l => l.id), ['b:me', 'b:dan'])
  assert.deepEqual(log.since('pc', undefined).lines.map(l => l.id), ['a:me'])
  assert.deepEqual(log.since('pc', 1).lines, [])
})
