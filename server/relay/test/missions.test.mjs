// Unit tests for missions (docs/missions.md): the plan, the evidence rule, the store, the prompt.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  MAX_MISSIONS, checkSave, dueMark, loadStore, mergeSteps, missionPrompt, progress,
  registerMissionTools, saveStore, storeFile,
} from '../src/missions.ts'

const TODAY = '2026-12-11'
const GOOD = { title: 'Ship the folder feature', why: 'The user wants it working before Friday.', steps: ['Write the page', 'Test it on the PC', 'Ask the user to sign off'] }

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'missions-'))
  return { base: dir, dir: join(dir, 'missions') }
}

function fakeCtx() {
  const tools = new Map()
  return { tools: { register: d => tools.set(d.name, d), get: n => tools.get(n) } }
}

function hostOf(dir, { dan = true, today = TODAY } = {}) {
  return { dir, isDan: () => dan, today: () => today }
}

const exec = { agent: {}, callId: 'call-1', signal: new AbortController().signal }

test('a save creates m1, trims and keeps the steps', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    const got = await ctx.tools.get('mission_save').execute({ ...GOOD, title: `  ${GOOD.title}  ` }, exec)
    assert.equal(got.ok, true, got.message)
    assert.match(got.message, /Started m1/)
    const store = loadStore(dir)
    assert.equal(store.missions.length, 1)
    assert.equal(store.missions[0].title, GOOD.title)
    assert.equal(store.missions[0].status, 'active')
    assert.deepEqual(store.missions[0].steps.map(s => s.done), [false, false, false])
    assert.equal((await stat(storeFile(dir))).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('titles, whys, steps and dates are checked', () => {
  assert.ok('error' in checkSave({ ...GOOD, title: '' }))
  assert.ok('error' in checkSave({ ...GOOD, title: 'x'.repeat(121) }))
  assert.ok('error' in checkSave({ ...GOOD, why: 'x'.repeat(501) }))
  assert.ok('error' in checkSave({ ...GOOD, steps: [] }))
  assert.ok('error' in checkSave({ ...GOOD, steps: ['ok', ''] }))
  assert.ok('error' in checkSave({ ...GOOD, steps: ['x'.repeat(201)] }))
  assert.ok('error' in checkSave({ ...GOOD, steps: Array.from({ length: 41 }, (_, i) => `step ${i}`) }))
  assert.ok('error' in checkSave({ ...GOOD, due: '2026-02-30' }))
  assert.ok('error' in checkSave({ ...GOOD, due: '11/12/2026' }))
  const ok = checkSave({ ...GOOD, steps: ['One', 'one ', 'Two'], due: '2026-12-15' })
  assert.ok('draft' in ok)
  assert.deepEqual(ok.draft.steps, ['One', 'Two'])
  assert.equal(ok.draft.due, '2026-12-15')
})

test('ids go up; a full shelf refuses another', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    assert.match((await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)).message, /m1/)
    assert.match((await ctx.tools.get('mission_save').execute({ ...GOOD, title: 'Second' }, exec)).message, /m2/)
    const store = loadStore(dir)
    for (let i = 0; i < MAX_MISSIONS; i++) store.missions.push({ id: `m${100 + i}`, title: `t${i}`, why: 'w', steps: [{ text: 's', done: false }], status: 'active', createdAt: 0, updatedAt: 0 })
    saveStore(dir, store)
    const full = await ctx.tools.get('mission_save').execute({ ...GOOD, title: 'One more' }, exec)
    assert.equal(full.ok, false)
    assert.match(full.message, /already .* open missions/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rewriting a plan keeps the done steps whose text did not change', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)
    await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: 'the user said it is done' }, exec)
    const rewritten = await ctx.tools.get('mission_save').execute({ id: 'm1', ...GOOD, steps: ['Write the page', 'A new step', 'Ask the user to sign off'] }, exec)
    assert.equal(rewritten.ok, true, rewritten.message)
    const mission = loadStore(dir).missions[0]
    assert.deepEqual(mission.steps.map(s => s.done), [true, false, false])
    assert.equal(mission.steps[1].text, 'A new step')
    assert.equal(mergeSteps([{ text: 'One', done: true, evidence: 'e' }], ['one'])[0].done, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a closed mission cannot be rewritten', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)
    await ctx.tools.get('mission_close').execute({ id: 'm1', outcome: 'abandoned' }, exec)
    const got = await ctx.tools.get('mission_save').execute({ id: 'm1', ...GOOD }, exec)
    assert.equal(got.ok, false)
    assert.match(got.message, /closed/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a step needs evidence, and the last one closes the mission', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)
    const noEvidence = await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: '' }, exec)
    assert.equal(noEvidence.ok, false)
    assert.match(noEvidence.message, /evidence/)
    const one = await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: 'verify: 3/3 checks passed' }, exec)
    assert.match(one.message, /1\/3/)
    const two = await ctx.tools.get('mission_step').execute({ id: 'm1', step: '2', evidence: 'the user said it is done' }, exec)
    assert.match(two.message, /2\/3/)
    const three = await ctx.tools.get('mission_step').execute({ id: 'm1', step: 'sign off', evidence: 'the user said yes on the orb' }, exec)
    assert.equal(three.ok, true)
    assert.match(three.message, /done: all 3 steps/)
    const mission = loadStore(dir).missions[0]
    assert.equal(mission.status, 'done')
    assert.equal(mission.steps[2].done, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a step by number or words; unknown and already-done refused', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)
    assert.equal((await ctx.tools.get('mission_step').execute({ id: 'm1', step: '9', evidence: 'x y z' }, exec)).ok, false)
    assert.equal((await ctx.tools.get('mission_step').execute({ id: 'm1', step: 'nonsense', evidence: 'x y z' }, exec)).ok, false)
    await ctx.tools.get('mission_step').execute({ id: 'm1', step: 'test', evidence: 'the user said it is done' }, exec)
    const again = await ctx.tools.get('mission_step').execute({ id: 'm1', step: 'test', evidence: 'the user said it is done' }, exec)
    assert.equal(again.ok, false)
    assert.match(again.message, /already/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('status lists the open ones and shows one in full', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    assert.match((await ctx.tools.get('mission_status').execute({}, exec)).message, /No missions yet/)
    await ctx.tools.get('mission_save').execute({ ...GOOD, due: TODAY }, exec)
    await ctx.tools.get('mission_save').execute({ ...GOOD, title: 'Second thing' }, exec)
    await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: 'verify: 2/2 passed' }, exec)
    const list = await ctx.tools.get('mission_status').execute({}, exec)
    assert.match(list.message, /2 open missions/)
    assert.match(list.message, /1\/3 steps/)
    const one = await ctx.tools.get('mission_status').execute({ id: 'm1' }, exec)
    assert.match(one.message, /m1 active \(due today\)/)
    assert.match(one.message, /\[verify: 2\/2 passed\]/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the prompt lists at most five, oldest due first, with due markers', async () => {
  const { dir } = await scratch()
  try {
    const store = { version: 1, missions: [] }
    for (let i = 1; i <= 7; i++) store.missions.push({
      id: `m${i}`, title: `Mission ${i}`, why: 'w', steps: [{ text: 's', done: false }],
      ...(i === 7 ? { due: '2026-12-01' } : i === 6 ? { due: TODAY } : {}),
      status: 'active', createdAt: i, updatedAt: i,
    })
    saveStore(dir, store)
    const prompt = missionPrompt(dir, TODAY)
    assert.equal((prompt.match(/^- m\d/gm) ?? []).length, 5)
    assert.match(prompt, /\(and 2 more/)
    assert.match(prompt, /m7 .*\(overdue, due 2026-12-01\)/)
    assert.match(prompt, /m6 .*\(due today\)/)
    assert.equal(dueMark(undefined, TODAY), '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('closing is done or abandoned, and the closed mission stays visible', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)
    const closed = await ctx.tools.get('mission_close').execute({ id: 'm1', outcome: 'done', note: 'shipped' }, exec)
    assert.match(closed.message, /Closed m1 as done \(0\/3 steps done\): shipped/)
    const list = await ctx.tools.get('mission_status').execute({}, exec)
    assert.match(list.message, /Recently closed: m1 \(done\)/)
    const again = await ctx.tools.get('mission_close').execute({ id: 'm1', outcome: 'abandoned' }, exec)
    assert.match(again.message, /already done/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the store is atomic and 0600; a corrupt file is an empty store', async () => {
  const { dir } = await scratch()
  try {
    await mkdir(dir, { recursive: true })
    saveStore(dir, { version: 1, missions: [] })
    assert.deepEqual((await readdir(dir)).filter(n => n.includes('.tmp')), [])
    assert.equal((await stat(storeFile(dir))).mode & 0o777, 0o600)
    await writeFile(storeFile(dir), '{not json')
    assert.deepEqual(loadStore(dir), { version: 1, missions: [] })
    await writeFile(storeFile(dir), JSON.stringify({ version: 1, missions: [{ id: 'x' }] }))
    assert.deepEqual(loadStore(dir).missions, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('only Dan; no agent session is not needed', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir, { dan: false }))
    assert.match((await ctx.tools.get('mission_save').execute({ ...GOOD }, exec)).message, /Only Dan/)
    const ok = fakeCtx()
    registerMissionTools(ok, hostOf(dir))
    const got = await ok.tools.get('mission_save').execute({ ...GOOD }, { agent: undefined, callId: 'c', signal: new AbortController().signal })
    assert.equal(got.ok, true, got.message)
    assert.equal(progress(loadStore(dir).missions[0]).done, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
