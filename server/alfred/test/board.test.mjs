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
