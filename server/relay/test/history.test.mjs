// The history index: reading chat lines, the query it builds, the context line, and a search
// over a temporary index. The first tests are Dan's (history-search patch, 9 Dec 2026).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryIndex, excerpt, rowOf, toMatch } from '../src/history.ts'

const DAY = 86_400_000
const line = (seq, who, text, at, device = 'mypc') => JSON.stringify({ seq, id: `r${seq}:${who}`, who, text, at, device })

test('a chat line becomes a row; an empty or broken one does not', () => {
  const row = rowOf(JSON.stringify({ seq: 1, id: 'r1:me', who: 'me', text: 'open the morning board', at: 1000, device: 'phone' }))
  assert.deepEqual(row, { id: 'r1:me', at: 1000, who: 'the user', device: 'phone', text: 'open the morning board' })
  assert.equal(rowOf(JSON.stringify({ id: 'r2:dan', who: 'dan', text: '', at: 1 })), undefined)
  assert.equal(rowOf(JSON.stringify({ who: 'dan', text: 'no id', at: 1 })), undefined)
  assert.equal(rowOf('not json'), undefined)
})

test('the match string quotes and ANDs the words and prefixes the last; FTS syntax never gets through', () => {
  assert.equal(toMatch('EV charging notes'), '"ev" AND "charging" AND "notes"*')
  assert.equal(toMatch('a !!'), undefined)
  assert.equal(toMatch('NEAR(ab cd) OR "ef" -gh'), '"near" AND "ab" AND "cd" AND "or" AND "ef" AND "gh"*')
})

test('the excerpt centres on the first match', () => {
  const text = `${'x'.repeat(200)} charging networks ${'y'.repeat(200)}`
  const piece = excerpt(text, 'charging', 60)
  assert.match(piece, /charging networks/)
  assert.ok(piece.length < 100)
})

test('an index finds what was said, and ingesting twice adds nothing', () => {
  const now = Date.parse('2026-12-09T09:00:00Z')
  const t0 = now - DAY
  const dir = mkdtempSync(join(tmpdir(), 'history-'))
  const chat = join(dir, 'chat.jsonl')
  writeFileSync(chat, [
    line(1, 'me', 'when did we discuss the EV charging notes', t0),
    line(2, 'dan', 'Yesterday, about the charging networks.', t0 + 1_000),
  ].join('\n') + '\n')
  const index = new HistoryIndex(join(dir, 'db'), { chatFile: chat, now: () => now })
  assert.equal(index.ingest(), 2)
  assert.equal(index.ingest(), 0)
  const hits = index.search('charging')
  assert.equal(hits.length, 2)
  assert.equal(index.search('charg').length, 2, 'the last word is a prefix')
  assert.equal(index.search('charging', { who: 'Dan' }).length, 1)
  assert.equal(index.search('charging', { who: 'user' })[0].who, 'the user')
  assert.equal(index.search('nothing-like-this').length, 0)
  appendFileSync(chat, line(3, 'me', 'a new line about inverters', t0 + 3_000) + '\n')
  assert.equal(index.ingest(), 1)
  assert.equal(index.search('inverters').length, 1)
  assert.equal(index.size(), 3)
})

test('the chat log being rewritten shorter does not stop the index (a byte cursor did)', () => {
  const now = Date.parse('2026-12-09T09:00:00Z')
  const dir = mkdtempSync(join(tmpdir(), 'history-'))
  const chat = join(dir, 'chat.jsonl')
  writeFileSync(chat, Array.from({ length: 40 }, (_, i) => line(i + 1, 'me', `old line number ${i + 1} about weather`, now - 3_600_000 + i)).join('\n') + '\n')
  const index = new HistoryIndex(join(dir, 'db'), { chatFile: chat, now: () => now })
  assert.equal(index.ingest(), 40)
  // ChatLog keeps the last lines and rewrites the file, then appends a new one.
  writeFileSync(chat, Array.from({ length: 5 }, (_, i) => line(36 + i, 'me', `old line number ${36 + i} about weather`, now - 3_600_000 + 35 + i)).join('\n') + '\n')
  appendFileSync(chat, line(41, 'dan', 'the solar inverter warranty runs to 2031', now - 1_000) + '\n')
  assert.equal(index.ingest(), 1)
  assert.equal(index.search('warranty').length, 1)
  assert.equal(index.size(), 41, 'lines that left the chat log stay searchable')
})

test('lines older than the kept days are dropped, and a search never reaches past them', () => {
  let now = Date.parse('2026-12-09T09:00:00Z')
  const dir = mkdtempSync(join(tmpdir(), 'history-'))
  const chat = join(dir, 'chat.jsonl')
  writeFileSync(chat, [line(1, 'me', 'about the boiler', now - 20 * DAY), line(2, 'me', 'about the boiler again', now - 2 * DAY)].join('\n') + '\n')
  const index = new HistoryIndex(join(dir, 'db'), { chatFile: chat, keepDays: 14, now: () => now })
  assert.equal(index.ingest(), 1, 'a line already past the limit is not indexed')
  assert.equal(index.search('boiler').length, 1)
  now += 13 * DAY
  index.ingest()
  assert.equal(index.size(), 0, 'the other one aged out')
  assert.equal(index.search('boiler').length, 0)
})
