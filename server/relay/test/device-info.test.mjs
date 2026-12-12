// Unit tests for device_info: the tool registers, formats live figures, and stays calm when a reading is missing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeDevice, registerDeviceInfoTool } from '../src/device-info.ts'

const fixed = {
  uptime: { seconds: 273600 }, // 3 days 4 h
  load: { one: 0.42, five: 0.31, fifteen: 0.28, cores: 4 },
  disk: { total: 63.0 * 1024 ** 3, free: 41.2 * 1024 ** 3 },
}

const nothing = {
  uptime: { seconds: null },
  load: { one: null, five: null, fifteen: null, cores: null },
  disk: { total: null, free: null },
}

test('registers device_info and reads back one line with the real figures', async () => {
  let def
  registerDeviceInfoTool({ tools: { register: d => { def = d } } }, { read: () => fixed })
  assert.equal(def.name, 'device_info')
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.match(out.message, /^Uptime 3 days 4 h · /)
  assert.match(out.message, /Load 0\.42 0\.31 0\.28 \(4 cores\)/)
  assert.match(out.message, /Disk 41\.2 GB free of 63\.0 GB \(35% used\)$/)
})

test('missing figures become plain "not available" clauses without throwing', async () => {
  let def
  registerDeviceInfoTool({ tools: { register: d => { def = d } } }, { read: () => nothing })
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Uptime not available · Load not available · Disk not available')
})

test('describeDevice stays under 200 characters', () => {
  const text = describeDevice(fixed)
  assert.ok(text.length < 200, `expected under 200 chars, got ${text.length}`)
  assert.equal(text, 'Uptime 3 days 4 h · Load 0.42 0.31 0.28 (4 cores) · Disk 41.2 GB free of 63.0 GB (35% used)')
})
