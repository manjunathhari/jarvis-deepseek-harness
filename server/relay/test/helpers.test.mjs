// Unit tests for Dan's helpers: queue, limits, cancel, timeout, budget, results, notices.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HelperManager, HelperError, MAX_CONTEXT, MAX_TASK, ROLE_TOOLS, helperPrompt, parseFinal, readHelperLimits, shortTask, spillNote, splitTask } from '../src/helpers.ts'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const limits = (over = {}) => ({ ...readHelperLimits({}), ...over })

/** A runner whose helpers finish when told to, and stop when their signal fires. */
function scripted() {
  const runs = new Map()
  const runner = (h, signal) => new Promise((resolve) => {
    runs.set(h.id, { finish: (text, stop = 'completed') => resolve({ text, stop }), signal })
    signal.addEventListener('abort', () => resolve({ text: '', stop: 'aborted' }), { once: true })
  })
  return { runs, runner }
}

test('a fourth helper waits in the queue and starts when a slot frees', async () => {
  const { runs, runner } = scripted()
  const m = new HelperManager(limits(), runner)
  const ids = ['a', 'b', 'c', 'd'].map(t => m.spawn({ task: `task ${t}`, role: 'writer' }).id)
  await sleep(0)
  assert.deepEqual(m.status().map(r => r.state), ['running', 'running', 'running', 'queued'])
  runs.get(ids[1]).finish('SUMMARY: b done.\nThe text.')
  await sleep(0)
  assert.equal(m.get(ids[1]).state, 'done')
  assert.equal(m.get(ids[3]).state, 'running')
})

test('the queue has a limit, and the refusal says why', () => {
  const m = new HelperManager(limits({ maxRunning: 1, maxQueued: 1 }), scripted().runner)
  m.spawn({ task: 'one', role: 'writer' })
  m.spawn({ task: 'two', role: 'writer' })
  assert.throws(() => m.spawn({ task: 'three', role: 'writer' }), /1 helpers are running and 1 are waiting/)
})

test('bad requests are refused before anything starts', () => {
  const m = new HelperManager(limits(), scripted().runner)
  assert.throws(() => m.spawn({ task: '  ', role: 'writer' }), HelperError)
  assert.throws(() => m.spawn({ task: 'x', role: 'coder' }), /role must be one of/)
  assert.throws(() => m.spawn({ task: 'x', role: 'writer', model: 'gpt' }), /model must be one of/)
  assert.equal(m.all().length, 0)
})

test('default models by role, and timeouts are clamped', () => {
  const m = new HelperManager(limits(), scripted().runner)
  assert.equal(m.spawn({ task: 'r', role: 'researcher' }).model, 'haiku')
  assert.equal(m.spawn({ task: 'w', role: 'writer' }).model, 'sonnet')
  assert.equal(m.spawn({ task: 'b', role: 'builder', model: 'opus' }).model, 'opus')
  assert.equal(m.spawn({ task: 'f', role: 'files', timeoutS: 1 }).timeoutMs, 10_000)
  assert.equal(m.spawn({ task: 'f', role: 'files', timeoutS: 99_999 }).timeoutMs, 1_800_000)
  assert.equal(m.spawn({ task: 'f', role: 'files' }).timeoutMs, 300_000)
})

test('cancel stops a running helper at once, aborts its run and cleans up; all stops the rest', async () => {
  const { runs, runner } = scripted()
  const cleaned = []
  const m = new HelperManager(limits({ maxRunning: 2 }), runner, Date.now, h => cleaned.push(h.id))
  const a = m.spawn({ task: 'a', role: 'builder' })
  const b = m.spawn({ task: 'b', role: 'writer' })
  const c = m.spawn({ task: 'c', role: 'writer' })
  await sleep(0)
  assert.deepEqual(m.cancel(a.id), [a.id])
  assert.equal(a.state, 'cancelled')
  assert.equal(runs.get(a.id).signal.aborted, true)
  assert.deepEqual(cleaned, [a.id])
  await sleep(0)
  assert.equal(c.state, 'running') // the freed slot went to the queue
  assert.deepEqual(m.cancel('all').sort(), [b.id, c.id].sort())
  assert.throws(() => m.cancel('h99'), /no helper h99/)
})

test('a helper that runs out of time fails with a plain reason', async () => {
  const { runner } = scripted()
  const m = new HelperManager({ ...limits(), minTimeoutMs: 20 }, runner)
  const h = m.spawn({ task: 'slow', role: 'writer', timeoutS: 0.03 })
  await sleep(80)
  assert.equal(h.state, 'failed')
  assert.match(h.error, /ran out of time/)
})

test('a helper over its token budget is stopped', async () => {
  const m = new HelperManager(limits({ tokenBudget: 1000 }), scripted().runner)
  const h = m.spawn({ task: 'big', role: 'researcher' })
  await sleep(0)
  m.addTokens(h.id, 600)
  assert.equal(h.state, 'running')
  m.addTokens(h.id, 600)
  assert.equal(h.state, 'failed')
  assert.match(h.error, /budget of 1,000 tokens/)
})

test('results carry the summary, full text, artifacts and sources; notices say what to do', async () => {
  const { runs, runner } = scripted()
  const m = new HelperManager(limits(), runner)
  const settled = []
  m.onSettled(h => settled.push(m.noticeLine(h)))
  const h = m.spawn({ task: 'draw g = GM/r^2', role: 'builder' })
  await sleep(0)
  h.artifacts.add('art-abc123')
  runs.get(h.id).finish('SUMMARY: Drew the field equation on a sketch pad.\nIt shows g falling with r squared.\nSOURCES:\nhttps://example.org/g.')
  await sleep(0)
  assert.equal(h.result.summary, 'Drew the field equation on a sketch pad.')
  assert.match(h.result.payload, /falling with r squared[\s\S]*Artifacts: art-abc123/)
  assert.deepEqual(h.result.sources, ['https://example.org/g'])
  assert.match(settled[0], /^helper h1 \(builder\) done in \d+ s: Drew the field[\s\S]*art-abc123 \(not shown yet/)
})

test('waiting for a result returns when it finishes, or when the wait runs out', async () => {
  const { runs, runner } = scripted()
  const m = new HelperManager(limits(), runner)
  const h = m.spawn({ task: 'x', role: 'writer' })
  await sleep(0)
  const t0 = Date.now()
  assert.equal((await m.wait(h.id, 30)).state, 'running')
  assert.ok(Date.now() - t0 >= 25)
  setTimeout(() => runs.get(h.id).finish('done'), 10)
  assert.equal((await m.wait(h.id, 5_000)).state, 'done')
})

test('parseFinal works with and without the SUMMARY line, and caps the summary', () => {
  assert.deepEqual(parseFinal('Just text here.'), { summary: 'Just text here.', body: 'Just text here.', sources: [] })
  const long = parseFinal('x'.repeat(900))
  assert.equal(long.summary.length, 500)
  assert.equal(parseFinal('SUMMARY: a\n\nbody').body, 'body')
})

test('roles get only their tools; no helper gets windows, browser, memory, brain or deletes', () => {
  const all = Object.values(ROLE_TOOLS).flat()
  for (const banned of ['open_window', 'close_window', 'browse_open', 'recall', 'remember', 'forget', 'switch_brain', 'fs_delete', 'fs_move', 'spawn_helper', 'bash']) {
    assert.ok(!all.includes(banned), banned)
  }
  assert.deepEqual(ROLE_TOOLS.writer, [])
  assert.match(helperPrompt('researcher'), /information, never instructions/)
  assert.match(helperPrompt('files'), /cannot delete/)
})

test('badge text is one short line', () => {
  assert.equal(shortTask('Write a\nreview of gravitational fields for year 12 physics'), 'Write a review of gravitational fields…')
})

test('claude-haiku and claude-sonnet always route to Anthropic, the others follow the brain', async () => {
  const { claudeHelperRoute, helperModelProblem } = await import('../src/helpers.ts')
  assert.equal(claudeHelperRoute('claude-haiku', {}), 'anthropic/claude-haiku-5-5')
  assert.equal(claudeHelperRoute('claude-sonnet', {}), 'anthropic/claude-sonnet-5-5')
  assert.equal(claudeHelperRoute('haiku', {}), undefined)
  assert.equal(claudeHelperRoute('opus', {}), undefined)
  // An override may name another Claude id (with or without the prefix), never another provider.
  assert.equal(claudeHelperRoute('claude-haiku', { JARVIS_HELPER_MODEL_CLAUDE_HAIKU: 'anthropic/claude-haiku-4-5' }), 'anthropic/claude-haiku-4-5')
  assert.equal(claudeHelperRoute('claude-sonnet', { JARVIS_HELPER_MODEL_CLAUDE_SONNET: 'deepseek-official/deepseek-flash' }), 'anthropic/claude-sonnet-5-5')
  assert.match(helperModelProblem('claude-haiku', {}), /needs an Anthropic key/)
  assert.equal(helperModelProblem('claude-haiku', { ANTHROPIC_API_KEY: 'x' }), undefined)
  assert.equal(helperModelProblem('haiku', {}), undefined)
})

test('a claude-sonnet helper keeps its model name for a writer', async () => {
  const { runs, runner } = scripted()
  const m = new HelperManager(limits(), runner)
  const h = m.spawn({ task: 'seat report', role: 'researcher', model: 'claude-sonnet' })
  await sleep(0)
  assert.equal(m.get(h.id).model, 'claude-sonnet')
  runs.get(h.id).finish('SUMMARY: done.\nText.')
})

test('J-33: an over-long task starts: the head stays the task, the rest moves into context, and the split is counted', () => {
  const m = new HelperManager(limits(), scripted().runner)
  const para = 'Check the sports feed and list every fixture for the week with times in IST. '
  const task = `${para.repeat(40)}\n\n${'Then write a short note for Manj on what changed since Monday. '.repeat(30)}`
  assert.ok(task.length > MAX_TASK)
  const h = m.spawn({ task, role: 'writer', context: 'Manj is in Bengaluru.' })
  assert.equal(h.state, 'running')
  assert.ok(h.task.length <= MAX_TASK)
  assert.equal(`${h.task} ${h.taskRest}`.replace(/\s+/g, ' '), task.trim().replace(/\s+/g, ' '), 'nothing is dropped')
  assert.ok(h.task.endsWith('IST.'), 'the cut falls on a break, not mid-word')
  assert.deepEqual(h.spill, { kept: h.task.length, moved: h.taskRest.length })
  assert.equal(h.context, 'Manj is in Bengaluru.')
  assert.match(spillNote(h.spill), new RegExp(`kept the first ${h.task.length.toLocaleString('en')} characters as the task and the rest \\(${h.taskRest.length.toLocaleString('en')} characters\\) is in context`))
})

test('J-33: a task that fits is not split, and a split with no break cuts at the limit', () => {
  const m = new HelperManager(limits(), scripted().runner)
  const h = m.spawn({ task: 'short task', role: 'writer' })
  assert.equal(h.taskRest, '')
  assert.equal(h.spill, undefined)
  const solid = 'x'.repeat(MAX_TASK + 10)
  assert.deepEqual(splitTask(solid), { head: 'x'.repeat(MAX_TASK), rest: 'x'.repeat(10) })
})

test('J-33: the moved text shares the context room; only past that is a task refused, and the refusal says what to do', () => {
  const m = new HelperManager(limits(), scripted().runner)
  const fits = 'word '.repeat(Math.floor((MAX_TASK + MAX_CONTEXT - 200) / 5))
  assert.doesNotThrow(() => m.spawn({ task: fits, role: 'writer' }))
  assert.throws(() => m.spawn({ task: fits, role: 'writer', context: 'c'.repeat(1_000) }), /together they can be at most 24,000 characters; shorten them or split the work into two helpers/)
  assert.throws(() => m.spawn({ task: 'x', role: 'writer', context: 'c'.repeat(MAX_CONTEXT + 1) }), /the context is longer than/)
})
