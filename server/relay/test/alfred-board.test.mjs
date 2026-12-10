// Unit tests for the Jobs dashboard page (relay/src/alfred-board.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanBoard, dayOf, planCostLabel, renderJobsBoard, sectionOf } from '../src/alfred-board.ts'

const NOW = Date.parse('2026-12-06T17:00:00Z')
const job = (over) => ({ id: 'j1', request: 'add dark mode', trusted: false, state: 'building', note: '', rounds: 1, plans: [{ version: 1 }], seq: 0, createdAt: NOW - 600_000, updatedAt: NOW - 60_000, ...over })

test('cleanBoard keeps known fields and drops the rest', () => {
  const b = cleanBoard({
    todos: [{ content: 'Dark palette', status: 'in_progress' }, { content: '', status: 'pending' }, { content: 'Review', status: 'weird' }],
    runs: [{ cmd: 'node --test', pass: false, by: 'alfred', at: '2026-12-06T16:59:00Z', tail: ['not ok 1 - dark', 'x'.repeat(900)] }],
    action: 'Run the tests: node --test', actionAt: '2026-12-06T16:59:30Z', extra: 'ignored',
  })
  assert.deepEqual(b.todos, [{ content: 'Dark palette', status: 'in_progress' }, { content: 'Review', status: 'pending' }])
  assert.equal(b.runs[0].tail[1].length, 400)
  assert.equal(b.action, 'Run the tests: node --test')
  assert.equal(cleanBoard('nope'), undefined)
})

test('sections: waiting for you, running, recent', () => {
  assert.equal(sectionOf(job({ state: 'awaiting_review' })), 'waiting')
  assert.equal(sectionOf(job({ question: 'navy or black?' })), 'waiting')
  assert.equal(sectionOf(job({ state: 'done', pr: { number: 4, url: 'u' } })), 'waiting')
  assert.equal(sectionOf(job({ state: 'done', pr: { number: 4, url: 'u' }, merged: true })), 'recent')
  assert.equal(sectionOf(job({ state: 'testing' })), 'running')
  assert.equal(sectionOf(job({ state: 'failed' })), 'recent')
})

test('the page shows the checklist, the current step, test runs and where a job stopped', () => {
  const running = job({
    id: 'j4', state: 'testing', approved: { version: 1, sha256: 'x', branch: 'alfred/j4-dark', trusted: false, approver: 'pc', at: '' }, spentUsd: 1.234, budgetUsd: 5,
    board: { todos: [{ content: 'Dark palette', status: 'completed' }, { content: 'Test and <review>', status: 'in_progress' }, { content: 'Receipt', status: 'pending' }],
      action: 'Run the tests: node --test', actionAt: '2026-12-06T16:59:50Z',
      runs: [{ cmd: 'node --test', pass: false, by: 'alfred', at: '2026-12-06T16:58:00Z', tail: ['not ok 1 - dark palette'] }, { cmd: 'node --test', pass: true, by: 'helper tester-1', at: '2026-12-06T16:59:00Z', tail: ['# pass 3'] }] },
  })
  const failed = job({
    id: 'j5', state: 'failed', error: 'over the time budget (180 minutes)', updatedAt: NOW - 120_000, spentUsd: 2,
    board: { todos: [{ content: 'Wire the tool', status: 'in_progress' }], runs: [], failure: { step: 'Wire the tool', error: 'over the time budget (180 minutes)', log: ['$ npm test', 'Error: boom'] } },
  })
  const html = renderJobsBoard([running, failed, job({ id: 'q1', state: 'done' })], { now: NOW, timeZone: 'Asia/Kolkata' })
  assert.match(html, /^<!DOCTYPE html>/)
  assert.match(html, /Running <span class="dim">1<\/span>/)
  assert.match(html, /✓<\/span>Dark palette/)
  assert.match(html, /●<\/span>Test and &lt;review&gt;/)
  assert.match(html, /1 of 3 done/)
  assert.match(html, /▶ Run the tests: node --test/)
  assert.match(html, /FAIL<\/span> <code>node --test<\/code>/)
  assert.match(html, /not ok 1 - dark palette/)
  assert.match(html, /\(helper tester-1\)/)
  assert.match(html, /\$1\.23 of \$5\.00/)
  assert.match(html, /Stopped at:<\/b> Wire the tool/)
  assert.match(html, /Error:<\/b> over the time budget/)
  assert.match(html, /\$ npm test\nError: boom/)
  assert.match(html, /today \$3\.23 on 2 jobs/)
  assert.doesNotMatch(html, /q1/, 'read-only questions are not jobs')
  assert.doesNotMatch(html, /<review>/, 'text is escaped')
})

test('dayOf uses the user\'s time zone', () => {
  assert.equal(dayOf(Date.parse('2026-12-06T20:00:00Z'), 'Asia/Kolkata'), '2026-12-07')
  assert.equal(dayOf(Date.parse('2026-12-06T20:00:00Z'), 'UTC'), '2026-12-06')
})

test('helpers: parsed from the worker, shown under the checklist, and summed up on the Work row', async () => {
  const { jobRow, helpersSummary } = await import('../src/alfred-board.ts')
  const board = cleanBoard({
    todos: [{ content: 'Build', status: 'in_progress' }], runs: [{ cmd: 'true', pass: true, by: 'worker', at: '2026-12-06T16:59:00Z' }],
    helpers: [
      { name: 'survey', task: 'how the relay renders jobs', action: 'reading server/relay/src/alfred-board.ts', at: '2026-12-06T16:58:00Z', done: true },
      { name: 'reviewer', task: 'review the diff', action: 'running git diff', at: '2026-12-06T16:59:30Z', done: false, extra: 1 },
      { task: 'no name: dropped' },
    ],
  })
  assert.equal(board.helpers.length, 2)
  assert.equal(helpersSummary(board), '2 (survey, reviewer)')
  assert.equal(helpersSummary(cleanBoard({ todos: [], runs: [] })), undefined)
  const page = renderJobsBoard([job({ approved: { version: 1, branch: 'alfred/j1-x' }, board })], { now: NOW, timeZone: 'Asia/Kolkata' })
  assert.match(page, /<h4>Helpers <span class="dim">2 \(survey, reviewer\), 1 working<\/span><\/h4>/)
  assert.match(page, /<b>reviewer<\/b> <span class="dim">review the diff<\/span><div class="hact">▶ running git diff/)
  assert.match(page, /class="h-done"><span class="mark">✓<\/span><b>survey<\/b>/)
  assert.match(page, /PASS<\/span> <code>true<\/code> <span class="dim">\(worker\)/)
  assert.equal(jobRow(job({ board })).helpers, '2 (survey, reviewer)')
  assert.equal(jobRow(job({ board: cleanBoard({ todos: [], runs: [] }) })).helpers, undefined)
})

test('the page shows how long each command took, with the slow ones marked', () => {
  const b = cleanBoard({
    todos: [], runs: [{ cmd: 'npm test', pass: true, by: 'alfred', at: '2026-12-10T11:00:00Z', ms: 65_000 }],
    cmds: [{ cmd: 'npm test', ms: 65_000, ok: true, by: 'alfred', at: 't' }, { cmd: 'git status', ms: 120, ok: true, by: 'alfred', at: 't' },
      { cmd: 'bash server/test/run-e2e.sh', ms: 336_000, ok: false, by: 'worker', at: 't' }, { cmd: 'bad', ms: -5, ok: true }],
    cmdTotal: { count: 14, ms: 1_390_000 },
  })
  assert.equal(b.cmds.length, 3, 'a command without a sane duration is dropped')
  assert.deepEqual(b.cmdTotal, { count: 14, ms: 1_390_000 })
  const html = renderJobsBoard([job({ id: 'j15', state: 'building', board: b })], { now: NOW, timeZone: 'Asia/Kolkata' })
  assert.match(html, /Commands <span class="dim">14 run, 23 min 10 s in all; slowest 5 min 36 s, 1 min 05 s<\/span>/)
  assert.match(html, /<span class="slow">5 min 36 s<\/span> <span class="res failrun">error<\/span> <code>bash server\/test\/run-e2e\.sh<\/code> <span class="dim">\(worker\)<\/span>/)
  assert.match(html, /<span class="dim">120 ms<\/span> <code>git status<\/code>/)
  assert.match(html, /<code>npm test<\/code> <span class="slow">1 min 05 s<\/span>/)
})

test('the plan phase is shown per job and in the day\'s total', () => {
  const withCost = job({
    id: 'j6', state: 'awaiting_review', spentUsd: 0.41, budgetUsd: 5,
    planCost: { version: 1, tokens: 183_000, usd: 0.41, minutes: 9 },
  })
  const html = renderJobsBoard([withCost, job({ id: 'j7', state: 'building', spentUsd: 1 })], { now: NOW, timeZone: 'Asia/Kolkata' })
  assert.match(html, /plan: 183k tokens · \$0\.41 · 9 min/)
  assert.match(html, /today \$1\.41 on 2 jobs \(plan phases \$0\.41\)/)
  // No measurement, nothing printed; small counts stay exact.
  assert.doesNotMatch(renderJobsBoard([job({ id: 'j8' })], { now: NOW, timeZone: 'Asia/Kolkata' }), /plan:/)
  assert.equal(planCostLabel({ tokens: 8_400, usd: 0.02, minutes: 1 }), '8,400 tokens · $0.02 · 1 min')
  assert.equal(planCostLabel(undefined), '')
})
