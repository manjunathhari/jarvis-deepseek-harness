// Dan's own summaries and tool-result trimming (dan-compaction.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DAN_COMPACTION_CONFIG, DAN_PRUNER_CONFIG, danCompactionOn } from '../src/dan-compaction.ts'

test('on unless JARVIS_DAN_COMPACTION says off', () => {
  assert.equal(danCompactionOn({}), true)
  assert.equal(danCompactionOn({ JARVIS_DAN_COMPACTION: '1' }), true)
  for (const v of ['0', 'off', 'OFF', 'false', 'no']) assert.equal(danCompactionOn({ JARVIS_DAN_COMPACTION: v }), false, v)
})

test('summary at 25% for both DeepSeek models, the pruner fits its own threshold', () => {
  assert.deepEqual(DAN_COMPACTION_CONFIG.modelPolicies.map(p => p.model), ['deepseek-flash', 'deepseek-v4-pro'])
  for (const p of DAN_COMPACTION_CONFIG.modelPolicies) assert.equal(p.thresholdRatio, 0.25)
  // DSH rejects a pruner whose head + marker + tail does not fit under the threshold.
  assert.ok(DAN_PRUNER_CONFIG.headChars + DAN_PRUNER_CONFIG.tailChars + 64 < DAN_PRUNER_CONFIG.thresholdChars)
})
