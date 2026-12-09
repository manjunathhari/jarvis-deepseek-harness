// Unit tests for Dream's state file: the relay's notes about individual memories.
// No MemPalace server is needed; every test uses a throwaway directory.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as s from '../src/memory-state.ts'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dream-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file: join(dir, 'state.json') }
}

test('a missing state file is an empty state, not an error', (t) => {
  const { file } = scratch(t)
  const state = s.loadState(file)
  assert.deepEqual(state, { version: 1, drawers: {} })
})

test('state round-trips through an atomic write', (t) => {
  const { file } = scratch(t)
  const state = s.loadState(file)
  s.recordDrawer(state, 'drawer_dan_facts_1', { createdAt: '2026-12-09T00:00:00Z' }, Date.parse('2026-12-09T00:00:00Z'))
  s.saveState(file, state)
  const again = s.loadState(file)
  assert.equal(again.drawers.drawer_dan_facts_1.createdAt, '2026-12-09T00:00:00Z')
  assert.equal(again.drawers.drawer_dan_facts_1.seenAt, '2026-12-09T00:00:00.000Z')
  assert.ok(Number.isFinite(Date.parse(again.updatedAt)))
  // No temporary file is left behind.
  assert.deepEqual(readdirSync(join(file, '..')).filter(name => name.endsWith('.tmp')), [])
})

test('an unreadable state file is moved aside and replaced, never thrown', (t) => {
  const { dir, file } = scratch(t)
  writeFileSync(file, '{ this is not json')
  const warnings = []
  const state = s.loadState(file, message => warnings.push(message))
  assert.deepEqual(state, { version: 1, drawers: {} })
  assert.match(warnings[0], /unreadable/)
  assert.equal(readdirSync(dir).some(name => name.startsWith('state.json.corrupt-')), true)
  assert.equal(existsSync(file), false)
})

test('a file with an unexpected shape is also moved aside', (t) => {
  const { dir, file } = scratch(t)
  writeFileSync(file, JSON.stringify({ version: 99, drawers: [] }))
  const state = s.loadState(file, () => {})
  assert.deepEqual(state.drawers, {})
  assert.equal(readdirSync(dir).some(name => name.startsWith('state.json.corrupt-')), true)
})

test('a recorded drawer keeps what was known and forgetDrawer removes it', (t) => {
  const { file } = scratch(t)
  const state = s.loadState(file)
  s.recordDrawer(state, 'drawer_dan_facts_1', { conflictGroup: 'address' }, 1_000)
  s.recordDrawer(state, 'drawer_dan_facts_1', { status: 'conflicted' }, 2_000)
  assert.equal(state.drawers.drawer_dan_facts_1.conflictGroup, 'address')
  assert.equal(state.drawers.drawer_dan_facts_1.status, 'conflicted')
  assert.equal(s.forgetDrawer(state, 'drawer_dan_facts_1'), true)
  assert.equal(s.forgetDrawer(state, 'drawer_dan_facts_1'), false)
  // Anything that is not a MemPalace drawer id is ignored.
  s.recordDrawer(state, 'not-a-drawer', { status: 'quarantined' })
  assert.equal(state.drawers['not-a-drawer'], undefined)
})

test('stats count the states dream_status reports', (t) => {
  const state = s.emptyState()
  s.recordDrawer(state, 'drawer_dan_facts_1', { status: 'quarantined' })
  s.recordDrawer(state, 'drawer_dan_facts_2', { conflictGroup: 'address' })
  s.recordDrawer(state, 'drawer_dan_facts_3', { canonical: 'drawer_dan_facts_1' })
  s.recordDrawer(state, 'drawer_dan_facts_4', { derived: true })
  s.recordDrawer(state, 'drawer_dan_facts_5', { reviewAfter: '2026-11-01T00:00:00Z' })
  s.recordDrawer(state, 'drawer_dan_facts_6', { reviewAfter: '2026-11-01T00:00:00Z', reviewedAt: '2026-11-02T00:00:00Z' })
  assert.deepEqual(s.stateStats(state, Date.parse('2026-12-09T00:00:00Z')), {
    tracked: 6, quarantined: 1, conflicted: 1, superseded: 1, derived: 1, pendingReview: 1,
  })
})

test('pruning drops old plain entries, keeps relationships, and respects the cap', (t) => {
  const now = Date.parse('2026-12-09T00:00:00Z')
  const yearAgo = now - 500 * 24 * 60 * 60 * 1000
  const state = s.emptyState()
  s.recordDrawer(state, 'drawer_dan_facts_1', { createdAt: '2025-01-01T00:00:00Z' }, yearAgo)
  s.recordDrawer(state, 'drawer_dan_facts_2', { status: 'quarantined' }, yearAgo)
  assert.equal(s.pruneState(state, now), 1)
  assert.equal(state.drawers.drawer_dan_facts_1, undefined)
  assert.ok(state.drawers.drawer_dan_facts_2 !== undefined)

  const small = s.emptyState()
  s.recordDrawer(small, 'drawer_dan_facts_1', {}, 1_000)
  s.recordDrawer(small, 'drawer_dan_facts_2', {}, 2_000)
  s.recordDrawer(small, 'drawer_dan_facts_3', {}, 3_000)
  assert.equal(s.pruneState(small, 5_000, 2), 1)
  assert.equal(Object.keys(small.drawers).length, 2)
  assert.ok(small.drawers.drawer_dan_facts_1 === undefined)
})

test('the audit log is one JSON object per line, and never throws', (t) => {
  const { dir } = scratch(t)
  const file = join(dir, 'audit.jsonl')
  s.audit(file, { event: 'empty', room: 'projects', deleted: 3 })
  s.audit(file, { event: 'forget', drawerId: 'drawer_dan_facts_1' })
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].event, 'empty')
  assert.equal(lines[0].deleted, 3)
  assert.ok(Number.isFinite(Date.parse(lines[0].at)))
  // A directory where a file should be: the call is swallowed, the caller carries on.
  s.audit(dir, { event: 'x' })
})

test('the dream folder follows JARVIS_DREAM_DIR, then DSH_HOME, then the home folder', () => {
  assert.equal(s.dreamDir({ JARVIS_DREAM_DIR: '/srv/dream' }), '/srv/dream')
  assert.equal(s.dreamDir({ DSH_HOME: '/data/dsh' }), join('/data/dsh', 'dream'))
  assert.match(s.dreamDir({}), /\.dsh[/\\]dream$/)
  assert.equal(s.stateFile({ JARVIS_DREAM_DIR: '/srv/dream' }), join('/srv/dream', 'state.json'))
  assert.equal(s.auditFile({ JARVIS_DREAM_DIR: '/srv/dream' }), join('/srv/dream', 'audit.jsonl'))
})

test('an emptied folder leaves a private copy that is pruned after the keep time', async (t) => {
  const { dir } = scratch(t)
  const copies = join(dir, 'emptied')
  const file = s.emptiedFile(copies, 'projects', new Date('2026-12-09T13:00:00Z'))
  assert.match(file, /emptied\/projects-2026-12-09T13-00-00-000Z-[a-z0-9]+\.jsonl$/)
  assert.notEqual(s.emptiedFile(copies, 'projects', new Date('2026-12-09T13:00:00Z')), file)
  // Nothing to copy writes nothing (and does not throw).
  s.appendEmptied(file, [])
  assert.equal(existsSync(file), false)
  s.appendEmptied(file, [{ drawer_id: 'drawer_dan_projects_1', content: 'one', room: 'projects' }])
  s.appendEmptied(file, [{ drawer_id: 'drawer_dan_projects_2', content: 'two', room: 'projects' }])
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => l.content), ['one', 'two'])
  const { statSync } = await import('node:fs')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  // Not yet old: kept. Past the keep time: removed.
  assert.equal(s.pruneEmptied(copies, 30), 0)
  assert.equal(s.pruneEmptied(copies, 30, Date.now() + 31 * 24 * 60 * 60 * 1000), 1)
  assert.deepEqual(readdirSync(copies), [])
  // A missing folder is not an error.
  assert.equal(s.pruneEmptied(join(dir, 'nope'), 30), 0)
})

test('a copy that cannot be written throws, so nothing is deleted', (t) => {
  const { dir } = scratch(t)
  writeFileSync(join(dir, 'blocked'), 'a file where the folder should be')
  assert.throws(() => s.appendEmptied(join(dir, 'blocked', 'x.jsonl'), [{ drawer_id: 'drawer_dan_a_1', content: 'x' }]))
})
