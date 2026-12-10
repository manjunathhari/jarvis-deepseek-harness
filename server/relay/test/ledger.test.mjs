// Unit tests for the Ledger: tool targets, call ids, joining calls to their cards, the report.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ActivityLog, shortCall, toolTarget } from '../src/activity.ts'
import { ledgerLine, ledgerReport, ledgerRows } from '../src/ledger.ts'

test('a target keeps only the host of a web address', () => {
  assert.equal(toolTarget({ url: 'https://news.example.com/a/b?token=abc' }), 'host=news.example.com')
  assert.equal(toolTarget({ url: 'not a url' }), 'host=(not a web address)')
})

test('a target names places and ids, never text, queries or bodies', () => {
  const t = toolTarget({ path: 'notes/today.md', windowId: 'w-3', text: 'my secret diary', query: 'private search', body: 'hello', content: 'x', message: 'm', prompt: 'p', code: 'c' })
  assert.equal(t, 'path=notes/today.md windowId=w-3')
  for (const bad of ['diary', 'private', 'hello']) assert.ok(!t.includes(bad), t)
  assert.equal(toolTarget({ text: 'only text' }), undefined)
  assert.equal(toolTarget(undefined), undefined)
  assert.equal(toolTarget(['a']), undefined)
  assert.equal(toolTarget('a string'), undefined)
})

test('a target is redacted and cut short', () => {
  assert.equal(toolTarget({ to: 'someone@example.com' }), 'to=[email]')
  assert.ok(!toolTarget({ path: 'keys/sk-ant-abcdefghijklmnop1234' }).includes('sk-ant'))
  const long = toolTarget({ path: 'a/'.repeat(200), folder: 'b'.repeat(200), id: 'c'.repeat(200) })
  assert.ok(long.length <= 160, String(long.length))
})

test('call ids are shortened and cleaned', () => {
  assert.equal(shortCall('call_0123456789abcdefXYZ'), '23456789abcdefXYZ'.slice(-12))
  assert.equal(shortCall(undefined), undefined)
  assert.equal(shortCall('<>"'), undefined)
})

test('the log keeps targets and cards, and the Ledger joins them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'))
  let now = Date.parse('2026-12-10T03:00:00Z')
  const log = new ActivityLog(dir, () => now)
  log.record({ kind: 'approval', tool: 'fs_write', outcome: 'allowed', call: 'c1', on: 'phone' })
  log.record({ kind: 'tool', name: 'fs_write', ok: true, ms: 40, call: 'c1', target: 'path=notes/a.md password=hunter2' })
  now += 60_000
  log.record({ kind: 'tool', name: 'browse_open', ok: false, ms: 900, error: 'timeout\nstack', call: 'c2', target: 'host=example.com' })
  now += 60_000
  log.record({ kind: 'approval', tool: 'forget', outcome: 'denied', call: 'c3', on: 'pc' })
  log.record({ kind: 'approval', tool: 'fs_write', outcome: 'auto-denied', by: 'Helper 1' })
  log.flush()
  const file = readdirSync(dir)[0]
  const raw = readFileSync(join(dir, file), 'utf8')
  assert.ok(!raw.includes('hunter2'), 'the target was not redacted')

  const rows = ledgerRows(log.read(24), { hours: 24 })
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[0].asked, { outcome: 'allowed', on: 'phone' })
  assert.equal(rows[0].ok, true)
  assert.equal(rows[1].ok, false)
  assert.equal(rows[1].error, 'timeout')
  assert.equal(rows.filter(r => r.ok === undefined).length, 2, 'cards whose tool never ran are rows of their own')

  assert.equal(ledgerRows(log.read(24), { hours: 24, asked: true }).length, 3)
  assert.equal(ledgerRows(log.read(24), { hours: 24, failed: true }).length, 1)
  assert.equal(ledgerRows(log.read(24), { hours: 24, tool: 'FS_' }).length, 2)

  const line = ledgerLine(rows[0], 'Asia/Kolkata')
  assert.match(line, /08:30 {2}fs_write · path=notes\/a\.md .* · asked, you said yes \(phone\) · ok {2}\[log:2026-12-10#2\]/)
  assert.match(ledgerLine(rows.find(r => r.asked?.by === 'Helper 1'), 'UTC'), /fs_write · refused without asking \[Helper 1\] · did not run/)
  assert.match(ledgerLine(rows.find(r => r.tool === 'forget'), 'UTC'), /forget · asked, you said no \(pc\) · did not run/)

  const report = ledgerReport(rows, { hours: 24 }, 'Asia/Kolkata', 2)
  assert.match(report, /^Ledger, last 1 day: 4 entries, 3 with a card, 1 failed\. Times in Asia\/Kolkata\./)
  assert.match(report, /2 earlier not shown/)
  assert.equal(report.split('\n').length, 4)
  assert.equal(ledgerReport([], { hours: 3, failed: true }, 'UTC'), 'Ledger, last 3 hours (failed): nothing.')
})

test('a bad time zone still prints a time', () => {
  const line = ledgerLine({ t: Date.parse('2026-12-10T03:00:00Z'), ref: 'log:2026-12-10#1', tool: 'x', ok: true }, 'Not/AZone')
  assert.match(line, /^12-10 03:00 {2}x · ok/)
})
