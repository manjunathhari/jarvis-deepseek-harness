// J-26: only this request's own turn moves its legs or its reply.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FrameGate } from '../src/frame-gate.ts'

test('a retried attempt of one step is one step; a new step counts', () => {
  const g = new FrameGate()
  assert.equal(g.start(1, 'a1', 7, 1), 'ok')
  assert.equal(g.start(1, 'a2', 7, 1), 'ok', 'retry of step 1')
  assert.equal(g.stepCount, 1)
  assert.equal(g.start(1, 'a3', 7, 2), 'ok')
  assert.equal(g.stepCount, 2)
  assert.equal(g.owns('a2'), true)
})

test('a late frame of a stopped request: no step, no leg, no text', () => {
  const g = new FrameGate()
  assert.equal(g.start(1, 'new', 8, 1), 'ok')
  assert.equal(g.start(1, 'old-retry', 7, 3), 'ignored', 'older turn ignored')
  assert.equal(g.stepCount, 1)
  assert.equal(g.owns('old-retry'), false)
  assert.equal(g.owns('old-before'), false, 'chunk of an attempt that started before this request')
  assert.equal(g.owns('new'), true)
})

test('an old start seen first is dropped once the real turn starts', () => {
  const g = new FrameGate()
  assert.equal(g.start(1, 'old', 7, 2), 'ok')
  assert.equal(g.start(1, 'new', 8, 1), 'rebound')
  assert.equal(g.owns('old'), false)
  assert.equal(g.owns('new'), true)
  assert.equal(g.stepCount, 1, 'the old turn\'s step is not counted')
})

test('a fresh conversation mid-request is a new agent with its own turns', () => {
  const g = new FrameGate()
  g.start(1, 'a', 40, 1)
  assert.equal(g.start(2, 'b', 1, 1), 'ok')
  assert.equal(g.owns('a'), true)
  assert.equal(g.owns('b'), true)
  assert.equal(g.stepCount, 2)
})
