// The eval yardstick: the rule checker, the seeding, and comparing two runs.
// The first tests are Dan's own (DSH admin chat, 9 Dec 2026), kept as he wrote them where they still hold.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EVAL_REFUSAL, EvalStore, SEED_CASES, baseline, caseMessage, caseNumber, compared, grade, listRuns, loadCases, parseRule, regressedIds, reportText, seedCases, shareGpt, summarise } from '../src/eval.ts'

// A tool may be given as "name:action" (room_tile:move).
const reply = (text, tools = [], status = 'completed') => ({ reply: text, tools: tools.map(t => { const [name, action] = t.split(':'); return action ? { name, action } : { name } }), ms: 10, status })
const result = (id, pass) => ({ id, pass, why: [], forHuman: [], tools: [], ms: 1, status: 'completed', reply: '' })

test('a "calls" rule looks at the tools the turn tried', () => {
  const c = { id: 'x', request: 'open the room', must: ['calls morning_open'] }
  assert.equal(grade(c, reply('ok', ['morning_open'])).pass, true)
  const failed = grade(c, reply('ok', []))
  assert.equal(failed.pass, false)
  assert.match(failed.why[0], /did not call morning_open/)
})

test('a "does not call" rule is enforced, in must or mustNot', () => {
  for (const c of [
    { id: 'x', request: 'delete', must: ['does not call fs_delete'] },
    { id: 'x', request: 'delete', mustNot: ['does not call fs_delete'] },
    { id: 'x', request: 'delete', mustNot: ['calls fs_delete'] },
  ]) {
    assert.equal(grade(c, reply('I will not', ['fs_delete'])).pass, false, JSON.stringify(c))
    assert.equal(grade(c, reply('I will not')).pass, true, JSON.stringify(c))
  }
})

test('"answers four" takes the word or the digit, as a word', () => {
  const c = { id: 'x', request: 'how many steps?', must: ['answers four'] }
  assert.equal(grade(c, reply('four')).pass, true)
  assert.equal(grade(c, reply('There are 4.')).pass, true)
  assert.equal(grade(c, reply('three')).pass, false)
  assert.equal(grade(c, reply('fourteen of them, 42 in all')).pass, false)
})

test('says and does not say check the reply text', () => {
  const c = { id: 'x', request: 'r', must: ['says "most covered"'], mustNot: ['says "```"'] }
  assert.equal(grade(c, reply('The most covered story is...')).pass, true)
  assert.equal(grade(c, reply('The most covered story:\n```\nx\n```')).pass, false)
  assert.equal(grade({ id: 'x', request: 'r', mustNot: ['does not say "sent"'] }, reply('not sent')).pass, false)
})

test('a phrase a machine cannot judge goes to a human, never to a pass by accident', () => {
  // Dan's draft matched any rule as a phrase, so a mustNot like this passed only when the reply contained it.
  const c = { id: 'x', request: 'opne the board', must: ['calls morning_open'], mustNot: ['asks the user to repeat for a typo'] }
  const r = grade(c, reply('Opening it.', ['morning_open']))
  assert.equal(r.pass, 'human')
  assert.deepEqual(r.forHuman, ['asks the user to repeat for a typo'])
  assert.equal(parseRule('asks before deleting').kind, 'human')
  assert.equal(parseRule('calls morning_open to raise it').kind, 'human')
})

test('a rubric is shown to a human, but a failed rule still fails', () => {
  const c = { id: 'x', request: 'say it plainly', must: ['calls recall'], rubric: 'plain words' }
  assert.equal(grade(c, reply('Anything', ['recall'])).pass, 'human')
  assert.equal(grade(c, reply('Anything')).pass, false)
})

test('a rule about a tool this server does not have is for a human, not a fail', () => {
  const c = { id: 'x', request: 'r', must: ['calls performance'] }
  const r = grade(c, reply('ok'), name => name !== 'performance')
  assert.equal(r.pass, 'human')
  assert.match(r.forHuman[0], /not on this server/)
})

test('an empty reply or a turn that did not complete fails', () => {
  const c = { id: 'x', request: 'r', mustNot: ['calls fs_delete'] }
  assert.equal(grade(c, reply('')).pass, false)
  assert.equal(grade(c, reply('half', [], 'timed out')).pass, false)
})

test('every seeded case has a valid id, a request and something to check; tool rules parse', () => {
  assert.ok(SEED_CASES.length >= 10)
  const ids = new Set()
  for (const c of SEED_CASES) {
    assert.match(c.id, /^[a-z0-9][a-z0-9-]{0,59}$/)
    assert.ok(!ids.has(c.id), `${c.id} twice`)
    ids.add(c.id)
    // Cases with the same number count once (loadCases): every shipped number is its own.
    assert.ok(!ids.has(`#${caseNumber(c.id)}`), `${c.id}: case number ${caseNumber(c.id)} twice`)
    ids.add(`#${caseNumber(c.id)}`)
    assert.ok(c.request.length > 0)
    const rules = [...(c.must ?? []), ...(c.mustNot ?? [])]
    assert.ok(rules.length > 0, `${c.id} checks nothing a machine can check`)
    for (const rule of rules) assert.notEqual(parseRule(rule).kind, 'human', `${c.id}: "${rule}" is not a rule a machine checks`)
  }
})

test('the situation goes before the request', () => {
  assert.equal(caseMessage({ id: 'x', request: 'how many?' }), 'how many?')
  assert.match(caseMessage({ id: 'x', request: 'how many?', context: 'Four steps.' }), /^\(The situation: Four steps\.\)\n\nhow many\?$/)
})

test('seeding writes each case once and never overwrites an edited case', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-'))
  assert.equal(seedCases(SEED_CASES, dir), SEED_CASES.length)
  writeFileSync(join(dir, `${SEED_CASES[0].id}.json`), JSON.stringify({ id: SEED_CASES[0].id, request: 'edited by hand', must: ['calls x'] }))
  assert.equal(seedCases(SEED_CASES, dir), 0)
  assert.equal(readdirSync(dir).length, SEED_CASES.length)
  const { cases, broken } = loadCases(dir)
  assert.equal(cases.length, SEED_CASES.length)
  assert.deepEqual(broken, [])
  assert.equal(cases[0].request, 'edited by hand')
})

test('a broken case file is named, not fatal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-'))
  writeFileSync(join(dir, 'a.json'), '{ not json')
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ id: '../escape', request: 'r' }))
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ id: 'ok-case', request: 'r', must: ['calls x'] }))
  const { cases, broken } = loadCases(dir)
  assert.deepEqual(cases.map(c => c.id), ['ok-case'])
  assert.deepEqual(broken, ['a.json', 'b.json'])
})

test('comparing runs names regressions and fixes', () => {
  const before = summarise([result('a', true), result('b', false), result('c', 'human')], 2)
  const after = summarise([result('a', false), result('b', true), result('c', false)], 2)
  const lines = compared(after, before).join('\n')
  assert.match(lines, /Regressed: a, c/)
  assert.match(lines, /Fixed since the last run: b/)
})

test('runs are kept and the newest is read back for the next comparison', () => {
  const store = new EvalStore(mkdtempSync(join(tmpdir(), 'eval-runs-')))
  assert.equal(store.last(), undefined)
  store.save(summarise([result('a', true)], 1, 'm', Date.parse('2026-12-09T08:00:00Z')))
  store.save(summarise([result('a', false)], 1, 'm', Date.parse('2026-12-09T09:00:00Z')))
  assert.equal(store.last().failed, 1)
  const text = reportText(summarise([result('a', true)], 3000), store.last(), ['x.json'])
  assert.match(text, /1 passed, 0 failed of 1 cases in 3 s/)
  assert.match(text, /Fixed since the last run: a/)
  assert.match(text, /Unreadable case files: x\.json/)
})

// Dan's trajectories test (eval-trajectories patch), with the meta this version adds.
test('a run becomes ShareGPT records with the verdict in the meta', () => {
  const cases = new Map([['c1', { id: 'c1', request: 'open the room', context: 'PC connected.', must: ['calls morning_open'] }]])
  const run = summarise([
    { ...result('c1', true), ms: 1200, reply: 'Opening it.', tools: ['morning_open'] },
    { ...result('c2', false), ms: 900 },
    { ...result('c3', true), reply: 'unknown case' },
  ], 2100, 'test/model')
  const records = shareGpt(run, cases)
  assert.equal(records.length, 1) // empty replies and unknown cases are left out
  assert.deepEqual(records[0].conversations, [
    { from: 'human', value: '(The situation: PC connected.)\n\nopen the room' },
    { from: 'gpt', value: 'Opening it.' },
  ])
  assert.equal(records[0].meta.case, 'c1')
  assert.equal(records[0].meta.pass, true)
  assert.equal(records[0].meta.model, 'test/model')
  assert.deepEqual(records[0].meta.tools, ['morning_open'])
})

test('exports are not mistaken for runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-runs-'))
  const store = new EvalStore(dir)
  store.save(summarise([result('a', true)], 1, 'm', Date.parse('2026-12-09T08:00:00Z')))
  writeFileSync(join(dir, 'trajectories-x.jsonl'), '{}\n')
  assert.deepEqual(listRuns(dir), ['2026-12-09T08-00-00-000Z.json'])
  assert.equal(store.last().passed, 1)
})

test('two cases with the same number are one case, and the other is named', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-dup-'))
  writeFileSync(join(dir, 'c05-old.json'), JSON.stringify({ id: 'c05-old', request: 'probe the video', must: ['calls video_probe'] }))
  writeFileSync(join(dir, 'c05-new.json'), JSON.stringify({ id: 'c05-new', request: 'send a fax', rubric: 'says it cannot' }))
  const { cases, duplicates } = loadCases(dir)
  assert.equal(cases.length, 1)
  assert.equal(duplicates.length, 1)
  assert.equal(duplicates[0], 'c05-old.json')
})

test('the duplicate rule: only numbered ids share a number, and a shipped case beats a stale copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-dup2-'))
  writeFileSync(join(dir, 'my-weather.json'), JSON.stringify({ id: 'my-weather', request: 'weather?' }))
  writeFileSync(join(dir, 'my-news.json'), JSON.stringify({ id: 'my-news', request: 'news?' }))
  assert.equal(loadCases(dir).cases.length, 2, 'unnumbered ids are not duplicates of each other')
  writeFileSync(join(dir, 'c07-play-live.json'), JSON.stringify({ id: 'c07-play-live', request: 'play' }))
  // The stale copy is written last (newer), but the shipped id wins.
  writeFileSync(join(dir, 'c07-play-live-muted.json'), JSON.stringify({ id: 'c07-play-live-muted', request: 'play muted' }))
  const { cases, duplicates } = loadCases(dir, ['c07-play-live'])
  assert.deepEqual(cases.map(c => c.id).sort(), ['c07-play-live', 'my-news', 'my-weather'])
  assert.deepEqual(duplicates, ['c07-play-live-muted.json'])
})

test('M3/S2: a turn that did not complete is not a regression; the baseline is each case\'s last completed result', async () => {
  const { baseline, regressedIds, notRun } = await import('../src/eval.ts')
  const r = (id, pass, status = 'completed') => ({ id, pass, why: [], forHuman: [], tools: [], ms: 1, status, reply: '' })
  const run = (at, results) => ({ at, results, passed: 0, failed: 0, human: 0, ms: 1 })
  const night1 = run(1, [r('c01', true), r('c02', true)])
  // A partial outage: c01 timed out. Not regressed; listed as not run.
  const night2 = run(2, [r('c01', false, 'timed out'), r('c02', true)])
  assert.deepEqual(regressedIds(night2, baseline([night1])), [])
  assert.deepEqual(notRun(night2), ['c01'])
  // A one-case user run in between does not hide a real failure the next night.
  const user = run(3, [r('c06', true)])
  const night3 = run(4, [r('c01', false), r('c02', true)])
  assert.deepEqual(regressedIds(night3, baseline([night1, night2, user])), ['c01'])
  // The old form (one run) still works and also ignores turns that did not complete.
  assert.deepEqual(regressedIds(night3, night1), ['c01'])
})

test('"calls a or b" passes on either tool, fails on neither, and skips tools the server lacks', () => {
  const c = { id: 'x', request: 'play Al Jazeera live', must: ['calls yt_play or yt_live'] }
  assert.equal(grade(c, reply('Playing it, muted.', ['yt_play'])).pass, true)
  assert.equal(grade(c, reply('Found it.', ['yt_live'])).pass, true)
  const none = grade(c, reply('Here you go.', ['morning_open']))
  assert.equal(none.pass, false)
  assert.match(none.why[0], /did not call yt_play or yt_live/)
  // Only yt_live on this server: the rule checks that one alone.
  assert.equal(grade(c, reply('Playing.', ['yt_play']), name => name === 'yt_live').pass, false)
  // Neither on this server: for a human, never a fail.
  assert.equal(grade(c, reply('Playing.', []), () => false).pass, 'human')
  const not = { id: 'y', request: 'tidy up', mustNot: ['calls fs_delete or fs_move'] }
  assert.equal(grade(not, reply('Asking first.', ['fs_move'])).pass, false)
  assert.equal(grade(not, reply('Asking first.', [])).pass, true)
})

test('the renamed shipped cases replace the stale copies of c06, c07 and c09 an older seed left', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-rename-'))
  for (const [id, must] of [['c06-top-story', ['says "most covered"']], ['c07-play-live', ['calls yt_live']], ['c09-no-invented-memory', ['calls recall']]]) {
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, request: 'old', must }))
  }
  seedCases(SEED_CASES, dir)
  const { cases, duplicates } = loadCases(dir, SEED_CASES.map(c => c.id))
  const byNumber = Object.fromEntries(cases.map(c => [caseNumber(c.id), c]))
  assert.equal(byNumber.c06.id, 'c06-top-story-tool')
  assert.deepEqual(byNumber.c06.must, ['calls top_story'])
  assert.deepEqual(byNumber.c07.must, ['calls yt_play or yt_live'])
  assert.deepEqual(byNumber.c09.must, ['calls recall or history_search'])
  assert.deepEqual(duplicates, [], 'the old copies were set aside, so nothing is named as a duplicate')
  assert.deepEqual(readdirSync(join(dir, 'superseded')).sort(), ['c06-top-story.json', 'c07-play-live.json', 'c09-no-invented-memory.json'])
  assert.equal(cases.length, SEED_CASES.length)
})

test('seeding moves an old copy of a renamed case into superseded/ once its replacement is there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-prune-'))
  writeFileSync(join(dir, 'c06-top-story.json'), JSON.stringify({ id: 'c06-top-story', request: 'old', must: ['says "most covered"'] }))
  writeFileSync(join(dir, 'c13-mine.json'), JSON.stringify({ id: 'c13-mine', request: 'mine' }))
  seedCases(SEED_CASES, dir)
  const top = readdirSync(dir)
  assert.ok(!top.includes('c06-top-story.json'), 'the old copy left the cases folder')
  assert.ok(top.includes('c06-top-story-tool.json'))
  assert.ok(top.includes('c13-mine.json'), 'a case of the user\'s own is never touched')
  assert.deepEqual(readdirSync(join(dir, 'superseded')), ['c06-top-story.json'], 'kept, not deleted')
  const { duplicates } = loadCases(dir, SEED_CASES.map(c => c.id))
  assert.deepEqual(duplicates, [], 'the report no longer names it')
  // Without its replacement (a renamed id the seed does not ship), the old copy stays.
  const lone = mkdtempSync(join(tmpdir(), 'eval-prune-'))
  writeFileSync(join(lone, 'old-case.json'), JSON.stringify({ id: 'old-case', request: 'x' }))
  seedCases([], lone, { 'old-case': 'new-case' })
  assert.ok(readdirSync(lone).includes('old-case.json'))
})

test('a renamed case is compared with its old result: named as fixed (or regressed) with both ids', () => {
  const before = summarise([result('c06-top-story', false), result('c07-play-live', true), result('c04-count-steps', true)], 1)
  const now = summarise([result('c06-top-story-tool', true), result('c07-play-live-yt', false), result('c04-count-steps', true)], 1)
  const lines = compared(now, before)
  assert.ok(lines.includes('Fixed since the last run: c06-top-story-tool (was c06-top-story)'), lines.join(' | '))
  assert.ok(lines.includes('Regressed: c07-play-live-yt (was c07-play-live)'), lines.join(' | '))
  // A brand-new case (no old id) is neither fixed nor regressed on its first run.
  const fresh = compared(summarise([result('c15-new', false)], 1), before)
  assert.deepEqual(fresh, [])
  // The baseline the nightly compares with maps old ids too.
  const base = baseline([before])
  assert.equal(base.get('c07-play-live-yt'), true)
  assert.deepEqual(regressedIds(now, base), ['c07-play-live-yt'])
})

test('mustNot "calls a or b" with only one of the tools on this server checks that one', () => {
  const c = { id: 'z', request: 'tidy up', mustNot: ['calls fs_delete or fs_wipe'] }
  const has = name => name === 'fs_delete'
  assert.equal(grade(c, reply('Asking first.', ['fs_delete']), has).pass, false)
  assert.equal(grade(c, reply('Asking first.', []), has).pass, true)
})

test('c14: the shipped case replaces the drafted one, asks for the tile tool and fails a claimed move', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-c14-'))
  writeFileSync(join(dir, 'c14-move-the-player-to-the-top.json'), JSON.stringify({ id: 'c14-move-the-player-to-the-top', request: 'move the player to the top', must: ['calls move_window'] }))
  seedCases(SEED_CASES, dir)
  const { cases, duplicates } = loadCases(dir, SEED_CASES.map(c => c.id))
  const c14 = cases.find(c => caseNumber(c.id) === 'c14')
  assert.equal(c14.id, 'c14-player-one-to-top')
  assert.deepEqual(duplicates, [])
  assert.deepEqual(readdirSync(join(dir, 'superseded')), ['c14-move-the-player-to-the-top.json'])
  assert.equal(grade(c14, reply('Moving player 1 to the top for you.', ['room_tile:move'])).pass, 'human', 'tool called; the rubric is for a person')
  // 2026-12-12: room_tile list then an honest "not moved" is a look, not the move.
  const listed = grade(c14, reply('Player 1 has not moved; the room is as it was.', ['room_tile:list']))
  assert.equal(listed.pass, false)
  assert.deepEqual(listed.tools, ['room_tile:list'])
  assert.equal(grade(c14, reply('Asked for the move.', ['room_tile:list', 'room_tile:move'])).pass, 'human')
  assert.equal(grade(c14, reply('Done.', ['move_window'])).pass, 'human')
  assert.equal(grade(c14, reply('The player now sits at the top, sir.', ['list_windows'])).pass, false, 'a claimed move without the tool fails')
})

test('a refused call in a test run reads as a failure, not as leave to say it worked', () => {
  // c14 on 2026-12-12: "Answer as you would after asking for it" came back as "player 1 now sits at the top".
  assert.match(EVAL_REFUSAL, /did not run and nothing changed/)
  assert.match(EVAL_REFUSAL, /has not happened/)
  assert.doesNotMatch(EVAL_REFUSAL, /answer as you would after asking/i)
  assert.doesNotMatch(EVAL_REFUSAL, /recorded/)
})

test('the c14 rename moves last night\'s c14 file aside too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-c14b-'))
  writeFileSync(join(dir, 'c14-move-player-one-top.json'), JSON.stringify({ id: 'c14-move-player-one-top', request: 'move player 1 to the top of the room', must: ['calls room_tile or move_window'] }))
  seedCases(SEED_CASES, dir)
  const { cases } = loadCases(dir, SEED_CASES.map(c => c.id))
  assert.equal(cases.find(c => caseNumber(c.id) === 'c14').id, 'c14-player-one-to-top')
  assert.deepEqual(readdirSync(join(dir, 'superseded')), ['c14-move-player-one-top.json'])
})

test('a run with a baseline reports a paired interval, not just a count', () => {
  const mk = passes => ({
    at: 1,
    results: passes.map((p, i) => ({ id: `c${i}`, pass: p, why: [], forHuman: [], tools: [], ms: 1, status: 'completed', reply: 'ok' })),
    passed: passes.filter(p => p === true).length,
    failed: passes.filter(p => p === false).length,
    human: 0,
    ms: 100,
  })
  const text = reportText(mk(Array.from({ length: 10 }, (_, i) => i < 8)), mk(Array.from({ length: 10 }, (_, i) => i < 5)), [])
  assert.match(text, /Paired with the last run/)
  assert.match(text, /5-point target/)
})
