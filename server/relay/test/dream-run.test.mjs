// One full report against a fake palace: fixed rules, no writes, a report file,
// and a second night that does not repeat the first night's work.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runDreamReport } from '../src/dream-run.ts'
import { loadReportState } from '../src/dream-report.ts'

const NOW = Date.parse('2026-12-10T03:00:00+05:30') // 2026-12-09T21:30Z
const DAY = 24 * 60 * 60 * 1000
const READ_TOOLS = new Set(['mempalace_list_rooms', 'mempalace_list_drawers', 'mempalace_get_drawers'])

function exchange(when, kind, text) {
  return `${new Date(when).toISOString()} — the user ${kind}: ${text}\nDan replied: Noted.`
}

function drawer(id, room, content, filedAt) {
  return {
    drawer_id: id,
    wing: 'dan',
    room,
    content,
    metadata: { wing: 'dan', room, filed_at: new Date(filedAt).toISOString() },
  }
}

function seed() {
  return [
    drawer('drawer_dan_facts_1', 'facts', "The user's favourite tea is masala chai.", NOW - 3 * DAY),
    drawer('drawer_dan_facts_2', 'facts', "The user's favourite tea is masala chai.", NOW - 2 * DAY),
    drawer('drawer_dan_health_1', 'health', 'The user is allergic to penicillin.', NOW - 2 * DAY),
    drawer('drawer_dan_health_2', 'health', "The user's blood group is O positive.", NOW - 2 * DAY),
    drawer('drawer_dan_tasks_1', 'tasks', 'Pending task: renew the passport before March.', NOW - 3 * DAY),
    drawer('drawer_dan_conversations_1', 'conversations', exchange(NOW - 3_600_000, 'typed', "I'm allergic to penicillin."), NOW - 3_600_000),
    drawer('drawer_dan_conversations_2', 'conversations', exchange(NOW - 3_500_000, 'typed', 'My sister is allergic to peanuts.'), NOW - 3_500_000),
    drawer('drawer_dan_conversations_3', 'conversations', exchange(NOW - 3_400_000, 'said', 'I prefer green tea.'), NOW - 3_400_000),
    drawer('drawer_dan_conversations_4', 'conversations', exchange(NOW - 3_300_000, 'typed', 'The sky is blue.'), NOW - 3_300_000),
    drawer('drawer_dan_conversations_old', 'conversations', exchange(NOW - 100 * DAY, 'typed', 'Old chat about the garden.'), NOW - 100 * DAY),
  ]
}

function fakeHost(dir, drawers) {
  const calls = []
  return {
    calls,
    wing: 'dan',
    dir,
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'mempalace_list_rooms') {
        const rooms = {}
        for (const item of drawers) rooms[item.room] = (rooms[item.room] ?? 0) + 1
        return { ok: true, text: JSON.stringify({ wing: 'dan', rooms }) }
      }
      if (name === 'mempalace_list_drawers') {
        const list = drawers.filter(item => item.room === args.room)
        const offset = Number(args.offset) || 0
        const limit = Number(args.limit) || 20
        const page = list.slice(offset, offset + limit)
        return {
          ok: true,
          text: JSON.stringify({
            drawers: page.map(item => ({ drawer_id: item.drawer_id, room: item.room, metadata: item.metadata })),
            total: list.length, count: page.length, offset,
          }),
        }
      }
      if (name === 'mempalace_get_drawers') {
        const results = args.drawer_ids.map((id) => {
          const item = drawers.find(candidate => candidate.drawer_id === id)
          return item === undefined
            ? { drawer_id: id, error: 'not found' }
            : { drawer_id: id, content: item.content, room: item.room, metadata: item.metadata }
        })
        return { ok: true, text: JSON.stringify({ results, count: results.length, errors: 0 }) }
      }
      throw new Error(`the report must not call ${name}`)
    },
  }
}

test('a night reports refiles, exact duplicates, promotions, digests and archive — and writes no memory', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dream-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = fakeHost(dir, seed())
  const result = await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })
  const report = result.report

  assert.equal(report.dryRun, true)
  assert.equal(report.truncated, false)
  assert.deepEqual(report.counts, { scanned: 9, refiled: 1, merged: 1, promoted: 1, digests: 1, archived: 1, skipped: 1 })
  assert.equal(report.note, 'Would have: 1 refiled, 1 duplicate merged, 1 promoted, 1 folder digest, 1 archived.')

  // Only the copy the merge keeps is refiled; the copy it sets aside is not.
  assert.deepEqual(report.refile.map(item => item.id), ['drawer_dan_facts_1'])
  assert.deepEqual(report.refile.map(item => item.to), ['preferences'])
  assert.equal(report.merge.length, 1)
  assert.equal(report.merge[0].canonical.id, 'drawer_dan_facts_1')
  assert.deepEqual(report.merge[0].duplicates.map(item => item.id), ['drawer_dan_facts_2'])

  assert.equal(report.promote.length, 1)
  assert.equal(report.promote[0].to, 'health')
  assert.equal(report.promote[0].from, 'drawer_dan_conversations_1')
  assert.equal(report.promote[0].quote, "I'm allergic to penicillin.")
  // facts holds one memory once its copy is set aside, so only health gets a digest.
  assert.deepEqual(report.digest.map(item => item.room).sort(), ['health'])
  assert.equal(report.archive.count, 1)
  assert.equal(report.archive.drawers[0].id, 'drawer_dan_conversations_old')
  assert.equal(report.skipped.find(item => item.reason === 'not a typed message')?.count, 1)

  // Nothing but reads reached the palace.
  assert.equal(host.calls.every(call => READ_TOOLS.has(call.name)), true)
  assert.equal(host.calls.some(call => call.name === 'mempalace_add_drawer' || call.name === 'mempalace_delete_drawers'), false)

  // The report is on disk, and the cursor has moved.
  assert.equal(result.json, join(dir, 'reports', '2026-12-10-0300.json'))
  assert.equal(existsSync(result.markdown), true)
  assert.match(readFileSync(result.markdown, 'utf8'), /Report only/)
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(NOW).toISOString())
  assert.deepEqual(state.reported, ["i'm allergic to penicillin"])
  assert.ok(state.digestHashes.health !== undefined)
  assert.equal(state.digestHashes.facts, undefined)
})

test('a second night does not repeat promotions or unchanged digests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dream-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = fakeHost(dir, seed())
  await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })
  const second = await runDreamReport(host, { now: NOW + 60_000, timeZone: 'Asia/Kolkata' })
  const report = second.report

  assert.equal(report.promote.length, 0)
  assert.equal(report.digest.length, 0)
  assert.equal(report.refile.length, 1)
  assert.equal(report.merge.length, 1)
  assert.equal(report.archive.count, 1)
  assert.equal(report.counts.scanned, 5)
  assert.equal(report.note, 'Would have: 1 refiled, 1 duplicate merged, 1 archived.')
  // The first night's report is kept, not overwritten.
  assert.equal(existsSync(join(dir, 'reports', '2026-12-10-0300.json')), true)
  assert.equal(existsSync(join(dir, 'reports', '2026-12-10-0301.json')), true)
})

test('a report throws when a read fails, so the scheduler records a failure and nothing advances', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dream-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = {
    wing: 'dan', dir,
    async call() { return { ok: false, text: 'memory server answered 500' } },
  }
  await assert.rejects(runDreamReport(host, { now: NOW }), /memory server answered 500/)
  assert.equal(existsSync(join(dir, 'report-state.json')), false)
})

test('words the user asked Dan to remember are not promoted again from the same turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dream-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const turn = NOW - 2 * 3_600_000
  const host = fakeHost(dir, [
    // remember saved it in Dan's words a few seconds before the exchange was filed.
    drawer('drawer_dan_home_1', 'home', 'The gardener comes on Wednesdays.', turn - 5_000),
    drawer('drawer_dan_conversations_1', 'conversations', exchange(turn, 'typed', 'Remember that the gardener comes on Wednesdays.'), turn),
    // A separate turn with no save is still promoted.
    drawer('drawer_dan_conversations_2', 'conversations', exchange(NOW - 3_600_000, 'typed', 'I prefer green tea after lunch.'), NOW - 3_600_000),
  ])
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.deepEqual(report.promote.map(item => item.quote), ['I prefer green tea after lunch.'])
  assert.equal(report.skipped.find(item => item.reason === 'saved by remember in the same turn')?.count, 1)
})
