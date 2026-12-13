// Unit tests for memory_info: the tool registers, formats live figures, and stays calm when a reading is missing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeMemory, parseMeminfo, readMeminfo, registerMemoryInfoTool } from '../src/memory-info.ts'

const fixed = {
  total: 7.8 * 1024 ** 3,
  available: 3.1 * 1024 ** 3,
  swapTotal: 2.0 * 1024 ** 3,
  swapFree: 1.8 * 1024 ** 3,
}

const nothing = { total: null, available: null, swapTotal: null, swapFree: null }

test('registers memory_info and reads back one line with the real figures', async () => {
  let def
  registerMemoryInfoTool({ tools: { register: d => { def = d } } }, { read: () => fixed })
  assert.equal(def.name, 'memory_info')
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Memory 3.1 GB free of 7.8 GB (60% used) · Swap 0.2 GB of 2.0 GB')
})

test('parseMeminfo reads MemTotal, MemAvailable, SwapTotal and SwapFree as bytes', () => {
  const r = parseMeminfo(`MemTotal:       8388608 kB
MemFree:        1048576 kB
MemAvailable:   3145728 kB
SwapTotal:      2097152 kB
SwapFree:       1887436 kB
`)
  assert.equal(r.total, 8388608 * 1024)
  assert.equal(r.available, 3145728 * 1024)
  assert.equal(r.swapTotal, 2097152 * 1024)
  assert.equal(r.swapFree, 1887436 * 1024)
})

test('parseMeminfo on a no-swap variant returns swapTotal 0 and swapFree 0', () => {
  const r = parseMeminfo(`MemTotal: 16384000 kB
MemAvailable: 8192000 kB
SwapTotal: 0 kB
SwapFree: 0 kB
`)
  assert.equal(r.swapTotal, 0)
  assert.equal(r.swapFree, 0)
  assert.match(describeMemory(r), / · no swap$/)
})

test('readMeminfo on a missing file returns all nulls', () => {
  assert.deepEqual(readMeminfo('/does/not/exist'), { total: null, available: null, swapTotal: null, swapFree: null })
})

test('missing figures become plain "not known" clauses without throwing', async () => {
  let def
  registerMemoryInfoTool({ tools: { register: d => { def = d } } }, { read: () => nothing })
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Memory not known · Swap not known')
})

test('describeMemory stays under 200 characters', () => {
  const text = describeMemory(fixed)
  assert.ok(text.length < 200, `expected under 200 chars, got ${text.length}`)
  assert.equal(text, 'Memory 3.1 GB free of 7.8 GB (60% used) · Swap 0.2 GB of 2.0 GB')
})
