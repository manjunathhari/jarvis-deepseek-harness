// Unit tests for the Quality loop's shared switch (src/quality-loop.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { qualityLoop, qualityLoopLine } from '../src/quality-loop.ts'

const all = { verify: true, eval: true, adversary: true, apprentice: true, missions: true }

test('nothing set: every module is on, as before', () => {
  assert.deepEqual(qualityLoop({}), all)
})

test('JARVIS_QUALITY_LOOP=0 turns all five off, whatever the module switches say', () => {
  assert.deepEqual(qualityLoop({ JARVIS_QUALITY_LOOP: '0', JARVIS_VERIFY: '1' }),
    { verify: false, eval: false, adversary: false, apprentice: false, missions: false })
})

test('each module keeps its own switch, and adversary needs the eval', () => {
  assert.deepEqual(qualityLoop({ JARVIS_MISSIONS: '0' }), { ...all, missions: false })
  assert.deepEqual(qualityLoop({ JARVIS_VERIFY: '0' }), { ...all, verify: false })
  assert.deepEqual(qualityLoop({ JARVIS_APPRENTICE: '0' }), { ...all, apprentice: false })
  assert.deepEqual(qualityLoop({ JARVIS_ADVERSARY: '0' }), { ...all, adversary: false })
  assert.deepEqual(qualityLoop({ JARVIS_EVAL: '0' }), { ...all, eval: false, adversary: false })
  assert.deepEqual(qualityLoop({ JARVIS_QUALITY_LOOP: '1' }), all)
})

test('the startup line names the loop and each module', () => {
  assert.equal(qualityLoopLine({ ...all, missions: false }),
    'jarvis-relay: Quality loop: verify on, eval on, adversary on, apprentice on, missions off')
})
