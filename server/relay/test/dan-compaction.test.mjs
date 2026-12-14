// Dan's own summaries and tool-result trimming (dan-compaction.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { DAN_COMPACTION_CONFIG, DAN_PRUNER_CONFIG, danCompactionOn, mountDanCompaction } from '../src/dan-compaction.ts'

test('on unless JARVIS_DAN_COMPACTION says off', () => {
  assert.equal(danCompactionOn({}), true)
  assert.equal(danCompactionOn({ JARVIS_DAN_COMPACTION: '1' }), true)
  for (const v of ['0', 'off', 'OFF', 'false', 'no']) assert.equal(danCompactionOn({ JARVIS_DAN_COMPACTION: v }), false, v)
})

test('summary at 25% for both DeepSeek models, retain scales, summary capped, the pruner fits', () => {
  assert.deepEqual(DAN_COMPACTION_CONFIG.modelPolicies.map(p => p.model), ['deepseek-flash', 'deepseek-v4-pro'])
  for (const p of DAN_COMPACTION_CONFIG.modelPolicies) {
    assert.equal(p.thresholdRatio, 0.25)
    // A ratio, not a fixed count: on a small window a fixed 48k would be over the threshold and throw.
    assert.ok(p.retainRatio > 0 && p.retainRatio < p.thresholdRatio)
    assert.equal('retainTokens' in p, false)
    assert.equal(p.maxTokens, 8192)
  }
  // DSH rejects a pruner whose head + marker + tail does not fit under the threshold.
  assert.ok(DAN_PRUNER_CONFIG.headChars + DAN_PRUNER_CONFIG.tailChars + 64 < DAN_PRUNER_CONFIG.thresholdChars)
})

/** A cordis app with the three services the engine waits for (stubs: no check ever measures). */
async function app() {
  const root = new Context()
  for (const name of ['llm', 'tokenMeter', 'sessions']) { root.provide(name); root.set(name, {}) }
  await new Promise(resolve => setTimeout(resolve, 10))
  return root
}

/** A stand-in agent with no request yet, so the engine's check returns at once. */
const agentLike = () => ({ session: { requestHeader: () => undefined, surface: { replaceGeneration: 0 } } })

/** Fire agent/pre-step for one agent the way DSH's loop does (scoped carrier). */
async function preStep(root, agent) {
  const carrier = scopeTarget(agent, agent)
  return await root.waterfall(carrier, 'agent/pre-step', { agent, signal: new AbortController().signal, messages: [], step: 1 }, async () => ({ kind: 'continue', messages: [] }))
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

test('mounted in one agent\'s scope: it checks that agent only, sees its own pruner, leaves the host alone', async () => {
  const root = await app()
  const dan = agentLike()
  const other = agentLike()
  const danScope = createScope(root, dan)
  createScope(root, other)
  const checked = []
  const scoped = mountDanCompaction(danScope.ctx, { checking: trigger => checked.push(trigger) })
  await tick()
  // Both services exist inside Dan's scope, and only there.
  assert.ok(scoped.get('compaction'), 'engine mounted')
  assert.ok(scoped.get('toolResultPruner'), 'the engine can see its pruner')
  assert.equal(root.get('compaction'), undefined, 'no host-wide engine')
  assert.equal(root.get('toolResultPruner'), undefined, 'no host-wide pruner')

  await preStep(root, other)
  assert.deepEqual(checked, [], 'another agent is never checked')
  await preStep(root, dan)
  assert.deepEqual(checked, ['pressure'], 'Dan is checked at each step')
})

test('a second Dan (fresh conversation) mounts beside the first without a clash, and goes with its scope', async () => {
  const root = await app()
  const first = agentLike()
  const second = agentLike()
  const a = createScope(root, first)
  const b = createScope(root, second)
  const seen = []
  mountDanCompaction(a.ctx, { checking: () => seen.push('first') })
  mountDanCompaction(b.ctx, { checking: () => seen.push('second') })
  await tick()
  await preStep(root, second)
  assert.deepEqual(seen, ['second'])
  await a.dispose()
  await preStep(root, first)
  assert.deepEqual(seen, ['second'], 'the old conversation\'s engine is gone with its agent')
})
