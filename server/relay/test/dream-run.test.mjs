// One full report against a fake palace: evidence-based refile suggestions,
// rejected candidates with reasons, no writes, a deterministic second run, and
// a bound that names the stage it stopped before.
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
    drawer('drawer_dan_tasks_1', 'tasks',
      'Pending task: collect my prescription from the pharmacy; the doctor said to take the tablets daily.', NOW - 3 * DAY),
    drawer('drawer_dan_tasks_2', 'tasks',
      'Note for a later Alfred job (9 Dec 2026): in j13 he changed server/test/morning-live.mjs beyond the '
      + 'approved plan, treating remote 5xx (503) replies from Google News and YouTube as a pass with a note.', NOW - 3 * DAY),
    drawer('drawer_dan_tasks_3', 'tasks',
      'Pending task: when the PC is back online, save the drafted logs/decisions.md and logs/tasks.md, '
      + 'and check the condition of the backup drive.', NOW - 3 * DAY),
    drawer('drawer_dan_conversations_1', 'conversations', exchange(NOW - 3_600_000, 'typed', "I'm allergic to penicillin."), NOW - 3_600_000),
    drawer('drawer_dan_conversations_2', 'conversations', exchange(NOW - 3_500_000, 'typed', 'My sister is allergic to peanuts.'), NOW - 3_500_000),
    drawer('drawer_dan_conversations_3', 'conversations', exchange(NOW - 3_400_000, 'said', 'I prefer green tea.'), NOW - 3_400_000),
    drawer('drawer_dan_conversations_4', 'conversations', exchange(NOW - 3_300_000, 'typed', 'The sky is blue.'), NOW - 3_300_000),
    drawer('drawer_dan_conversations_old', 'conversations', exchange(NOW - 100 * DAY, 'typed', 'Old chat about the garden.'), NOW - 100 * DAY),
  ]
}

function fakeHost(dir, drawers, options = {}) {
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
        // Like MemPalace 3.12: insertion order, since inclusive, before exclusive,
        // a drawer without filed_at dropped while a bound is set, then paged.
        const since = args.since === undefined || options.ignoreFilter ? undefined : Date.parse(args.since)
        const before = args.before === undefined || options.ignoreFilter ? undefined : Date.parse(args.before)
        const list = drawers.filter(item => item.room === args.room).filter((item) => {
          if (since === undefined && before === undefined) return true
          const filed = Date.parse(item.metadata.filed_at ?? '')
          if (!Number.isFinite(filed)) return false
          return (since === undefined || filed >= since) && (before === undefined || filed < before)
        })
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
          return item === undefined || options.failIds?.has(id)
            ? { drawer_id: id, error: 'not found' }
            : { drawer_id: id, content: item.content, room: item.room, metadata: item.metadata }
        })
        return { ok: true, text: JSON.stringify({ results, count: results.length, errors: 0 }) }
      }
      throw new Error(`the report must not call ${name}`)
    },
  }
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dream-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a night suggests only evidence-backed refiles and explains the two bad ones', async (t) => {
  const dir = scratch(t)
  const host = fakeHost(dir, seed())
  const result = await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })
  const report = result.report

  assert.equal(report.dryRun, true)
  assert.equal(report.bound, null)
  assert.equal(report.stoppedBefore, null)
  assert.deepEqual(report.counts, { scanned: 11, refiled: 2, merged: 1, promoted: 1, digests: 2, archived: 1, skipped: 1 })
  assert.equal(report.note, 'Would suggest: 2 refiles, 1 duplicate merged, 1 promoted, 2 folder digests, 1 archived.')

  // Merge runs first: the copy it sets aside (facts_2) is not also refiled.
  assert.deepEqual(report.refile.map(item => item.id), ['drawer_dan_facts_1', 'drawer_dan_tasks_1'])
  assert.deepEqual(report.refile.map(item => item.to), ['preferences', 'health'])
  assert.ok(report.refile[1].score >= 4)
  assert.ok(report.refile[1].signals.some(signal => signal.term === 'my prescription'))

  assert.equal(report.refileRejectedTotal, 2)
  const rejected = report.refileRejected.map(item => item.id)
  assert.deepEqual(rejected, ['drawer_dan_tasks_2', 'drawer_dan_tasks_3'])
  const alfred = report.refileRejected.find(item => item.id === 'drawer_dan_tasks_2')
  assert.match(alfred.reason, /only one signal/)
  assert.deepEqual(alfred.signals.map(signal => signal.term), ['approved'])
  const files = report.refileRejected.find(item => item.id === 'drawer_dan_tasks_3')
  assert.match(files.reason, /no counted evidence/)
  assert.ok(files.ignored.some(signal => signal.term === 'decisions'))
  assert.ok(files.ignored.some(signal => signal.term === 'condition'))

  assert.equal(report.merge.length, 1)
  assert.equal(report.merge[0].canonical.id, 'drawer_dan_facts_1')
  assert.equal(report.promote.length, 1)
  assert.equal(report.promote[0].to, 'health')
  // facts holds one memory once its copy is set aside, so it gets no digest.
  assert.deepEqual(report.digest.map(item => item.room), ['health', 'tasks'])
  assert.equal(report.archive.count, 1)
  assert.equal(report.skipped.find(item => item.reason === 'not a typed message')?.count, 1)

  // The window and the totals are stated, not implied.
  assert.equal(report.totals.memories, 12)
  assert.equal(report.totals.knowledge, 7)
  assert.equal(report.totals.knowledgeRead, 7)
  assert.equal(report.totals.conversations, 5)
  assert.equal(report.totals.conversationsInWindow, 4)
  assert.equal(report.totals.conversationsRead, 4)
  assert.equal(report.window.conversationsSince, new Date(NOW - 7 * DAY).toISOString())

  assert.equal(host.calls.every(call => READ_TOOLS.has(call.name)), true)
  assert.equal(host.calls.some(call => call.name === 'mempalace_add_drawer' || call.name === 'mempalace_delete_drawers'), false)

  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(NOW).toISOString())
  assert.equal(existsSync(result.markdown), true)
  const markdown = readFileSync(result.markdown, 'utf8')
  assert.match(markdown, /Read 11 of 12 memories/)
  assert.match(markdown, /Refile — not suggested/)
  assert.match(markdown, /only one signal/)
})

test('a second night does not repeat promotions or unchanged digests, and says why', async (t) => {
  const dir = scratch(t)
  const host = fakeHost(dir, seed())
  await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })
  const second = await runDreamReport(host, { now: NOW + 60_000, timeZone: 'Asia/Kolkata' })
  const report = second.report

  assert.equal(report.promote.length, 0)
  assert.equal(report.digest.length, 0)
  assert.deepEqual(report.digestSkipped, ['health', 'tasks'])
  assert.equal(report.refile.length, 2)
  assert.equal(report.refileRejectedTotal, 2)
  assert.equal(report.merge.length, 1)
  assert.equal(report.archive.count, 1)
  assert.equal(report.totals.conversationsInWindow, 0)
  assert.equal(report.counts.scanned, 7)
  assert.equal(report.note, 'Would suggest: 2 refiles, 1 duplicate merged, 1 archived.')
  const markdown = readFileSync(second.markdown, 'utf8')
  assert.match(markdown, /Unchanged since the last report: health, tasks\./)
})

test('identical runs over the same memories produce identical reports', async (t) => {
  const first = scratch(t)
  const secondDir = scratch(t)
  const a = await runDreamReport(fakeHost(first, seed()), { now: NOW, timeZone: 'Asia/Kolkata' })
  const b = await runDreamReport(fakeHost(secondDir, seed()), { now: NOW, timeZone: 'Asia/Kolkata' })
  const withoutPaths = report => JSON.parse(JSON.stringify(report))
  assert.deepEqual(withoutPaths(a.report), withoutPaths(b.report))
  assert.equal(readFileSync(a.markdown, 'utf8'), readFileSync(b.markdown, 'utf8'))
})

test('a deadline before the digest stage is named in the report', async (t) => {
  const dir = scratch(t)
  const host = fakeHost(dir, seed())
  const result = await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata', deadlineMs: -1 })
  const report = result.report
  assert.match(report.bound, /deadline/)
  assert.equal(report.stoppedBefore, 'digest')
  assert.equal(report.digest.length, 0)
  const markdown = readFileSync(result.markdown, 'utf8')
  assert.match(markdown, /Stopped at the 5-minute deadline\./)
  assert.match(markdown, /Digests were not reached before the bound\./)
  // No chat was looked at, so the window starts at the first one next night.
  assert.equal(loadReportState(join(dir, 'report-state.json')).promotionSince, new Date(NOW - 3_600_000).toISOString())
})

test('a report throws when a read fails, so the scheduler records a failure and nothing advances', async (t) => {
  const dir = scratch(t)
  const host = {
    wing: 'dan', dir,
    async call() { return { ok: false, text: 'memory server answered 500' } },
  }
  await assert.rejects(runDreamReport(host, { now: NOW }), /memory server answered 500/)
  assert.equal(existsSync(join(dir, 'report-state.json')), false)
})

test('words the user asked Dan to remember are not promoted again from the same turn', async (t) => {
  const dir = scratch(t)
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

test('the newest chats are read even when over a thousand older ones were filed first', async (t) => {
  const dir = scratch(t)
  const older = []
  for (let index = 0; index < 1_200; index++) {
    const when = NOW - 10 * DAY + index * 1_000
    older.push(drawer(`drawer_dan_conversations_o${String(index).padStart(4, '0')}`, 'conversations',
      exchange(when, 'typed', `Older chat number ${index}.`), when))
  }
  const recent = drawer('drawer_dan_conversations_new', 'conversations',
    exchange(NOW - 3_600_000, 'typed', 'I prefer green tea after lunch.'), NOW - 3_600_000)
  const host = fakeHost(dir, [...older, recent])
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.equal(report.bound, null)
  assert.equal(report.totals.conversations, 1_201)
  assert.equal(report.totals.conversationsInWindow, 1)
  assert.equal(report.totals.conversationsRead, 1)
  assert.deepEqual(report.promote.map(item => item.quote), ['I prefer green tea after lunch.'])
  const lists = host.calls.filter(call => call.name === 'mempalace_list_drawers' && call.args.room === 'conversations')
  assert.ok(lists.every(call => call.args.since !== undefined || call.args.before !== undefined))
})

function chats(count, start, step, kind, text) {
  const list = []
  for (let index = 0; index < count; index++) {
    const when = typeof step === 'function' ? step(index) : start + index * step
    list.push(drawer(`drawer_dan_conversations_c${String(index).padStart(3, '0')}`, 'conversations',
      exchange(when, kind, text(index)), when))
  }
  return list
}

test('a window over the listing cap moves the cursor only to the last chat read', async (t) => {
  const dir = scratch(t)
  const first = NOW - 20 * 3_600_000
  const host = fakeHost(dir, chats(310, first, 60_000, 'said', index => `Spoken line ${index}.`))
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.match(report.bound, /promotion cap \(300 of 310 conversations in the window\)/)
  assert.equal(report.totals.conversationsInWindow, 310)
  assert.equal(report.totals.conversationsRead, 300)
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(first + 299 * 60_000).toISOString())
  assert.deepEqual(state.doneAtCursor, ['drawer_dan_conversations_c299'])

  const next = (await runDreamReport(host, { now: NOW + DAY, timeZone: 'Asia/Kolkata' })).report
  assert.equal(next.bound, null)
  assert.equal(next.totals.conversationsInWindow, 10)
  assert.equal(next.totals.conversationsRead, 10)
})

test('a capped window reads its oldest chats even when the server lists them out of date order', async (t) => {
  // MemPalace pages by drawer id, which is not filing order. Listed newest
  // first here: a capped page would hold the newest 300 and skip the oldest 10.
  const dir = scratch(t)
  const first = NOW - 20 * 3_600_000
  const host = fakeHost(dir, chats(310, first, 60_000, 'said', index => `Spoken line ${index}.`).reverse())
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.equal(report.totals.conversationsRead, 300)
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(first + 299 * 60_000).toISOString())
  const next = (await runDreamReport(host, { now: NOW + DAY, timeZone: 'Asia/Kolkata' })).report
  assert.equal(next.totals.conversationsRead, 10)
  assert.equal(next.window.conversationsSince, new Date(first + 299 * 60_000).toISOString())
})

test('the 50-promotion cap leaves the unread chats for the next night', async (t) => {
  const dir = scratch(t)
  const first = NOW - 20 * 3_600_000
  const host = fakeHost(dir, chats(60, first, 60_000, 'typed', index => `I prefer tea number ${index}.`))
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.equal(report.promote.length, 50)
  assert.match(report.bound, /promotion cap \(50\)/)
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(first + 50 * 60_000).toISOString())

  const next = (await runDreamReport(host, { now: NOW + DAY, timeZone: 'Asia/Kolkata' })).report
  assert.equal(next.bound, null)
  assert.deepEqual(next.promote.map(item => item.quote), Array.from({ length: 10 }, (_, i) => `I prefer tea number ${50 + i}.`))
})

test('chats filed in the same millisecond are neither skipped nor read twice', async (t) => {
  const dir = scratch(t)
  const first = NOW - 20 * 3_600_000
  // Chats 48 to 51 share one timestamp; the cap of 50 cuts inside that group.
  const host = fakeHost(dir, chats(52, first, index => first + Math.min(index, 48) * 60_000, 'typed', index => `I prefer tea number ${index}.`))
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.equal(report.promote.length, 50)
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(first + 48 * 60_000).toISOString())
  assert.deepEqual(state.doneAtCursor, ['drawer_dan_conversations_c048', 'drawer_dan_conversations_c049'])

  const next = (await runDreamReport(host, { now: NOW + DAY, timeZone: 'Asia/Kolkata' })).report
  assert.deepEqual(next.promote.map(item => item.quote), ['I prefer tea number 50.', 'I prefer tea number 51.'])
  assert.equal(next.totals.conversationsRead, 2)
})

test('a memory server that ignores the date filter leaves the cursor where it was', async (t) => {
  const dir = scratch(t)
  const host = fakeHost(dir, seed(), { ignoreFilter: true })
  const report = (await runDreamReport(host, { now: NOW, timeZone: 'Asia/Kolkata' })).report
  assert.match(report.bound, /ignored the date filter/)
  assert.equal(report.totals.conversationsRead, 0)
  assert.equal(report.promote.length, 0)
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(NOW - 7 * DAY).toISOString())
})

test('a chat that cannot be read holds the cursor, and is passed over after three nights', async (t) => {
  const dir = scratch(t)
  const first = NOW - 20 * 3_600_000
  const list = chats(3, first, 60_000, 'typed', index => `I prefer tea number ${index}.`)
  const host = fakeHost(dir, list, { failIds: new Set(['drawer_dan_conversations_c001']) })
  for (let night = 0; night < 2; night++) {
    await runDreamReport(host, { now: NOW + night * DAY, timeZone: 'Asia/Kolkata' })
    const state = loadReportState(join(dir, 'report-state.json'))
    assert.equal(state.promotionSince, new Date(first + 60_000).toISOString())
    assert.equal(state.readFailures.drawer_dan_conversations_c001, night + 1)
  }
  const third = (await runDreamReport(host, { now: NOW + 2 * DAY, timeZone: 'Asia/Kolkata' })).report
  assert.ok(third.skipped.some(item => /passed over/.test(item.reason)))
  const state = loadReportState(join(dir, 'report-state.json'))
  assert.equal(state.promotionSince, new Date(NOW + 2 * DAY).toISOString())
  assert.equal(state.readFailures, undefined)
})
