// Unit tests for process_info: the tool registers, ranks the top five by memory and by
// CPU, and stays calm when /proc or uptime is unreadable.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  describeProcesses,
  parseStat,
  parseStatus,
  parseUptime,
  readProcessInfo,
  registerProcessInfoTool,
} from '../src/process-info.ts'

// A /proc/<pid>/stat line with utime/stime/starttime at fields 14/15/22.
const statLine = (pid, comm, utime, stime, starttime) =>
  `${pid} (${comm}) S 1000 ${pid} ${pid} 0 -1 4194304 111 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${starttime} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`

const status = kb => `Name:\ttest\nState:\tR (running)\nVmRSS:\t   ${kb} kB\n`

// starttime = 1134567 → starttime/100 = 11345.67, so uptime 12345.67 gives an elapsed
// of exactly 1000 s, and cpuPercent = (utime+stime)/1000.
const UPTIME = '12345.67 98765.43\n'
const STARTTIME = 1134567

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'process-info-'))
  writeFileSync(join(root, 'uptime'), UPTIME)
  const proc = (pid, comm, memoryKb, cpuTicks) => {
    mkdirSync(join(root, pid))
    writeFileSync(join(root, pid, 'stat'), statLine(pid, comm, cpuTicks, 0, STARTTIME))
    writeFileSync(join(root, pid, 'status'), status(memoryKb))
  }
  // Memory order ≠ CPU order, so the two rankings are tested independently.
  proc('1001', 'memo', 900 * 1024, 1000) // 900 MB, 1.0%
  proc('1002', 'cpuu', 100 * 1024, 9000) // 100 MB, 9.0%
  proc('1003', 'third', 800 * 1024, 2000) // 800 MB, 2.0%
  proc('1004', 'fourth', 700 * 1024, 3000) // 700 MB, 3.0%
  proc('1005', 'fifth', 600 * 1024, 4000) // 600 MB, 4.0%
  proc('1006', 'sixth', 500 * 1024, 5000) // 500 MB, 5.0%
  proc('1007', 'seventh', 400 * 1024, 6000) // 400 MB, 6.0%
  writeFileSync(join(root, 'self'), 'a non-numeric entry to ignore\n')
  return root
}

test('registers process_info with empty parameters and reads back the two sections', async () => {
  let def
  registerProcessInfoTool(
    { tools: { register: d => { def = d } } },
    {
      read: () => ({
        byMemory: [{ pid: 1, name: 'memo', memoryMb: 900, cpuPercent: 1.5 }],
        byCpu: [{ pid: 2, name: 'cpuu', memoryMb: 100, cpuPercent: 9.5 }],
        unreadable: false,
        cpuUnknown: false,
      }),
    },
  )
  assert.equal(def.name, 'process_info')
  assert.deepEqual(def.parameters, { type: 'object', properties: {} })
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Most memory:\nmemo 1.5% 900 MB\nMost CPU:\ncpuu 9.5% 100 MB')
})

test('parseStat reads comm, utime, stime and starttime from a real-looking line', () => {
  const s = parseStat('1234 (bash) S 1000 1234 1234 0 -1 4194304 111 0 0 0 10 20 0 0 20 0 1 0 5000 0 0')
  assert.deepEqual(s, { comm: 'bash', utime: 10, stime: 20, starttime: 5000 })
})

test('parseStat uses the last closing paren, so a name may contain one', () => {
  const s = parseStat('42 (a)b) S 0 1 1 0 -1 0 0 0 0 0 1 2 0 0 20 0 1 0 3 0')
  assert.equal(s.comm, 'a)b')
})

test('parseStat returns null when the line has no parens', () => {
  assert.equal(parseStat('not a stat line'), null)
})

test('parseStatus reads VmRSS in kB', () => {
  assert.equal(parseStatus('VmRSS:\t   921600 kB\n'), 921600)
  assert.equal(parseStatus('No such field\n'), null)
})

test('parseUptime reads the first token as seconds', () => {
  assert.equal(parseUptime('12345.67 98765.43\n'), 12345.67)
  assert.equal(parseUptime('garbage\n'), null)
})

test('readProcessInfo ranks the top five by memory and by CPU', () => {
  const root = fixture()
  try {
    const r = readProcessInfo(root)
    assert.equal(r.unreadable, false)
    assert.equal(r.cpuUnknown, false)
    assert.deepEqual(r.byMemory.map(p => p.name), ['memo', 'third', 'fourth', 'fifth', 'sixth'])
    assert.deepEqual(r.byCpu.map(p => p.name), ['cpuu', 'seventh', 'sixth', 'fifth', 'fourth'])
    assert.deepEqual(r.byMemory.map(p => p.memoryMb), [900, 800, 700, 600, 500])
    assert.deepEqual(r.byCpu.map(p => p.cpuPercent), [9, 6, 5, 4, 3])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readProcessInfo on a missing /proc returns unreadable, never throws', () => {
  assert.deepEqual(readProcessInfo('/does/not/exist'), { byMemory: [], byCpu: [], unreadable: true, cpuUnknown: false })
})

test('an unreadable uptime is reported as not known, with the memory list intact', () => {
  const root = fixture()
  rmSync(join(root, 'uptime'))
  try {
    const r = readProcessInfo(root)
    assert.equal(r.cpuUnknown, true)
    assert.equal(r.byCpu.length, 0)
    assert.ok(r.byMemory.length > 0)
    const text = describeProcesses(r)
    assert.match(text, /^Most memory:/)
    assert.match(text, /not known \(uptime unreadable\)$/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('describeProcesses says so plainly when /proc is unreadable', () => {
  const text = describeProcesses({ byMemory: [], byCpu: [], unreadable: true, cpuUnknown: false })
  assert.equal(text, 'Process list not available: /proc is unreadable.')
})

test('describeProcesses stays short on a full reading', () => {
  const root = fixture()
  try {
    const text = describeProcesses(readProcessInfo(root))
    assert.ok(text.length < 300, `expected under 300 chars, got ${text.length}: ${text}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
