// Unit tests for Dan's performance numbers (docs/performance.md).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { change, registerPerformanceTool, report, summarise } from '../src/performance.ts'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 8, 12)
const turn = (t, first, over = {}) => ({ t, kind: 'turn', device: 'pc', via: 'voice', firstTextMs: first, totalMs: first * 3, status: 'completed', ...over })
const tool = (t, name, ms, ok = true) => ({ t, kind: 'tool', name, ok, ms })

test('counts turns, first word and tools for the period only, user turns only', () => {
  const events = [
    turn(NOW - 1_000, 800), turn(NOW - 2_000, 1_200), turn(NOW - 3_000, 3_000, { device: 'phone', status: 'failed' }),
    turn(NOW - 4_000, 500, { origin: 'jeeves' }),
    turn(NOW - 10 * DAY, 9_000),
    tool(NOW - 1_000, 'lookout_search', 400), tool(NOW - 1_000, 'lookout_search', 600, false), tool(NOW - 1_000, 'browse_open', 3_000),
  ]
  const p = summarise(events, NOW - 7 * DAY, NOW + 1)
  assert.equal(p.turns, 3)
  assert.equal(p.failedTurns, 1)
  assert.equal(p.firstP50, 1_200)
  assert.equal(p.firstP95, 3_000)
  assert.equal(p.toolCalls, 3)
  assert.equal(p.toolFailures, 1)
  assert.deepEqual(p.byDevice.map(d => [d.device, d.turns]), [['pc', 2], ['phone', 1]])
  assert.equal(p.tools[0].name, 'browse_open')
  assert.equal(summarise(events, NOW - 14 * DAY, NOW - 7 * DAY).turns, 1)
})

test('compares with the period before in plain words', () => {
  assert.equal(change(110, 100), 'up 10%')
  assert.equal(change(90, 100), 'down 10%')
  assert.equal(change(102, 100), 'the same')
  assert.equal(change(5, 0), 'new')
  const now = summarise([turn(NOW, 2_500), tool(NOW, 'a', 1, false), tool(NOW, 'a', 2)], 0, NOW + 1)
  const text = report(now, summarise([], 0, 1), 7)
  assert.match(text, /over the 2\.0 s budget/)
  assert.match(text, /Tools that failed: a 1\/2/)
  assert.match(text, /Nothing to compare/)
  assert.doesNotMatch(report(now, now, 7, 'device'), /Tools that failed/)
})

test('the tool reads twice the period and answers when there is nothing', async () => {
  const tools = new Map()
  const ctx = { tools: { register: t => tools.set(t.name, t) } }
  let asked
  const events = [turn(NOW - 1.5 * DAY, 900), turn(NOW - 8 * DAY, 1_800)]
  registerPerformanceTool(ctx, hours => { asked = hours; return events.map((event, i) => ({ ref: `log:x#${i}`, event })) }, () => NOW)
  const r = await tools.get('performance').execute({ days: 7 }, {})
  assert.equal(asked, 7 * 2 * 24)
  assert.match(r.message, /Turns: 1 .*the same/)
  assert.match(r.message, /Before: 1 turns/)
  const empty = await tools.get('performance').execute({ days: 1 }, {})
  assert.match(empty.message, /Nothing in the last 1 day/)
  const clamp = await tools.get('performance').execute({ days: 999 }, {})
  assert.equal(asked, 30 * 2 * 24)
  void clamp
})

test('a tool line without a time does not spoil the numbers, and the reply says user turns only', () => {
  const p = summarise([tool(NOW, 'x', 100), { t: NOW, kind: 'tool', name: 'x', ok: true }, turn(NOW, 900)], 0, NOW + 1)
  assert.equal(p.tools[0].p95, 100)
  assert.equal(p.tools[0].average, 100)
  assert.equal(p.tools[0].calls, 2)
  assert.match(report(p, p, 7), /your own requests only/)
  assert.doesNotMatch(report(p, p, 7), /NaN/)
})

test('about conversation: live size, summary point, last summary, sizes and waits from the log', async () => {
  const tools = new Map()
  const ctx = { tools: { register: t => tools.set(t.name, t) } }
  const events = [
    turn(NOW - 3_600_000, 900, { ctxTokens: 240_000 }),
    turn(NOW - 1_800_000, 900, { ctxTokens: 262_500, compactMs: 41_000 }),
    turn(NOW - 600_000, 900, { ctxTokens: 61_000 }),
    turn(NOW - 300_000, 900, { origin: 'helper', ctxTokens: 63_000 }),
  ]
  const live = { session: 'jarvis-main-11', tokens: 64_200, summaryAt: 262_144, resetAt: 400_000, summariserOn: true, lastSummary: { at: NOW - 1_790_000, ms: 41_000, ok: true, tokens: 205_000 } }
  registerPerformanceTool(ctx, () => events.map((event, i) => ({ ref: `log:x#${i}`, event })), () => NOW, { conversation: async () => live, zone: () => 'Asia/Kolkata' })
  const r = await tools.get('performance').execute({ about: 'conversation', days: 1 }, {})
  assert.equal(r.ok, true)
  assert.match(r.message, /Conversation jarvis-main-11: ~64k tokens now \(summary at ~262k, fresh conversation at 400k\)/)
  assert.match(r.message, /Last summary since the relay started: 8 Dec, 17:00, done in 41\.0 s, folded ~205k tokens/)
  // Dan's conversation carries helper turns too, so they count here.
  assert.match(r.message, /last 4 turns .*~240k.*~263k.*~61k.*~63k/)
  assert.match(r.message, /waited on a summary in this period: 1; the last at 8 Dec, 17:00 \(41\.0 s, from ~263k tokens\)/)
  assert.match(r.message, /Times in Asia\/Kolkata/)
  assert.doesNotMatch(r.message, /First word/)
})

test('about conversation: summariser off, nothing measured, nothing on record', async () => {
  const tools = new Map()
  const ctx = { tools: { register: t => tools.set(t.name, t) } }
  registerPerformanceTool(ctx, () => [], () => NOW, { conversation: () => ({ session: 'jarvis-main-2', summariserOn: false, resetAt: 0 }) })
  const r = await tools.get('performance').execute({ about: 'conversation' }, {})
  assert.match(r.message, /Conversation jarvis-main-2: size not measured \(summariser OFF, fresh-conversation reset off\)/)
  assert.match(r.message, /No summary since the relay started/)
  assert.match(r.message, /Times in UTC/)
  // No relay hook at all (tests, or the brain not started): still an answer.
  const bare = new Map()
  registerPerformanceTool({ tools: { register: t => bare.set(t.name, t) } }, () => [], () => NOW)
  assert.match((await bare.get('performance').execute({ about: 'conversation' }, {})).message, /No conversation size on record yet/)
})
