// Unit tests for voice_turns: Dan reads how his spoken turns ended (numbers only) and spots cut-offs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanRecords, describeTurns, possibleCutOffs, registerVoiceTurnsTool, VOICE_TURNS_RULES } from '../src/voice-turns.ts'

const T0 = Date.UTC(2026, 11, 13, 16, 0, 0)
const rec = (at, o = {}) => ({ at, device: 'mypc', heard: true, words: 5, speechMs: 1500, quietMs: 300, detector: 'sava', why: 'turn', turn: 0.95, ...o })
const report = turns => ({ detector: 'sava', endOfTurnMs: 800, holdMs: 1600, turnThreshold: 0.9, minPauseMs: 200, holdBelow: 0.1, turns })

function tool(fetchReport) {
  let def
  registerVoiceTurnsTool({ tools: { register: d => { def = d } } }, { fetchReport })
  return def
}

test('registers voice_turns and summarises the records', async () => {
  const def = tool(async () => report([rec(T0), rec(T0 + 20_000, { why: 'pause', quietMs: 800, turn: 0.4 }), rec(T0 + 40_000, { heard: false, words: 0 })]))
  assert.equal(def.name, 'voice_turns')
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.match(out.message, /Detector: SAVA/)
  assert.match(out.message, /3 turns .* 2 heard, 1 only noise/)
  assert.match(out.message, /turn 1 .*median quiet 300 ms/)
  assert.match(out.message, /pause 1 .*median quiet 800 ms/)
  assert.match(out.message, /No possible cut-offs/)
})

test('flags a turn that began right after the one before ended', () => {
  // second turn: ended 3 s later, spoke 1.5 s + 0.3 s quiet -> began 1.2 s after the first ended
  const turns = [rec(T0), rec(T0 + 3000)]
  const cuts = possibleCutOffs(turns)
  assert.equal(cuts.length, 1)
  assert.equal(cuts[0].gapMs, 1200)
  const msg = describeTurns(report(turns))
  assert.match(msg, /Possible cut-offs .*: 1/)
  assert.match(msg, /ended by turn at P\(turn\) 0.95 after 300 ms quiet; next turn began 1200 ms later/)
})

test('a gap on another device or after noise is not a cut-off', () => {
  assert.equal(possibleCutOffs([rec(T0), rec(T0 + 3000, { device: 'phone' })]).length, 0)
  assert.equal(possibleCutOffs([rec(T0, { heard: false }), rec(T0 + 3000)]).length, 0)
  assert.equal(possibleCutOffs([rec(T0), rec(T0 + 10_000)]).length, 0)
})

test('filters by device and keeps the last N', () => {
  const turns = [rec(T0), rec(T0 + 10_000, { device: 'phone' }), rec(T0 + 20_000), rec(T0 + 30_000)]
  assert.match(describeTurns(report(turns), { device: 'phone' }), /Last 1 turns/)
  assert.match(describeTurns(report(turns), { last: 2 }), /Last 2 turns/)
  assert.match(describeTurns(report([]), {}), /No turns recorded/)
})

test('never shows words, and drops malformed records', () => {
  const clean = cleanRecords([rec(T0, { text: 'secret words' }), null, { at: 'x' }, 7])
  assert.equal(clean.length, 1)
  assert.equal('text' in clean[0], false)
  assert.doesNotMatch(describeTurns(report([rec(T0, { text: 'secret words' })])), /secret/)
})

test('a classic detector is described as classic', () => {
  assert.match(describeTurns({ ...report([]), detector: 'classic' }), /Detector: classic \(ends after 800 ms/)
})

test('a voice service that is down is reported, not thrown', async () => {
  const out = await tool(async () => { throw new Error('connect ECONNREFUSED') }).execute({})
  assert.equal(out.ok, false)
  assert.match(out.message, /Could not read .*ECONNREFUSED/)
  const odd = await tool(async () => ({ nope: 1 })).execute({})
  assert.equal(odd.ok, false)
})

test('the rule says Dan proposes and never changes settings', () => {
  assert.match(VOICE_TURNS_RULES, /voice_turns/)
  assert.match(VOICE_TURNS_RULES, /You cannot change these/)
  assert.match(VOICE_TURNS_RULES, /Never say a setting was changed/)
})
