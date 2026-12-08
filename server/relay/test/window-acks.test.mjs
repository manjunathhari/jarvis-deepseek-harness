// Unit tests for window acks: overlapping commands for one window all settle (the hang of
// 2026-12-08, when a tile reset overlapped another update of the Morning Room).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WindowAcks } from '../src/window-acks.ts'

test('two overlapping commands on one window with one ack: both settle', async () => {
  const acks = new WindowAcks()
  const first = acks.wait('w-room', 100)
  const second = acks.wait('w-room', 100)
  assert.equal(acks.answer('w-room', { ok: true }), true)
  assert.deepEqual(await first.done, { ok: true }, 'the oldest command gets the ack')
  assert.deepEqual(await second.done, { ok: false, error: 'the PC did not answer in time' })
  assert.equal(acks.pending('w-room'), 0)
})

test('acks answer commands in order; a dropped wait is skipped', async () => {
  const acks = new WindowAcks()
  const a = acks.wait('w1', 1_000)
  const b = acks.wait('w1', 1_000)
  const c = acks.wait('w1', 1_000)
  b.drop()
  acks.answer('w1', { ok: true })
  acks.answer('w1', { ok: false, error: 'no such window' })
  assert.deepEqual(await a.done, { ok: true })
  assert.deepEqual(await c.done, { ok: false, error: 'no such window' })
  assert.equal(acks.answer('w1', { ok: true }), false, 'nothing left waiting')
})

test('other windows are not touched', async () => {
  const acks = new WindowAcks()
  const a = acks.wait('w1', 50)
  acks.answer('w2', { ok: true })
  assert.deepEqual(await a.done, { ok: false, error: 'the PC did not answer in time' })
})
