// Unit tests for apprentice (docs/apprentice.md): the skill format, writes, dedupe and the card.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkDraft, findCopy, listSkills, readFrontmatter, registerApprenticeTools, renderSkill, writeSkill,
} from '../src/apprentice.ts'

const GOOD = {
  name: 'morning-room-tile',
  description: 'Open the Morning Room and make one tile bigger.',
  whenToUse: 'When the user asks to resize a tile in the room.',
  body: '# Morning Room tile\n\n## Use when\nThe user asks for a bigger tile.\n\n## Steps\n1. Call morning_open.\n2. Call room_tile with the tile and size.\n\n## Verify\nThe reply says the room is on the PC.\n\n## Gotchas\nThe PC must be connected; otherwise say so.',
}

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'apprentice-'))
  return { dir, skills: join(dir, 'skills') }
}

const exec = { agent: {}, callId: 'call-1', signal: new AbortController().signal }

function fakeCtx(outcome = 'allowed-once') {
  const tools = new Map()
  const state = { asked: 0 }
  return {
    tools: { register: d => tools.set(d.name, d), get: n => tools.get(n) },
    approval: { request: async () => { state.asked += 1; return outcome } },
    state,
  }
}

function hostOf(skills, { yes = true, dan = true } = {}) {
  return { dir: skills, isDan: () => dan, personSaidYes: () => yes }
}

test('a good draft passes and is trimmed', () => {
  const got = checkDraft({ ...GOOD, name: '  morning-room-tile  ', description: ` ${GOOD.description} ` })
  assert.ok('draft' in got)
  assert.equal(got.draft.name, 'morning-room-tile')
  assert.equal(got.draft.description, GOOD.description)
  assert.equal(got.draft.whenToUse, GOOD.whenToUse)
})

test('names, descriptions and bodies are checked', () => {
  for (const name of ['', 'Morning Room', 'a'.repeat(41), '-dash', 'under_score']) {
    assert.ok('error' in checkDraft({ ...GOOD, name }), name)
  }
  assert.ok('error' in checkDraft({ ...GOOD, description: '' }))
  assert.ok('error' in checkDraft({ ...GOOD, description: 'x'.repeat(201) }))
  assert.ok('error' in checkDraft({ ...GOOD, body: '' }))
  assert.ok('error' in checkDraft({ ...GOOD, body: 'x'.repeat(20_001) }))
})

test('a secret-shaped draft is refused', () => {
  for (const body of ['use key sk-live-abcdef123456', 'set token=abcdef', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', 'password: hunter2']) {
    const got = checkDraft({ ...GOOD, body })
    assert.ok('error' in got, body)
    assert.match(got.error, /secret-shaped/)
  }
})

test('frontmatter round-trips, including quotes, colons and a --- in the body', () => {
  const draft = { name: 'quoted-skill', description: 'Says "hello": and more.', body: '# T\n\n---\n\nafter the rule' }
  const text = renderSkill(draft)
  const back = readFrontmatter(text)
  assert.equal(back.name, 'quoted-skill')
  assert.equal(back.description, 'Says "hello": and more.')
  assert.equal(back.whenToUse, undefined)
  assert.match(text, /\n---\n\n# T\n\n---\n\nafter the rule\n$/)
})

test('writeSkill writes 0600, never overwrites, and leaves no temp file', async () => {
  const { skills } = await scratch()
  try {
    const draft = checkDraft(GOOD)
    assert.ok('draft' in draft)
    const first = writeSkill(skills, draft.draft)
    assert.ok('path' in first)
    assert.equal((await stat(first.path)).mode & 0o777, 0o600)
    assert.match(await readFile(first.path, 'utf8'), /^---\nname: "morning-room-tile"/)
    assert.deepEqual(await readdir(join(skills, 'morning-room-tile')), ['SKILL.md'])
    const again = writeSkill(skills, { ...draft.draft, body: '# changed' })
    assert.ok('error' in again)
    assert.match(again.error, /already exists/)
  } finally {
    await rm(skills, { recursive: true, force: true })
  }
})

test('listSkills reads bundles and flat files, and a missing root is empty', async () => {
  const { skills } = await scratch()
  try {
    await mkdir(join(skills, 'bundle'), { recursive: true })
    await writeFile(join(skills, 'bundle', 'SKILL.md'), renderSkill({ name: 'bundle', description: 'A bundle skill.', body: '# b' }))
    await writeFile(join(skills, 'flat.md'), renderSkill({ name: 'flat', description: 'A flat skill.', body: '# f' }))
    const found = listSkills(skills)
    assert.deepEqual(found.map(s => s.name).sort(), ['bundle', 'flat'])
    assert.deepEqual(listSkills(join(skills, 'none')), [])
  } finally {
    await rm(skills, { recursive: true, force: true })
  }
})

test('findCopy catches the same name and the same description', () => {
  const draft = { name: 'x', description: 'Open the Morning Room and make one tile bigger.', body: 'b' }
  assert.equal(findCopy(draft, [{ name: 'x', description: 'other', path: 'p', at: 0 }])?.name, 'x')
  assert.equal(findCopy(draft, [{ name: 'y', description: 'Open the Morning Room and make one tile bigger.', path: 'p', at: 0 }])?.name, 'y')
  assert.equal(findCopy(draft, [{ name: 'z', description: 'Draw the relay architecture as a diagram.', path: 'p', at: 0 }]), undefined)
})

test('a denied card writes nothing; a yes from nobody writes nothing; a person yes writes', async () => {
  const { skills } = await scratch()
  try {
    const denied = fakeCtx('denied')
    registerApprenticeTools(denied, hostOf(skills))
    const draft = checkDraft(GOOD)
    assert.ok('draft' in draft)
    const no = await denied.tools.get('apprentice_learn').execute({ ...GOOD }, exec)
    assert.equal(no.ok, false)
    assert.deepEqual(await readdir(skills).catch(() => []), [])

    const nobody = fakeCtx('allowed-once')
    registerApprenticeTools(nobody, hostOf(skills, { yes: false }))
    const still = await nobody.tools.get('apprentice_learn').execute({ ...GOOD }, exec)
    assert.equal(still.ok, false)
    assert.match(still.message, /No card reached a person/)

    const person = fakeCtx('allowed-once')
    registerApprenticeTools(person, hostOf(skills, { yes: true }))
    const yes = await person.tools.get('apprentice_learn').execute({ ...GOOD }, exec)
    assert.equal(yes.ok, true, yes.message)
    assert.match(yes.message, /skill catalog/)
    assert.equal(listSkills(skills).length, 1)
  } finally {
    await rm(skills, { recursive: true, force: true })
  }
})

test('a copy is refused before any card is shown', async () => {
  const { skills } = await scratch()
  try {
    const draft = checkDraft(GOOD)
    assert.ok('draft' in draft)
    writeSkill(skills, draft.draft)
    const ctx = fakeCtx('allowed-once')
    registerApprenticeTools(ctx, hostOf(skills))
    const again = await ctx.tools.get('apprentice_learn').execute({ ...GOOD }, exec)
    assert.equal(again.ok, false)
    assert.match(again.message, /already covered/)
    assert.equal(ctx.state.asked, 0)
  } finally {
    await rm(skills, { recursive: true, force: true })
  }
})

test('apprentice_skills lists and filters', async () => {
  const { skills } = await scratch()
  try {
    const ctx = fakeCtx()
    registerApprenticeTools(ctx, hostOf(skills))
    assert.match((await ctx.tools.get('apprentice_skills').execute({}, exec)).message, /No skills captured yet/)
    writeSkill(skills, { name: 'morning-room-tile', description: 'Make a tile bigger.', body: '# a' })
    writeSkill(skills, { name: 'relay-diagram', description: 'Draw the relay architecture.', body: '# b' })
    const all = await ctx.tools.get('apprentice_skills').execute({}, exec)
    assert.match(all.message, /2 skills/)
    const one = await ctx.tools.get('apprentice_skills').execute({ query: 'morning' }, exec)
    assert.match(one.message, /morning-room-tile/)
    assert.doesNotMatch(one.message, /relay-diagram/)
  } finally {
    await rm(skills, { recursive: true, force: true })
  }
})

test('only Dan, and only with an agent session', async () => {
  const { skills } = await scratch()
  try {
    const notDan = fakeCtx()
    registerApprenticeTools(notDan, hostOf(skills, { dan: false }))
    assert.match((await notDan.tools.get('apprentice_learn').execute({ ...GOOD }, exec)).message, /Only Dan/)

    const ctx = fakeCtx()
    registerApprenticeTools(ctx, hostOf(skills))
    await assert.rejects(
      ctx.tools.get('apprentice_learn').execute({ ...GOOD }, { agent: undefined, callId: 'c', signal: new AbortController().signal }),
      /needs an agent session/,
    )
  } finally {
    await rm(skills, { recursive: true, force: true })
  }
})
