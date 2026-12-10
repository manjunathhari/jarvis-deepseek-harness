// The report files: atomic cursor, newest-first lookup, Markdown, pruning,
// and the explanations for a bound or an unchanged digest.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as r from '../src/dream-report.ts'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dream-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function signal(over = {}) {
  return { folder: 'health', term: 'my prescription', label: 'prescription', weight: 2, kind: 'phrase', snippet: '…my prescription from the pharmacy…', ...over }
}

function fixture(overrides = {}) {
  return {
    version: 1,
    generatedAt: '2026-12-09T21:30:00.000Z',
    timeZone: 'Asia/Kolkata',
    dryRun: true,
    window: {
      folders: 'all',
      conversationsSince: '2026-12-02T21:30:00.000Z',
      conversationsUntil: '2026-12-09T21:30:00.000Z',
      archiveBefore: '2026-09-10T21:30:00.000Z',
    },
    totals: { memories: 700, knowledge: 48, knowledgeRead: 33, conversations: 652, conversationsInWindow: 30, conversationsRead: 30 },
    counts: { scanned: 63, refiled: 1, merged: 1, promoted: 1, digests: 1, archived: 1, skipped: 2 },
    note: 'Would suggest: 1 refile, 1 duplicate merged, 1 promoted, 1 folder digest, 1 archived.',
    bound: null,
    stoppedBefore: null,
    archive: { count: 1, drawers: [{ id: 'drawer_dan_conversations_old', filedAt: '2026-09-01T10:00:00Z' }] },
    refile: [{ id: 'drawer_dan_tasks_1', from: 'tasks', to: 'health', score: 4, quote: 'Pending task: my prescription…', signals: [signal(), signal({ term: 'the pharmacy', label: 'pharmacy', snippet: '…from the pharmacy…' })] }],
    refileRejected: [{ id: 'drawer_dan_tasks_2', from: 'tasks', score: 1, reason: 'only one signal', quote: '…the approved plan…', signals: [signal({ folder: 'decisions', term: 'approved', label: 'approval', weight: 1, kind: 'word', snippet: '…the approved plan…' })], ignored: [] }],
    refileRejectedTotal: 2,
    merge: [{ canonical: { id: 'drawer_dan_facts_1', room: 'facts' }, duplicates: [{ id: 'drawer_dan_facts_2', room: 'facts' }], text: 'The same sentence.' }],
    promote: [{ from: 'drawer_dan_conversations_1', to: 'health', quote: "I'm allergic to penicillin.", when: '2026-12-09', matched: 'allergy' }],
    digest: [{ room: 'health', quotes: [{ id: 'drawer_dan_health_1', quote: 'The user is allergic to penicillin.', when: '2026-12-09' }], hash: 'abc123' }],
    digestSkipped: [],
    skipped: [{ reason: 'not a typed message', count: 2 }],
    ...overrides,
  }
}

test('a missing cursor is empty; a corrupt one is moved aside', (t) => {
  const dir = scratch(t)
  const file = join(dir, 'report-state.json')
  assert.deepEqual(r.loadReportState(file), { version: 1, reported: [], digestHashes: {} })
  writeFileSync(file, '{ not json')
  const warnings = []
  const state = r.loadReportState(file, message => warnings.push(message))
  assert.deepEqual(state, { version: 1, reported: [], digestHashes: {} })
  assert.match(warnings[0], /unreadable/)
  assert.equal(existsSync(file), false)
  assert.equal(readdirSync(dir).some(name => name.startsWith('report-state.json.corrupt-')), true)
})

test('the cursor round-trips atomically and never repeats a reported key', (t) => {
  const dir = scratch(t)
  const file = join(dir, 'report-state.json')
  const state = r.emptyReportState()
  state.promotionSince = '2026-12-09T21:30:00.000Z'
  state.digestHashes.health = 'abc'
  r.markReported(state, ['one', 'two', 'one', ''])
  r.saveReportState(file, state)
  const again = r.loadReportState(file)
  assert.deepEqual(again.reported, ['one', 'two'])
  assert.equal(again.digestHashes.health, 'abc')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
})

test('a report is written as JSON and Markdown, with its window and evidence', (t) => {
  const dir = scratch(t)
  const report = fixture()
  const paths = r.writeReport(dir, report)
  assert.equal(paths.json, join(dir, 'reports', '2026-12-10-0300.json'))
  assert.equal(paths.markdown, join(dir, 'reports', '2026-12-10-0300.md'))
  assert.equal(statSync(paths.json).mode & 0o777, 0o600)
  const parsed = JSON.parse(readFileSync(paths.json, 'utf8'))
  assert.equal(parsed.dryRun, true)
  assert.deepEqual(parsed.totals, report.totals)
  const latest = r.latestReport(dir)
  assert.equal(latest?.path, paths.json)
  assert.equal(latest?.report.refile[0].score, 4)
  const markdown = readFileSync(paths.markdown, 'utf8')
  for (const needle of [
    '**Report only.**', 'Read 63 of 700 memories', 'conversations in the window',
    '## Refile suggestions', 'score 4', '## Refile — not suggested', 'only one signal',
    '## Exact duplicates', '## Promote', '## Digests', '## Archive', '→ archive',
  ]) assert.ok(markdown.includes(needle), needle)
  assert.match(markdown, /…and 1 more not listed/)
})

test('an unchanged digest says so instead of reporting a silent zero', (t) => {
  const dir = scratch(t)
  const paths = r.writeReport(dir, fixture({
    digest: [], counts: { ...fixture().counts, digests: 0 }, digestSkipped: ['health', 'facts'],
  }))
  const markdown = readFileSync(paths.markdown, 'utf8')
  assert.match(markdown, /## Digests \(0 new\)/)
  assert.match(markdown, /Unchanged since the last report: health, facts\./)
})

test('a bound before the digest stage is named, not hidden', (t) => {
  const dir = scratch(t)
  const paths = r.writeReport(dir, fixture({
    bound: '5-minute deadline', stoppedBefore: 'digest', digest: [], digestSkipped: [],
    counts: { ...fixture().counts, digests: 0 },
  }))
  const markdown = readFileSync(paths.markdown, 'utf8')
  assert.match(markdown, /Stopped at the 5-minute deadline\./)
  assert.match(markdown, /Digests were not reached before the bound\./)
})

test('older reports are pruned, JSON and Markdown together', (t) => {
  const dir = scratch(t)
  r.writeReport(dir, fixture({ generatedAt: '2026-12-08T21:30:00.000Z' }))
  r.writeReport(dir, fixture({ generatedAt: '2026-12-09T21:30:00.000Z' }))
  r.writeReport(dir, fixture({ generatedAt: '2026-12-10T21:30:00.000Z' }))
  const reports = join(dir, 'reports')
  assert.equal(readdirSync(reports).filter(name => name.endsWith('.json')).length, 3)
  assert.equal(r.pruneReports(reports, 2), 2)
  assert.deepEqual(readdirSync(reports).sort(), [
    '2026-12-10-0300.json', '2026-12-10-0300.md', '2026-12-11-0300.json', '2026-12-11-0300.md',
  ])
  assert.equal(r.pruneReports(join(dir, 'nope'), 2), 0)
  assert.equal(r.latestReport(join(dir, 'nope')), null)
})

test('the Markdown is readable even when there is nothing to do', (t) => {
  const dir = scratch(t)
  const empty = fixture({
    refile: [], refileRejected: [], refileRejectedTotal: 0, merge: [], promote: [], digest: [],
    archive: { count: 0, drawers: [] }, digestSkipped: [],
    counts: { scanned: 0, refiled: 0, merged: 0, promoted: 0, digests: 0, archived: 0, skipped: 0 },
    note: 'Nothing to suggest.', skipped: [],
  })
  const paths = r.writeReport(dir, empty)
  const markdown = readFileSync(paths.markdown, 'utf8')
  assert.match(markdown, /Nothing to do tonight\./)
  assert.match(markdown, /Report only/)
})
