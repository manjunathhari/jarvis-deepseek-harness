// Unit tests for disk_info: the tool registers, formats mounts, ranks folders, and stays calm when a reading is missing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { biggestFolders, describeDisk, formatMount, registerDiskInfoTool } from '../src/disk-info.ts'

const GB = 1024 ** 3

const readings = (over = {}) => ({
  mounts: [
    { mount: '/data', total: 200 * GB, free: 120 * GB },
    { mount: '/', total: 63 * GB, free: 41 * GB },
  ],
  folders: [
    { name: 'photos', bytes: 5 * GB },
    { name: 'videos', bytes: 3 * GB },
  ],
  partial: false,
  rootMissing: false,
  root: '/data',
  ...over,
})

test('registers disk_info and reads back mounts plus the biggest folders', async () => {
  let def
  registerDiskInfoTool({ tools: { register: d => { def = d } } }, { read: () => readings() })
  assert.equal(def.name, 'disk_info')
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.match(out.message, /\/data 200\.0 GB total, 80\.0 GB used, 120\.0 GB free \(40% used\)/)
  assert.match(out.message, /\/ 63\.0 GB total, 22\.0 GB used, 41\.0 GB free \(35% used\)/)
  assert.match(out.message, /Biggest under \/data: photos, videos/)
})

test('formatMount renders total, used, free and per-cent from known values', () => {
  assert.equal(
    formatMount({ mount: '/', total: 63 * GB, free: 41 * GB }),
    '/ 63.0 GB total, 22.0 GB used, 41.0 GB free (35% used)',
  )
})

test('biggestFolders sorts descending and caps at five', () => {
  const folders = [
    { name: 'a', bytes: 1 },
    { name: 'b', bytes: 7 },
    { name: 'c', bytes: 3 },
    { name: 'd', bytes: 6 },
    { name: 'e', bytes: 2 },
    { name: 'f', bytes: 5 },
    { name: 'g', bytes: 4 },
  ]
  const top = biggestFolders(folders, 5)
  assert.equal(top.length, 5)
  assert.deepEqual(top.map(f => f.name), ['b', 'd', 'f', 'g', 'c'])
  assert.ok(!top.some(f => f.name === 'e' || f.name === 'a'), '6th and 7th dropped')
})

test('a partial walk reports its reason', () => {
  const text = describeDisk(readings({ partial: true, partialReason: 'stopped after 1.5 s' }))
  assert.match(text, /partial: stopped after 1\.5 s/)
})

test('a missing root still reports the mounts, with a plain note', () => {
  const text = describeDisk(readings({ rootMissing: true, folders: [] }))
  assert.match(text, /\/data 200\.0 GB total/)
  assert.match(text, /\/data missing or unreadable/)
})

test('describeDisk stays under 300 characters on a realistic full input', () => {
  const text = describeDisk({
    mounts: [
      { mount: '/data', total: 500 * GB, free: 120 * GB },
      { mount: '/', total: 63 * GB, free: 41 * GB },
      { mount: '/boot', total: 1 * GB, free: 0.5 * GB },
    ],
    folders: [
      { name: 'photos', bytes: 90 * GB },
      { name: 'videos', bytes: 70 * GB },
      { name: 'backups', bytes: 60 * GB },
      { name: 'models', bytes: 40 * GB },
      { name: 'music', bytes: 10 * GB },
    ],
    partial: false,
    rootMissing: false,
    root: '/data',
  })
  assert.ok(text.length < 300, `expected under 300 chars, got ${text.length}: ${text}`)
})
