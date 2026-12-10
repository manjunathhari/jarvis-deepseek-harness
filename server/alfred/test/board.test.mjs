// Unit tests for the worker's dashboard view of a job (alfred/src/board.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addRun, describeCall, emptyBoard, failureOf, tailLines, todosFrom } from '../src/board.ts'

test('todosFrom reads todo_write arguments', () => {
  assert.deepEqual(todosFrom({ todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }, { title: 'C' }, { content: '' }] }),
    [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }, { content: 'C', status: 'pending' }])
  assert.equal(todosFrom({}), undefined)
})

test('describeCall says what a tool call does', () => {
  assert.equal(describeCall('bash', { command: 'npm test\necho x', description: 'Run the tests' }, '/w/repo'), 'Run the tests: npm test')
  assert.equal(describeCall('edit', { file_path: '/w/repo/src/a.ts' }, '/w/repo'), 'editing src/a.ts')
  assert.equal(describeCall('subagent', { name: 'reviewer' }, '/w/repo'), 'starting helper reviewer')
})

test('tailLines keeps the end, without colour codes', () => {
  assert.deepEqual(tailLines('a\n\n\x1b[31mb\x1b[0m\nc\n', 2), ['b', 'c'])
})

test('only failing runs and the latest keep their output; failureOf names the step and the log', () => {
  const b = emptyBoard()
  addRun(b, { cmd: 'npm test', pass: true, by: 'alfred', at: '', tail: ['ok'] })
  addRun(b, { cmd: 'npm test', pass: false, by: 'alfred', at: '', tail: ['not ok 1'] })
  addRun(b, { cmd: 'npm test', pass: true, by: 'alfred', at: '', tail: ['ok'] })
  assert.equal(b.runs[0].tail, undefined)
  assert.deepEqual(b.runs[1].tail, ['not ok 1'])
  assert.deepEqual(b.runs[2].tail, ['ok'])
  b.todos = [{ content: 'Done one', status: 'completed' }, { content: 'Wire it', status: 'in_progress' }]
  b.lastError = { what: 'running cargo build', at: '', lines: ['error[E0425]: cannot find value'] }
  const f = failureOf(b, 'over the time budget')
  assert.equal(f.step, 'Wire it')
  assert.deepEqual(f.log, ['running cargo build:', 'error[E0425]: cannot find value'])
  addRun(b, { cmd: 'cargo test', pass: false, by: 'alfred', at: '', tail: ['test x ... FAILED'] })
  assert.deepEqual(failureOf(b, 'x').log, ['$ cargo test', 'test x ... FAILED'])
})

test('helpers: added with their task, renamed, their action shown, done when idle', async () => {
  const { addHelper, renameHelper, helperAction, helperDone, helpersLine, helpersReceipt, emptyBoard } = await import('../src/board.ts')
  const b = emptyBoard()
  assert.equal(helpersLine(b.helpers), 'none')
  addHelper(b, 'a1b2c3d4', 'survey the relay')
  addHelper(b, 'e5f6a7b8')
  addHelper(b, 'a1b2c3d4')
  assert.equal(b.helpers.length, 2)
  renameHelper(b, 'a1b2c3d4', 'survey')
  helperAction(b, 'survey', 'reading server/relay/src/alfred.ts', '2026-12-09T17:00:00Z')
  helperAction(b, 'e5f6a7b8', 'running npm test', '2026-12-09T17:01:00Z')
  renameHelper(b, 'e5f6a7b8', 'reviewer')
  helperDone(b, 'survey')
  assert.deepEqual(b.helpers[0], { name: 'survey', task: 'survey the relay', action: 'reading server/relay/src/alfred.ts', at: '2026-12-09T17:00:00Z', done: true })
  assert.equal(b.helpers[1].task, 'running npm test')
  assert.equal(helpersLine(b.helpers), '2 (survey, reviewer)')
  assert.match(helpersReceipt(b.helpers), /^Helpers: 2 \(survey, reviewer\)\n- survey: survey the relay \(last: reading server\/relay\/src\/alfred\.ts\)\n- reviewer: running npm test$/)
  assert.equal(helpersReceipt([]), 'Helpers: none.')
})
