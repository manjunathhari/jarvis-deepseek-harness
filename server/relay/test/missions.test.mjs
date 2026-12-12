// Unit tests for missions (docs/missions.md): the plan, the evidence rule, the store, the prompt.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  MAX_MISSIONS, checkEvidence, checkSave, dueMark, loadStore, mergeSteps, missionPrompt, progress,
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

// What the user said in this reply: one confirming sentence per step of GOOD.
const SAID = 'Yes, the page is written; it is tested on the PC; and the user signed off.'
function hostOf(dir, { dan = true, today = TODAY, words = SAID, verdicts = [{ t: Date.now(), claim: 'the page is written', verified: true, passed: 1, total: 1 }] } = {}) {
  return { dir, isDan: () => dan, today: () => today, userWords: () => words ?? undefined, ...(verdicts === undefined ? {} : { verdicts: async () => verdicts }) }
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
    registerMissionTools(ctx, hostOf(dir, { words: 'Drop the folder feature.' }))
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
    const one = await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: 'VERIFIED: 1/1 checks passed for "the page is written"' }, exec)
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
    await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: 'VERIFIED: 1/1 checks passed for "the page is written"' }, exec)
    const list = await ctx.tools.get('mission_status').execute({}, exec)
    assert.match(list.message, /2 open missions/)
    assert.match(list.message, /1\/3 steps/)
    const one = await ctx.tools.get('mission_status').execute({ id: 'm1' }, exec)
    assert.match(one.message, /m1 active \(due today\)/)
    assert.match(one.message, /VERIFIED "the page is written" \[logged /)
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
    registerMissionTools(ctx, hostOf(dir, { words: 'Yes, the folder feature is shipped, m1 is done.' }))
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
    // Nothing unreadable is lost: the bad file and the one with a dropped entry were both kept aside.
    const aside = (await readdir(dir)).filter(n => n.startsWith('missions.damaged-'))
    assert.ok(aside.length >= 1, aside.join(','))
    assert.ok((await Promise.all(aside.map(n => readFile(join(dir, n), 'utf8')))).some(t => t === '{not json'))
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

test('a rewrite that leaves only done steps closes the mission', async () => {
  const { dir } = await scratch()
  try {
    const ctx = fakeCtx()
    registerMissionTools(ctx, hostOf(dir))
    await ctx.tools.get('mission_save').execute(GOOD, exec)
    await ctx.tools.get('mission_step').execute({ id: 'm1', evidence: 'the user said it is done' }, exec)
    const got = await ctx.tools.get('mission_save').execute({ id: 'm1', ...GOOD, steps: [GOOD.steps[0]] }, exec)
    assert.match(got.message, /closed as done/)
    assert.equal(loadStore(dir).missions[0].status, 'done')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const PAGE = { text: 'Write the page', number: 1 }
const PC = { text: 'Test it on the PC', number: 2 }

test('the user\'s words must confirm this step, and only that sentence is kept', async () => {
  const host = w => ({ verdicts: async () => [], userWords: () => w })
  // Unrelated words never close a step.
  assert.match((await checkEvidence('done', PAGE, host('what is the weather?'))).error, /does not confirm step 1/)
  assert.match((await checkEvidence('done', PAGE, host('yes, play the news'))).error, /does not confirm step 1/)
  assert.match((await checkEvidence('done', PAGE, host('the page is not written yet'))).error, /does not confirm/)
  assert.match((await checkEvidence('done', PAGE, host(undefined))).error, /has not spoken/)
  // A sentence that names the step (by a key word or its number) and says yes does.
  const ok = await checkEvidence('done', PAGE, host('What time is it? Also, yes, the page is written.'))
  assert.equal(ok.record, 'the user said: "Also, yes, the page is written."')
  assert.equal((await checkEvidence('done', PC, host('Step 2 is done.'))).record, 'the user said: "Step 2 is done."')
  assert.ok('error' in await checkEvidence('done', PC, host('Step 12 is done.')))
  // "I verified it myself" is the user path, not a verdict.
  assert.equal((await checkEvidence('the user says they verified it', PAGE, host('I verified the page myself, done.'))).record,
    'the user said: "I verified the page myself, done."')
  assert.match((await checkEvidence('the user says they verified it', PAGE, host('weather?'))).error, /does not confirm/)
})

test('a verdict must quote a logged, all-passed claim about this step; nothing falls back', async () => {
  const now = Date.now()
  const log = [
    { t: now - 60_000, claim: 'the settings page saves', verified: true, passed: 1, total: 1 },
    { t: now - 50_000, claim: 'the page is written', verified: true, passed: 2, total: 2 },
    { t: now - 40_000, claim: 'the PC test passes', verified: true, passed: 2, total: 4 },
    { t: now - 30 * 3_600_000, claim: 'the page was written long ago', verified: true, passed: 1, total: 1 },
  ]
  const host = { verdicts: async () => log, userWords: () => 'whatever' }
  const good = await checkEvidence('VERIFIED: 2/2 checks passed for "the page is written"', PAGE, host, now)
  assert.match(good.record, /^VERIFIED "the page is written" \[logged .*, 2\/2 checks\]$/)
  // No claim quoted: no fallback to the newest verdict.
  assert.match((await checkEvidence('VERIFIED: 1/1 checks passed', PAGE, host, now)).error, /Quote the verdict line whole/)
  // A verdict about something else (another task's page) is refused for this step.
  assert.match((await checkEvidence('VERIFIED: 1/1 checks passed for "the settings page saves"', PC, host, now)).error, /not step 2/)
  // Not every check passed: never closes, whatever the word in front.
  assert.match((await checkEvidence('VERIFIED: 2/4 checks passed for "the PC test passes"', PC, host, now)).error, /did not pass every check/)
  assert.match((await checkEvidence('VERIFIED: 4/4 checks passed for "the PC test passes"', PC, host, now)).error, /No verdict in the log/)
  assert.match((await checkEvidence('NOT VERIFIED: 0/1 checks passed for "the page is written"', PAGE, host, now)).error, /did not pass/)
  // Older than a day, or not in the log at all.
  assert.match((await checkEvidence('VERIFIED: 1/1 checks passed for "the page was written long ago"', PAGE, host, now)).error, /No verdict in the log/)
  assert.match((await checkEvidence('VERIFIED: 1/1 checks passed for "the page is written"', PAGE, { userWords: () => 'x' }, now)).error, /verify is off/)
})

test('closing a mission needs the user\'s word unless every step has its evidence', async () => {
  const { dir } = await scratch()
  try {
    const quiet = fakeCtx()
    registerMissionTools(quiet, hostOf(dir, { words: 'what is the weather?' }))
    await quiet.tools.get('mission_save').execute({ ...GOOD }, exec)
    assert.match((await quiet.tools.get('mission_close').execute({ id: 'm1', outcome: 'abandoned' }, exec)).message, /needs the user's own word/)
    assert.match((await quiet.tools.get('mission_close').execute({ id: 'm1', outcome: 'done' }, exec)).message, /needs the user's own word/)
    assert.equal(loadStore(dir).missions[0].status, 'active')
    const said = fakeCtx()
    registerMissionTools(said, hostOf(dir, { words: 'Forget it. Drop the folder feature, we are not shipping it.' }))
    const got = await said.tools.get('mission_close').execute({ id: 'm1', outcome: 'abandoned', note: 'priorities changed' }, exec)
    assert.equal(got.ok, true, got.message)
    assert.match(loadStore(dir).missions[0].note, /priorities changed the user said: "Drop the folder feature/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a damaged store is never written over', async () => {
  const { dir } = await scratch()
  try {
    await mkdir(dir, { recursive: true })
    // Valid JSON that is not a missions store is damage too.
    await writeFile(storeFile(dir), JSON.stringify({ version: 1, missions: { m1: 'x' } }))
    assert.deepEqual(loadStore(dir).missions, [])
    assert.equal((await readdir(dir)).filter(n => n.startsWith('missions.damaged-')).length, 1)
    // Dropped entries: the whole file is moved aside and the readable ones written back.
    const keep = { id: 'm1', title: 'Keep me', why: 'w', steps: [{ text: 's', done: false }], status: 'active', createdAt: 1, updatedAt: 1 }
    await writeFile(storeFile(dir), JSON.stringify({ version: 1, missions: [keep, { id: 'bad' }] }))
    assert.deepEqual(loadStore(dir).missions.map(m => m.id), ['m1'])
    assert.deepEqual(JSON.parse(await readFile(storeFile(dir), 'utf8')).missions.map(m => m.id), ['m1'])
    const aside = (await readdir(dir)).filter(n => n.startsWith('missions.damaged-'))
    assert.equal(aside.length, 2)
    assert.ok((await Promise.all(aside.map(n => readFile(join(dir, n), 'utf8')))).some(t => t.includes('"bad"')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a damaged store that cannot be moved aside is not loaded', { skip: process.getuid?.() === 0 }, async () => {
  const { dir } = await scratch()
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(storeFile(dir), '{not json')
    const { chmod } = await import('node:fs/promises')
    await chmod(dir, 0o500)
    assert.throws(() => loadStore(dir), /could not be moved aside/)
    assert.match(missionPrompt(dir, TODAY), /could not be read/)
    await chmod(dir, 0o700)
    assert.equal(await readFile(storeFile(dir), 'utf8'), '{not json')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('morning brief: due missions, most urgent first, nothing when none is due', async () => {
  const { missionDueLines, spokenDate, MAX_BRIEFED } = await import('../src/missions.ts')
  const step = (text, done = false) => ({ text, done })
  const m = (id, due, extra = {}) => ({ id, title: `Mission ${id}`, why: 'why', steps: [step('first', true), step('second')], status: 'active', createdAt: 1, updatedAt: 1, ...(due ? { due } : {}), ...extra })
  const today = '2026-12-12'
  assert.deepEqual(missionDueLines({ version: 1, missions: [] }, today), [])
  // Undated, far off, paused, finished or done: nothing to say.
  const quiet = { version: 1, missions: [m('m1'), m('m2', '2026-12-20'), m('m3', '2026-12-12', { status: 'paused' }), m('m4', '2026-12-11', { status: 'done' }), m('m5', '2026-12-12', { steps: [step('only', true)] })] }
  assert.deepEqual(missionDueLines(quiet, today), [])
  const lines = missionDueLines({ version: 1, missions: [m('m7', '2026-12-14'), m('m6', '2026-12-12'), m('m8', '2026-12-10')] }, today)
  assert.equal(lines[0], '3 missions need your eye.')
  assert.equal(lines[1], 'Mission m8 was due on 10 December and is still open, with 1 of 2 steps done. Next: second.')
  assert.equal(lines[2], 'Mission m6 is due today, with 1 of 2 steps done. Next: second.')
  assert.equal(lines[3], 'Mission m7 is due Monday, with 1 of 2 steps done. Next: second.')
  assert.equal(lines.length, 4)
  const many = missionDueLines({ version: 1, missions: ['a', 'b', 'c', 'd', 'e'].map(id => m(id, '2026-12-12')) }, today)
  assert.equal(many.length, 1 + MAX_BRIEFED + 1)
  assert.match(many.at(-1), /^And 2 more/)
  assert.equal(missionDueLines({ version: 1, missions: [m('x', '2026-12-13')] }, today)[0], 'One mission needs your eye.')
  assert.equal(spokenDate('2026-12-13', today), 'tomorrow')
  assert.equal(spokenDate('2026-12-01', today), '1 December')
})

test('morning brief: an unreadable store says nothing', async () => {
  const { missionDueLinesFrom } = await import('../src/missions.ts')
  const dir = await mkdtemp(join(tmpdir(), 'missions-brief-'))
  await writeFile(join(dir, 'missions.json'), '{ not json')
  assert.deepEqual(missionDueLinesFrom(dir, '2026-12-12'), [])
  assert.deepEqual(missionDueLinesFrom(join(dir, 'none'), '2026-12-12'), [])
})
