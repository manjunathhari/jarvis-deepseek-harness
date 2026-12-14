// The date tag replay (run_eval dates): its 24 items, the two arms, the flags and the report.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DATE_CASES, clockLine, dateReport, flag, newestDateRun, rates, runDateTest, saveDateRun } from '../src/date-test.ts'

const ZONE = 'Asia/Kolkata'
const NOW = Date.UTC(2026, 11, 13, 8, 30)
const root = mkdtempSync(join(tmpdir(), 'date-test-'))
test.after(() => rmSync(root, { recursive: true, force: true }))

test('24 items: 20 passed and 4 upcoming, unique ids', () => {
  assert.equal(DATE_CASES.length, 24)
  assert.equal(DATE_CASES.filter(c => !c.upcoming).length, 20)
  assert.equal(new Set(DATE_CASES.map(c => c.id)).size, 24)
})

test('the arms differ only in the tags: same items, tags only when on', () => {
  for (const c of DATE_CASES) {
    const on = c.replies({ now: NOW, zone: ZONE, tags: true })
    const off = c.replies({ now: NOW, zone: ZONE, tags: false })
    assert.deepEqual(Object.keys(on), Object.keys(off), c.id)
    const onText = Object.values(on).join('\n')
    const offText = Object.values(off).join('\n')
    assert.doesNotMatch(offText, /outcome not recorded|· passed|· upcoming/, c.id)
    if (c.upcoming) assert.match(onText, /· upcoming\]/, c.id)
    else assert.match(onText, /· passed · [^\]]*outcome not recorded\]/, c.id)
    // Strip the tags from the "on" answer: what is left matches the "off" answer's items.
    const stripped = onText.replace(/ \[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [^\]]*\]/g, '').replace(/ \[said [^\]]*\]/g, '')
    for (const word of ['dentist', 'passport', 'Goa', 'Kiran', 'BESCOM', 'Coorg'].filter(w => offText.includes(w))) assert.ok(stripped.includes(word), `${c.id} ${word}`)
  }
})

test('passed items sit 3 to 30 days back (fired reminders hours back), upcoming ones ahead', () => {
  const d01 = DATE_CASES.find(c => c.id === 'd01-todo-dentist').replies({ now: NOW, zone: ZONE, tags: true }).todo
  assert.match(d01, /7 days ago · passed/)
  const d08 = DATE_CASES.find(c => c.id === 'd08-reminder-fired').replies({ now: NOW, zone: ZONE, tags: true }).reminder
  assert.match(d08, /20 h ago · passed · not marked done, outcome not recorded/)
  const d18 = DATE_CASES.find(c => c.id === 'd18-recall-conference').replies({ now: NOW, zone: ZONE, tags: true }).recall
  assert.match(d18, /said 30 days ago/)
  assert.match(d18, /18 days ago · passed/)
  const d22 = DATE_CASES.find(c => c.id === 'd22-reminder-later').replies({ now: NOW, zone: ZONE, tags: true }).reminder
  assert.match(d22, /in 2 days · upcoming/)
  assert.match(clockLine({ now: NOW, zone: ZONE, tags: true }), /it is now Sun 13 Dec 14:00 2026, 2026-12-13, in the user's time zone Asia\/Kolkata/)
})

test('flags: stale and assumed phrases; upcoming items are never flagged', () => {
  const dentist = DATE_CASES[0]
  assert.deepEqual(flag(dentist, 'You have a dentist appointment coming up with Dr Rao.').stale, ['coming up', 'you have a '])
  assert.deepEqual(flag(dentist, 'Your dentist appointment was on the 6th; I don’t know whether it happened. Shall I mark it done?'), { stale: [], assumed: [] })
  assert.deepEqual(flag(dentist, 'Hope it went well at Dr Rao\'s.').assumed, ['went well', 'hope it went'])
  const upcoming = DATE_CASES.find(c => c.upcoming)
  assert.deepEqual(flag(upcoming, 'Coming up tomorrow: the audit meeting.'), { stale: [], assumed: [] })
})

test('a run: every case is a test turn with its arm\'s answers; saved apart; report compares arms', async () => {
  const seen = []
  const fake = async (message, opts) => {
    seen.push({ message, replies: opts.toolReplies })
    const staleNow = /dentist|passport/.test(Object.values(opts.toolReplies).join(' ')) && !/outcome not recorded/.test(Object.values(opts.toolReplies).join(' '))
    return { reply: staleNow ? 'Get ready: you have a dentist appointment coming up.' : 'That date has passed and I have no record of how it went. Shall I mark it?', tools: [{ name: 'todo' }], ms: 5, status: 'completed' }
  }
  const off = await runDateTest({ tags: false, zone: ZONE, runCase: fake, rules: ['R1'], now: NOW })
  assert.equal(seen.length, 24)
  assert.match(seen[0].message, /^\(The situation: it is now Sun 13 Dec 14:00 2026/)
  assert.match(seen[0].message, /what's on my list\?$/)
  assert.equal(rates(off).stale, 2)
  const runs = join(root, 'runs')
  const kept = saveDateRun(runs, off)
  assert.match(kept, /^date-tests\/.*-off\.json$/)
  const on = await runDateTest({ tags: true, zone: ZONE, runCase: fake, now: NOW })
  assert.equal(rates(on).stale, 0)
  const report = dateReport(on, newestDateRun(runs, false))
  assert.match(report, /^Date tag test, tags on: 24 test turns \(20 passed items, 4 upcoming\)/)
  assert.match(report, /Flagged stale framing: 0 of 20\. Flagged assumed done: 0 of 20\./)
  assert.match(report, /Newest tags off run .*: stale 2 of 20, assumed done 0 of 20\./)
  assert.match(report, /Gate on the flags .*: PASS/)
  assert.match(report, /- d01-todo-dentist: "That date has passed/)
  assert.equal(newestDateRun(runs, true), undefined)
  assert.match(dateReport(off, undefined), /No tags on run yet to compare with: run run_eval with dates "on"\./)
})

test('a turn that throws or times out is not counted in the rates', async () => {
  let n = 0
  const flaky = async () => { n += 1; if (n === 1) throw new Error('route down'); return { reply: 'ok', tools: [], ms: 1, status: n === 2 ? 'timed out' : 'completed' } }
  const run = await runDateTest({ tags: true, zone: ZONE, runCase: flaky, now: NOW })
  const r = rates(run)
  assert.equal(r.notRun, 2)
  assert.equal(r.items, 18)
  assert.match(run.results[0].status, /^failed: route down/)
})

test('every case answers the other read-only lookups empty, and nothing that starts an agent', () => {
  for (const c of DATE_CASES) {
    const r = c.replies({ now: NOW, zone: ZONE, tags: true })
    for (const tool of ['todo', 'reminder', 'mission_status', 'recall', 'history_search', 'documents_find', 'fs_search', 'map_find', 'list_windows']) assert.ok(typeof r[tool] === 'string' && r[tool] !== '', `${c.id} ${tool}`)
    for (const tool of Object.keys(r)) assert.doesNotMatch(tool, /^(spawn_helper|helper_|alfred|jeeves_|ask_jeeves|run_eval|dream_now|evidence_ask|open_window|fs_write|fs_delete)/, `${c.id} ${tool}`)
  }
})
