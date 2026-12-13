// Council reports: new briefs in either council's reports folder are told once, old ones never.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CouncilWatch, councilDirs, councilNotice, SETTLE_MS } from '../src/council-watch.ts'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'council-'))
  const ds = join(root, 'jarvis-council', 'reports')
  const cc = join(root, 'jarvis-claude-council', 'reports')
  mkdirSync(ds, { recursive: true }); mkdirSync(cc, { recursive: true })
  return { root, ds, cc, state: join(root, 'jarvis-council-watch', 'seen.json') }
}
const old = (path, text) => { writeFileSync(path, text); const t = (Date.now() - SETTLE_MS - 1000) / 1000; utimesSync(path, t, t) }

test('the first scan only records old reports; later ones are told once', () => {
  const { root, ds, cc, state } = setup()
  old(join(ds, '2026-12-13.md'), '# Outside Council — Week 2026-W50\n')
  const w = new CouncilWatch(councilDirs(root, ''), state)
  assert.deepEqual(w.scan(), [])
  assert.ok(existsSync(state))
  old(join(cc, '2026-12-20.md'), '# Claude Council — Week 2026-W51\nbody')
  old(join(cc, '2026-12-20-two-councils.md'), '# Two councils — 2026-12-20\n')
  old(join(cc, 'notes.txt'), 'not a report')
  const found = w.scan()
  assert.deepEqual(found.map(r => [r.council, r.file, r.date, r.twoCouncils]), [
    ['Claude Council', '2026-12-20-two-councils.md', '2026-12-20', true],
    ['Claude Council', '2026-12-20.md', '2026-12-20', false],
  ])
  assert.equal(found[1].heading, 'Claude Council — Week 2026-W51')
  assert.deepEqual(w.scan(), [])
  // A restart reads the state back and does not tell them again.
  assert.deepEqual(new CouncilWatch(councilDirs(root, ''), state).scan(), [])
})

test('a report still being written waits until it settles', () => {
  const { root, ds, state } = setup()
  const w = new CouncilWatch(councilDirs(root, ''), state)
  w.scan()
  writeFileSync(join(ds, '2026-12-20.md'), '# Outside Council — Week 2026-W51\n')
  assert.deepEqual(w.scan(), [])
  const later = new CouncilWatch(councilDirs(root, ''), state, () => Date.now() + SETTLE_MS + 1000)
  assert.equal(later.scan().length, 1)
})

test('a missing folder is skipped, and notices fit the phone', () => {
  const root = mkdtempSync(join(tmpdir(), 'council-'))
  const w = new CouncilWatch(councilDirs(root, ''), join(root, 's.json'))
  assert.deepEqual(w.scan(), [])
  const n = councilNotice({ council: 'DeepSeek Council', file: '2026-12-20.md', date: '2026-12-20', twoCouncils: false, heading: 'x'.repeat(500), text: '' })
  assert.equal(n.title, 'DeepSeek Council brief is ready')
  assert.ok(n.title.length <= 60 && n.lines.every(l => l.length <= 300))
  assert.equal(n.key, 'council:DeepSeek Council:2026-12-20.md')
  assert.deepEqual(councilDirs('/d', 'A=/x/reports; B=/y/reports'), [{ name: 'A', dir: '/x/reports' }, { name: 'B', dir: '/y/reports' }])
})

test('the council dashboard is the newest copy of dashboard.html', async () => {
  const { dashboardPaths, findDashboard } = await import('../src/council-watch.ts')
  const { root } = setup()
  const paths = dashboardPaths(root, '')
  assert.equal(findDashboard(paths), undefined)
  writeFileSync(paths[0], '<html><head><title>Council Dashboard · 2026-W50</title></head></html>')
  const t = (Date.now() - 60_000) / 1000; utimesSync(paths[0], t, t)
  assert.equal(findDashboard(paths).title, 'Council Dashboard · 2026-W50')
  writeFileSync(paths[1], '<html>no title</html>')
  const d = findDashboard(paths)
  assert.equal(d.path, paths[1])
  assert.equal(d.title, 'Council dashboard')
  assert.deepEqual(dashboardPaths(root, '/a.html; /b.html'), ['/a.html', '/b.html'])
})
