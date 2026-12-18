// The back-fill dry run (J-46 step 1): reads the oldest conversations before the
// nightly window, in batches, and writes a loss report. It must never write
// memory, never move the nightly cursor and never touch the nightly reports.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  BACKFILL_BATCH, backfillDir, backfillSummary, detailKept, detailRecord, digestLine, extractDetails, parseExchange, runBackfillDryRun,
} from '../src/dream-backfill.ts'
import { latestReport } from '../src/dream-report.ts'

const NOW = Date.parse('2026-12-17T12:00:00+05:30')
const CURSOR = Date.parse('2026-12-16T15:03:00+05:30')
const DAY = 24 * 60 * 60 * 1000
const MIN = 60 * 1000
const READ_TOOLS = new Set(['mempalace_list_rooms', 'mempalace_list_drawers', 'mempalace_get_drawers'])

function exchange(when, kind, user, reply = 'Noted.') {
  return `${new Date(when).toISOString()} — the user ${kind}: ${user}\nDan replied: ${reply}`
}

function drawer(id, room, content, filedAt) {
  return { drawer_id: id, wing: 'dan', room, content, metadata: { wing: 'dan', room, filed_at: new Date(filedAt).toISOString() } }
}

function fakeHost(dir, drawers) {
  const calls = []
  return {
    calls, wing: 'dan', dir,
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'mempalace_list_rooms') {
        const rooms = {}
        for (const item of drawers) rooms[item.room] = (rooms[item.room] ?? 0) + 1
        return { ok: true, text: JSON.stringify({ wing: 'dan', rooms }) }
      }
      if (name === 'mempalace_list_drawers') {
        const since = args.since === undefined ? undefined : Date.parse(args.since)
        const before = args.before === undefined ? undefined : Date.parse(args.before)
        const list = drawers.filter(item => item.room === args.room).filter((item) => {
          if (since === undefined && before === undefined) return true
          const filed = Date.parse(item.metadata.filed_at)
          return (since === undefined || filed >= since) && (before === undefined || filed < before)
        })
        const offset = Number(args.offset) || 0
        const page = list.slice(offset, offset + (Number(args.limit) || 20))
        return { ok: true, text: JSON.stringify({ drawers: page.map(item => ({ drawer_id: item.drawer_id, room: item.room, metadata: item.metadata })), total: list.length }) }
      }
      if (name === 'mempalace_get_drawers') {
        const results = args.drawer_ids.map((id) => {
          const item = drawers.find(candidate => candidate.drawer_id === id)
          return item === undefined ? { drawer_id: id, error: 'not found' } : { drawer_id: id, content: item.content, room: item.room, metadata: item.metadata }
        })
        return { ok: true, text: JSON.stringify({ results }) }
      }
      throw new Error(`the dry run must not call ${name}`)
    },
  }
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dream-backfill-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A nightly cursor and one nightly report, as on the server. */
function nightlyState(dir) {
  const state = JSON.stringify({ version: 1, promotionSince: new Date(CURSOR).toISOString(), reported: ['i prefer tea in the morning'], digestHashes: { health: 'abc' } })
  writeFileSync(join(dir, 'report-state.json'), state)
  mkdirSync(join(dir, 'reports'), { recursive: true })
  writeFileSync(join(dir, 'reports', '2026-12-16-1503.json'), JSON.stringify({ version: 1, dryRun: true, note: 'nightly' }))
  return state
}

function seed() {
  const start = Date.parse('2026-12-05T10:00:00+05:30')
  const items = [
    drawer('drawer_dan_preferences_1', 'preferences', 'I prefer dark mode on every screen.', start - DAY),
    drawer('drawer_dan_conversations_a', 'conversations',
      exchange(start, 'typed', 'Please merge PR 93 and tell Spark the walk is at 6:30 pm, after the call with Priya about the budget review. The plan is in docs/plan.md, see https://example.com/x. It cost ₹450.',
        'Certainly, sir. PR 93 is merged; I will remind you at 6:30 pm.'), start),
    drawer('drawer_dan_conversations_b', 'conversations', exchange(start + MIN, 'typed', 'I prefer green tea after lunch.'), start + MIN),
    drawer('drawer_dan_conversations_c', 'conversations', exchange(start + 2 * MIN, 'said', 'I prefer coffee at night.'), start + 2 * MIN),
    drawer('drawer_dan_conversations_d', 'conversations', exchange(start + 3 * MIN, 'typed', 'I prefer dark mode on every screen.'), start + 3 * MIN),
    drawer('drawer_dan_conversations_e', 'conversations', exchange(start + 4 * MIN, 'typed', 'I prefer tea in the morning.'), start + 4 * MIN),
  ]
  // Filler: 110 more older chats, then 3 inside the nightly window.
  for (let i = 0; i < 110; i++) {
    const t = start + DAY + i * MIN
    items.push(drawer(`drawer_dan_conversations_f${String(i).padStart(3, '0')}`, 'conversations', exchange(t, i % 2 === 0 ? 'typed' : 'said', `Open the Morning Room, item ${i + 10}.`, 'Opened.'), t))
  }
  for (let i = 0; i < 3; i++) {
    const t = CURSOR + (i + 1) * MIN
    items.push(drawer(`drawer_dan_conversations_new${i}`, 'conversations', exchange(t, 'typed', 'From now on call me Manj.'), t))
  }
  return items
}

test('reads only, leaves the cursor and the nightly reports exactly as they were', async (t) => {
  const dir = scratch(t)
  const state = nightlyState(dir)
  const host = fakeHost(dir, seed())
  const result = await runBackfillDryRun(host, { now: NOW, sample: 200 })

  assert.equal(host.calls.every(call => READ_TOOLS.has(call.name)), true)
  assert.equal(readFileSync(join(dir, 'report-state.json'), 'utf8'), state)
  assert.deepEqual(readdirSync(join(dir, 'reports')).sort(), ['2026-12-16-1503.json', 'backfill'])
  assert.equal(latestReport(dir)?.report.note, 'nightly')
  assert.equal(result.json.startsWith(backfillDir(dir)), true)
  assert.equal(existsSync(result.markdown), true)
  assert.equal(result.report.dryRun, true)
  assert.match(readFileSync(result.markdown, 'utf8'), /Dry run only\.\*\* Nothing in memory was changed, the nightly cursor did not move/)
})

test('takes the oldest older conversations only, in batches, and states the coverage', async (t) => {
  const dir = scratch(t)
  nightlyState(dir)
  const host = fakeHost(dir, seed())
  const { report } = await runBackfillDryRun(host, { now: NOW, sample: 60 })
  const c = report.coverage
  assert.equal(c.conversations, 118)
  assert.equal(c.older, 115)
  assert.equal(c.read, 60)
  assert.equal(c.batches, Math.ceil(60 / BACKFILL_BATCH))
  assert.equal(c.runsToCoverAll, 2)
  assert.equal(report.entries[0].id, 'drawer_dan_conversations_a')
  assert.equal(report.entries.some(entry => entry.id.includes('new')), false)
  assert.equal(report.olderThan, new Date(CURSOR).toISOString())
  const gets = host.calls.filter(call => call.name === 'mempalace_get_drawers' && call.args.drawer_ids.some(id => id.includes('conversations')))
  assert.equal(gets.every(call => call.args.drawer_ids.length <= BACKFILL_BATCH), true)

  const all = await runBackfillDryRun(fakeHost(dir, seed()), { now: NOW, sample: 500 })
  assert.equal(all.report.coverage.read, 115)
  assert.equal(all.report.coverage.runsToCoverAll, 1)
})

test('the oldest are read even when the server lists them out of date order', async (t) => {
  const dir = scratch(t)
  nightlyState(dir)
  const { report } = await runBackfillDryRun(fakeHost(dir, seed().reverse()), { now: NOW, sample: 5 })
  assert.deepEqual(report.entries.map(entry => entry.id), [
    'drawer_dan_conversations_a', 'drawer_dan_conversations_b', 'drawer_dan_conversations_c',
    'drawer_dan_conversations_d', 'drawer_dan_conversations_e',
  ])
})

test('a from date starts the sample later but still counts every older conversation', async (t) => {
  const dir = scratch(t)
  nightlyState(dir)
  const { report } = await runBackfillDryRun(fakeHost(dir, seed()), { now: NOW, from: Date.parse('2026-12-06T00:00:00+05:30'), sample: 500 })
  assert.equal(report.coverage.older, 115)
  assert.equal(report.coverage.read, 110)
})

test('the headline can lose details while the detail record keeps them', async (t) => {
  const dir = scratch(t)
  nightlyState(dir)
  const { report, markdown } = await runBackfillDryRun(fakeHost(dir, seed()), { now: NOW, sample: 10 })
  const first = report.entries[0]
  assert.ok(first.details >= 6)
  assert.equal(first.kept, first.details)
  assert.deepEqual(first.lost, [])
  assert.ok(first.headlineKept < first.details)
  const headlineLost = first.headlineLost.map(d => d.text)
  assert.ok(headlineLost.includes('https://example.com/x') && headlineLost.includes('₹450'), headlineLost.join(', '))
  assert.equal(first.headlineLost.some(d => d.text === 'PR 93'), false)
  assert.equal(first.detailRecord.includes('https://example.com/x'), true)
  assert.equal(first.detailRecord.includes('₹450'), true)
  assert.equal(report.fidelity.record.keptPercent, 100)
  assert.ok(report.fidelity.headline.keptPercent > 0 && report.fidelity.headline.keptPercent < 100)
  assert.equal(report.fidelity.record.details, report.fidelity.record.kept + report.fidelity.record.lost)
  assert.equal(report.gate.passed, true)
  assert.equal(report.gate.critical.percent, 100)
  const text = readFileSync(markdown, 'utf8')
  assert.match(text, /## What the one-line headline would lose/)
  assert.match(text, /## Ten biggest losses/)
  assert.match(text, /## Gate/)
  assert.match(text, /The gate is structural/)
  assert.match(text, /## Detail record/)
  assert.match(text, /Every critical detail is in the record\./)
  assert.match(backfillSummary(report), /^Dry run only, nothing changed\. Read 10 of 115 older conversations/)
  assert.match(backfillSummary(report), /Gate PASSED/)
})

test('promotions follow the nightly rules: typed only, not saved, not reported before', async (t) => {
  const dir = scratch(t)
  nightlyState(dir)
  const { report } = await runBackfillDryRun(fakeHost(dir, seed()), { now: NOW, sample: 10 })
  const quotes = report.entries.flatMap(entry => entry.promote.map(item => item.quote))
  assert.deepEqual(quotes, ['I prefer green tea after lunch.'])
  const reasons = Object.fromEntries(report.promotions.skipped.map(item => [item.reason, item.count]))
  assert.equal(reasons['already saved in a folder'], 1)
  assert.equal(reasons['already reported'], 1)
  assert.ok(reasons['not a typed message'] >= 1)
})

test('identical runs give identical reports', async (t) => {
  const a = scratch(t)
  const b = scratch(t)
  nightlyState(a)
  nightlyState(b)
  const one = await runBackfillDryRun(fakeHost(a, seed()), { now: NOW, sample: 80 })
  const two = await runBackfillDryRun(fakeHost(b, seed()), { now: NOW, sample: 80 })
  assert.deepEqual(one.report, two.report)
  assert.equal(readFileSync(one.markdown, 'utf8'), readFileSync(two.markdown, 'utf8'))
})

test('no cursor yet: everything filed before now counts as older', async (t) => {
  const dir = scratch(t)
  const { report } = await runBackfillDryRun(fakeHost(dir, seed()), { now: NOW, sample: 500 })
  assert.equal(report.coverage.older, 118)
  assert.equal(existsSync(join(dir, 'report-state.json')), false)
})

test('parts of an exchange, the digest line and detail matching', () => {
  const parsed = parseExchange(exchange(Date.parse('2026-12-05T04:30:00Z'), 'said', 'Hello there', 'Good morning, sir. All is well.'))
  assert.equal(parsed.via, 'said')
  assert.equal(parsed.user, 'Hello there')
  assert.equal(digestLine(parsed, undefined, 'Asia/Kolkata'), '2026-12-05 10:00 · said · "Hello there" → Dan: Good morning, sir.')
  assert.equal(parseExchange('some legacy note').via, 'unknown')

  const details = extractDetails('Ask Priya about PR 93 on 9 Dec at 10:30 am; it is 45% done.', 'user')
  const kinds = Object.fromEntries(details.map(d => [d.text, d.kind]))
  assert.equal(kinds['Priya'], 'name')
  assert.equal(kinds['PR 93'], 'id')
  assert.equal(kinds['9 Dec'], 'date')
  assert.equal(kinds['10:30 am'], 'time')
  assert.equal(kinds['45%'], 'number')
  assert.equal(extractDetails('Remember the walk.', 'user').some(d => d.kind === 'name'), false)
  assert.equal(detailKept({ kind: 'id', text: 'PR 93', from: 'user' }, 'merge pr 93 now'), true)
})

test('generic capitalised words are not names, and names keep their context', () => {
  const details = extractDetails('Open Chrome on the PC and check the Goal for Chinese text; SKIPPED, FAILED and PDFs are not names; Admin Queue and GitHub are.', 'user')
  const names = details.filter(d => d.kind === 'name').map(d => d.text)
  for (const generic of ['PC', 'Goal', 'Chrome', 'Chinese', 'SKIPPED', 'FAILED', 'PDFs']) assert.equal(names.includes(generic), false, names.join(', '))
  assert.equal(names.includes('Admin Queue'), true)
  assert.equal(names.includes('GitHub'), true)
  for (const name of details.filter(d => d.kind === 'name')) {
    assert.ok(name.context.includes(name.text))
  }
})

test('every detail has a verbatim context, and the detail record is separate from the headline', () => {
  const parsed = parseExchange(exchange(Date.parse('2026-12-05T04:30:00Z'), 'typed',
    'Open docs/plan.md and keep PR 93 from https://example.com/x; pay ₹450 at 6:30 pm.', 'Opened it.'))
  assert.equal(parsed.via, 'typed')
  const details = extractDetails(parsed.user, 'user')
  for (const detail of details) assert.ok(detail.context.includes(detail.text), `${detail.text} not in ${detail.context}`)
  const record = detailRecord(details, parsed.via)
  assert.match(record, /\[user\] link: https:\/\/example\.com\/x/)
  assert.match(record, /\[user\] file: docs\/plan\.md/)
  assert.match(record, /\[user\] number: ₹450/)
  assert.match(record, /\[user\] id: PR 93/)
  assert.match(record, /— /)
  assert.equal(record.includes('Details (verbatim; typed):'), true)
})

test('spoken details are marked unconfirmed, never promoted', async (t) => {
  const dir = scratch(t)
  nightlyState(dir)
  const { report } = await runBackfillDryRun(fakeHost(dir, seed()), { now: NOW, sample: 10 })
  const spoken = report.entries.filter(entry => entry.via === 'said' && entry.details > 0)
  assert.ok(spoken.length > 0)
  for (const entry of spoken) {
    assert.equal(entry.promote.length, 0)
    assert.equal(entry.detailRecord.includes('(unconfirmed)'), true)
  }
})
