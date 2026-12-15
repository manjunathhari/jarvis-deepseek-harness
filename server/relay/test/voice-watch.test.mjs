// Unit tests for the voice watch: the voice.turns health check, voice.turn.cutoff entries and the day's line.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { VoiceWatch, probeLine, probeOf, CUTOFF_KIND } from '../src/voice-watch.ts'
import { buildChecks, runChecks, SCOPES } from '../src/health.ts'
import { lookup } from '../src/sightglass-capabilities.ts'
import { reportMarkdown } from '../src/dream-report.ts'

const START = Date.UTC(2026, 11, 14, 0, 0, 0)
let seq = 0
const rec = (at, o = {}) => ({ seq: ++seq, at, device: 'mypc', heard: true, words: 6, speechMs: 2000, quietMs: 300, detector: 'sava', why: 'turn', turn: 0.95, ...o })
const report = (turns, o = {}) => ({ detector: 'sava', endOfTurnMs: 800, holdMs: 1600, turnThreshold: 0.9, minPauseMs: 200, holdBelow: 0.1, startedAt: START, heardSinceStart: turns.filter(t => t.heard).length, turns, ...o })

function watch() {
  const filed = []
  const w = new VoiceWatch({ now: () => START + 60_000, book: e => filed.push(...e) })
  w.take(report([])) // the first look only sets the cursor
  return { w, filed }
}

test('a turn that ends at low confidence in the plausible band files exactly one cut-off entry, numbers only', () => {
  const { w, filed } = watch()
  const turns = [rec(START + 10_000), rec(START + 30_000, { why: 'pause', turn: 0.72, quietMs: 800 }), rec(START + 60_000)]
  w.take(report(turns))
  assert.equal(filed.length, 1)
  const e = filed[0]
  assert.equal(e.kind, CUTOFF_KIND)
  assert.equal(e.severity, 'info')
  assert.equal(e.device, 'mypc')
  const d = JSON.parse(e.detail)
  assert.deepEqual({ reason: d.reason, detector: d.detector, turn: d.turn, speechMs: d.speechMs, quietMs: d.quietMs, device: d.device }, { reason: 'low-confidence', detector: 'sava', turn: 0.72, speechMs: 2000, quietMs: 800, device: 'mypc' })
  assert.equal(d.ruleVersion, '2')
  assert.doesNotMatch(JSON.stringify(e), /text|words/)
  // the same report again files nothing more
  w.take(report(turns))
  assert.equal(filed.length, 1)
})

test('a SAVA turn below the floor (0.6) files nothing', () => {
  const { w, filed } = watch()
  w.take(report([rec(START + 10_000), rec(START + 30_000, { why: 'pause', turn: 0.3 })]))
  assert.equal(filed.length, 0)
})

test('a SAVA turn the hold ran out on (why: silence) files nothing even at a plausible P(turn)', () => {
  const { w, filed } = watch()
  w.take(report([rec(START + 10_000), rec(START + 30_000, { why: 'silence', turn: 0.8, quietMs: 1600 })]))
  assert.equal(filed.length, 0)
})

test('speaking again within 1.5 s of a turn ending marks that turn, once, and not at 1.5 s or more', () => {
  const { w, filed } = watch()
  const first = rec(START + 10_000, { why: 'pause' })
  // ended 12500 after 2000 ms of audio (its closing pause included) -> began 10500, 500 ms after the first ended
  const soon = rec(START + 12_500)
  w.take(report([first, soon]))
  assert.equal(filed.length, 1)
  assert.match(filed[0].id, new RegExp(`-${first.seq}$`))
  assert.equal(JSON.parse(filed[0].detail).reason, 'spoke-again')
  assert.equal(JSON.parse(filed[0].detail).gapMs, 500)
  const later = rec(START + 30_000) // began well after: not a cut-off
  w.take(report([first, soon, later]))
  assert.equal(filed.length, 1)
})

test('a gap of exactly 1.5 s is not a cut-off (strict less-than)', () => {
  const { w, filed } = watch()
  const first = rec(START + 10_000, { why: 'pause' })
  const second = rec(START + 13_500) // began exactly 1500 ms after the first ended
  w.take(report([first, second]))
  assert.equal(filed.length, 0)
})

test('speaking again soon never marks a hold-ended SAVA turn (why: silence)', () => {
  const { w, filed } = watch()
  const first = rec(START + 10_000, { why: 'silence', turn: 0.8, quietMs: 1600 })
  const second = rec(START + 12_500) // began 500 ms after the first ended
  w.take(report([first, second]))
  assert.equal(filed.length, 0)
})

test('a gap of 1.5 s or more, another device, or only noise is not a cut-off', () => {
  const { w, filed } = watch()
  w.take(report([rec(START + 10_000), rec(START + 14_000), rec(START + 13_600, { device: 'phone' }), rec(START + 13_700, { heard: false, turn: null })]))
  assert.equal(filed.length, 0)
})

test('the first look after the relay starts files nothing; a voice restart starts the cursor again', () => {
  const filed = []
  const w = new VoiceWatch({ now: () => START, book: e => filed.push(...e) })
  w.take(report([rec(START + 1000, { turn: 0.2 })]))
  assert.equal(filed.length, 0)
  w.take(report([{ ...rec(START + 5000, { turn: 0.7 }), seq: 1 }], { startedAt: START + 4000 }))
  assert.equal(filed.length, 1)
})

test('classic mode files no low-confidence entries and does not count as a fallback', () => {
  const { w, filed } = watch()
  w.take(report([rec(START + 10_000, { detector: 'classic', why: 'pause', turn: null })], { detector: 'classic' }))
  assert.equal(filed.length, 0)
  assert.equal(w.day.classic, 0)
})

test("the day's line has all five numbers and resets once taken", () => {
  const { w } = watch()
  w.take(report([
    rec(START + 10_000, { turn: 0.95, quietMs: 250 }),
    rec(START + 30_000, { turn: 0.75, why: 'pause', quietMs: 800 }),
    rec(START + 50_000, { detector: 'classic', why: 'silence', turn: null, quietMs: 1600 }),
    rec(START + 70_000, { heard: false, turn: null }),
  ]))
  const line = w.dayLine(START + 24 * 3600_000, 'Asia/Kolkata', true)
  assert.match(line, /3 turns heard; median P\(turn\) 0\.85; 1 cut-off event; 2 fell back to classic; longest wait before Dan's turn began 1600 ms\./)
  assert.match(w.dayLine(START + 24 * 3600_000), /0 turns heard; median P\(turn\) none; 0 cut-off events/)
})

test('probe and health line: up with the live settings, down says why', () => {
  const p = probeOf(report([rec(START)], { heardSinceStart: 12 }))
  assert.equal(probeLine(p, 'UTC'), 'up; detector sava; threshold 0.90, min pause 200 ms, hold below 0.10; 12 turns heard since 00:00')
  assert.equal(probeLine({ up: false, error: 'not reachable (ECONNREFUSED)' }), 'down: not reachable (ECONNREFUSED)')
  assert.equal(probeOf({ nope: 1 }).up, false)
})

test('voice.turns is in the health list: ok when up, fail (not silent) when the service is stopped', async () => {
  assert.ok(SCOPES.includes('voice'))
  const up = await runChecks(buildChecks({ voice: { probe: async () => probeOf(report([], { heardSinceStart: 3 })), timeZone: 'UTC' } }), { scope: 'voice' })
  // voice.listening (sleep and wake, voice-listen.ts) sits beside it: skipped until a device says.
  assert.deepEqual(up.map(c => [c.id, c.status]), [['voice.turns', 'ok'], ['voice.listening', 'skipped']])
  assert.match(up[0].detail, /detector sava; threshold 0\.90/)
  const down = await runChecks(buildChecks({ voice: { probe: async () => { throw new Error('not reachable (ECONNREFUSED)') } } }), { scope: 'voice' })
  assert.equal(down[0].status, 'fail')
  assert.match(down[0].detail, /^down: not reachable \(ECONNREFUSED\)/)
  const none = await runChecks(buildChecks({}), { scope: 'voice' })
  assert.equal(none[0].status, 'skipped')
})

test('the capability manifest knows turn detection', () => {
  const [c] = lookup('turn detection')
  assert.equal(c.id, 'voice.turns')
  assert.equal(c.evidence, 'tool:voice_turns')
})

test('the dream report shows the voice line once, and older reports without it still render', () => {
  const base = {
    version: 1, generatedAt: '2026-12-13T21:30:00.000Z', timeZone: 'Asia/Kolkata', dryRun: true,
    window: { folders: 'all', conversationsSince: '2026-12-12T21:30:00.000Z', conversationsUntil: '2026-12-13T21:30:00.000Z', archiveBefore: '2026-09-13T21:30:00.000Z' },
    totals: { memories: 0, knowledge: 0, knowledgeRead: 0, conversations: 0, conversationsInWindow: 0, conversationsRead: 0 },
    counts: { scanned: 0, refiled: 0, merged: 0, promoted: 0, digests: 0, archived: 0, skipped: 0 },
    note: 'Nothing to suggest.', bound: null, stoppedBefore: null, archive: { count: 0, drawers: [] },
    refile: [], refileRejected: [], refileRejectedTotal: 0, merge: [], promote: [], digest: [], digestSkipped: [], skipped: [],
  }
  const line = 'Voice, last day: 3 turns heard; median P(turn) 0.72; 1 cut-off event; 2 fell back to classic; longest wait before Dan\'s turn began 1600 ms.'
  const md = reportMarkdown({ ...base, voice: line })
  assert.equal(md.split(line).length - 1, 1)
  assert.doesNotMatch(reportMarkdown(base), /Voice, last day/)
})

test('the closing pause is not counted twice, and a pause longer than the turn is not a wait', () => {
  const { w, filed } = watch()
  const first = rec(START + 10_000, { why: 'pause', turn: 0.95 })
  // 2000 ms of audio with a 1600 ms closing pause, ended 13800: began 11800, 1800 ms after the first
  const second = rec(START + 13_800, { quietMs: 1600 })
  // the voice service's old stale count: a "pause" of 193 s in a turn of 320 ms
  const stale = rec(START + 60_000, { speechMs: 320, quietMs: 193_840, why: 'silence' })
  w.take(report([first, second, stale]))
  assert.equal(filed.length, 0)
  assert.equal(w.day.longestWaitMs, 1600)
})
