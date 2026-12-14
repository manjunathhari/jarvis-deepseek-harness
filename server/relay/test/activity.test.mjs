// Unit tests for Dan's activity log: redaction, references, summaries, metrics.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ActivityLog, isCorrection, metric, redact, summarize } from '../src/activity.ts'

test('secrets, card numbers and emails are redacted', () => {
  const s = redact('key sk-ant-abcdefghijklmnop1234 token ghp_abcdefghijklmnopqrstuvwx1234 Bearer abcdefghijklmnopqrstuv password=hunter2 card 4111 1111 1111 1111 mail a.b@example.com')
  for (const bad of ['sk-ant-abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrstuvwx1234', 'abcdefghijklmnopqrstuv', 'hunter2', '4111 1111', 'a.b@example.com']) assert.ok(!s.includes(bad), `${bad} leaked: ${s}`)
})

test('corrections are spotted', () => {
  for (const t of ['No, I meant the other folder', 'nope, the phone', 'That\'s not what I asked', 'I meant tomorrow']) assert.ok(isCorrection(t), t)
  for (const t of ['Nothing much', 'note this down', 'open the news']) assert.ok(!isCorrection(t), t)
})

test('events are written with citable references and summarised', () => {
  const dir = mkdtempSync(join(tmpdir(), 'act-'))
  let now = Date.parse('2026-12-05T10:00:00Z')
  const log = new ActivityLog(dir, () => now)
  log.record({ kind: 'tool', name: 'fs_list', ok: false, ms: 40, error: 'the phone refused: Dan folder is not set up (token sk-ant-zzzzzzzzzzzzzzzz)' })
  log.record({ kind: 'tool', name: 'fs_list', ok: true, ms: 30 })
  log.record({ kind: 'turn', device: 'phone-1', via: 'voice', firstTextMs: 3500, totalMs: 6000, status: 'completed' })
  log.record({ kind: 'correction', text: 'no, I meant the phone folder', device: 'phone-1' })
  now += 3_600_000
  const events = log.read(24)
  assert.equal(events.length, 4)
  assert.equal(events[0].ref, 'log:2026-12-05#1')
  assert.ok(log.has('log:2026-12-05#1'))
  assert.ok(!log.has('log:2026-12-05#99'))
  assert.ok(!readFileSync(join(dir, '2026-12-05.jsonl'), 'utf8').includes('sk-ant'), 'redacted on disk')
  const s = summarize(events, 24)
  assert.equal(s.tools[0].name, 'fs_list')
  assert.equal(s.tools[0].failures, 1)
  assert.match(s.tools[0].errors[0].error, /phone refused/)
  assert.equal(s.slowTurns.length, 1)
  assert.equal(s.corrections[0].ref, 'log:2026-12-05#4')
  assert.deepEqual(metric(events, { kind: 'failures', tool: 'fs_list' }), { value: 1, of: 2 })
  assert.deepEqual(metric(events, { kind: 'corrections' }), { value: 1, of: 1 })
})

test('old days are pruned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'act-'))
  let now = Date.parse('2026-09-01T10:00:00Z')
  const log = new ActivityLog(dir, () => now)
  log.record({ kind: 'tool', name: 'x', ok: true, ms: 1 })
  log.flush()
  now = Date.parse('2026-12-06T10:00:00Z')
  log.record({ kind: 'tool', name: 'x', ok: true, ms: 1 })
  log.flush()
  log.prune()
  assert.deepEqual(readdirSync(dir), ['2026-12-06.jsonl'])
})

test('the request id is kept on every kind of line, and lines without one stay as they were', () => {
  const dir = mkdtempSync(join(tmpdir(), 'act-req-'))
  const now = Date.parse('2026-12-11T15:00:00Z')
  const log = new ActivityLog(dir, () => now)
  const req = 'b6f1c2d0-1111-4222-8333-944455556666'
  log.record({ kind: 'tool', name: 'fs_write', ok: true, ms: 12, call: 'c1', req })
  log.record({ kind: 'approval', tool: 'fs_write', outcome: 'allowed', call: 'c1', on: 'pc', req })
  log.record({ kind: 'turn', device: 'pc', via: 'text', firstTextMs: 800, totalMs: 2000, status: 'completed', req })
  log.record({ kind: 'correction', text: 'no, I meant the notes folder', device: 'pc', req: 'next-request' })
  log.record({ kind: 'tool', name: 'fs_write', ok: true, ms: 9, req: 'rerun-b', rerunOf: req })
  log.record({ kind: 'turn', device: 'pc', via: 'text', firstTextMs: 100, totalMs: 300, status: 'completed', origin: 'card', req: 'rerun-b', rerunOf: req })
  log.record({ kind: 'tool', name: 'news_digest', ok: true, ms: 5 })
  const events = log.read(1, now)
  assert.deepEqual(events.filter(e => e.event.req === req).map(e => e.event.kind), ['tool', 'approval', 'turn'])
  assert.equal(events.find(e => e.event.kind === 'correction').event.req, 'next-request')
  assert.equal('req' in events.at(-1).event, false)
  // A kept card's re-run: its own request, joined to the card's by rerunOf.
  const rerun = events.filter(e => e.event.rerunOf === req).map(e => `${e.event.kind}:${e.event.req}`)
  assert.deepEqual(rerun, ['tool:rerun-b', 'turn:rerun-b'])
})

test('turn lines carry the working rules on at the time; other lines do not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'act-'))
  const now = Date.parse('2026-12-13T10:00:00Z')
  let on = ['R1', 'R3', 'R13']
  const log = new ActivityLog(dir, () => now, () => {}, 60, () => on)
  log.record({ kind: 'turn', device: 'pc-1', via: 'text', firstTextMs: 900, totalMs: 2000, status: 'completed' })
  on = []
  log.record({ kind: 'turn', device: 'pc-1', via: 'text', firstTextMs: 900, totalMs: 2000, status: 'completed' })
  log.record({ kind: 'tool', name: 'fs_list', ok: true, ms: 30 })
  const events = log.read(24).map(e => e.event)
  assert.deepEqual(events[0].rules, ['R1', 'R3', 'R13'])
  assert.deepEqual(events[1].rules, [], 'rules off is stamped as an empty list')
  assert.equal(events[2].rules, undefined)
  const plain = new ActivityLog(mkdtempSync(join(tmpdir(), 'act-')), () => now)
  plain.record({ kind: 'turn', device: 'pc-1', via: 'text', firstTextMs: 900, totalMs: 2000, status: 'completed' })
  assert.equal(plain.read(24)[0].event.rules, undefined, 'no stamp without a rules source')
})
