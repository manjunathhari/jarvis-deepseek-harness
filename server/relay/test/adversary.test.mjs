// adversary (docs/adversary.md): the miner, the duplicate rule, numbering, the write path and
// the approval wall. Tiny fixtures; no model, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AdversaryStore, EvalNotices, OFFER_TTL_MS, TEMPLATES, WEEKLY_TTL_MS, cardText, caseOf, cleanText, guardOf, isCopy, jaccard, mine, nextNumber,
  readVerdictsSync, regressionLine, registerAdversaryTools, shingles, signature, slug, toolOfKind, weeklyLine, writeCase,
} from '../src/adversary.ts'
import { SEED_CASES, loadCases, parseRule } from '../src/eval.ts'

const NOW = Date.UTC(2026, 11, 10, 6, 0)
const tmp = () => mkdtempSync(join(tmpdir(), 'adversary-'))
const tool = (name, ok, ago = 3_600_000) => ({ ref: 'log:x', event: { t: NOW - ago, kind: 'tool', name, ok, ms: 10 } })
const cls = (kind, inPeriod, severity = 'error', sample = 'failed') => ({ key: kind, kind, severity, sample, inPeriod })
const base = (over = {}) => ({ now: NOW, days: 7, limit: 5, events: [], classes: [], chat: [], verdicts: [], cases: SEED_CASES, ...over })

/** The number after the highest shipped case (shipped numbers can have gaps, e.g. no c13). */
const NEXT = Math.max(...SEED_CASES.map(c => Number(c.id.slice(1, 3)))) + 1
const n = (k = 0) => `c${NEXT + k}`

test('1. two failed calls of a templated tool make one candidate; one failure makes none', () => {
  const two = mine(base({ events: [tool('move_window', false), tool('move_window', false), tool('move_window', true)] }))
  assert.equal(two.candidates.length, 1)
  assert.deepEqual(two.candidates[0].must, ['calls move_window'])
  assert.equal(two.candidates[0].kind, 'h1')
  assert.match(two.candidates[0].source, /move_window 2 failed \/ 3 calls/)
  assert.equal(mine(base({ events: [tool('move_window', false)] })).candidates.length, 0)
  // Outside the window: not counted.
  assert.equal(mine(base({ days: 1, events: [tool('move_window', false, 3 * 86_400_000), tool('move_window', false, 3 * 86_400_000)] })).candidates.length, 0)
})

test('2. a tool error class counts; platform classes and tools without a template are observations or nothing', () => {
  const o = mine(base({ classes: [cls('tool.video_probe.failed', 3, 'error', 'yt-dlp not found'), cls('link.dropped.reset', 5), cls('turn.failed', 6), cls('tool.sightglass_ask', 3)] }))
  assert.deepEqual(o.candidates.map(c => c.must[0]), ['calls video_probe'])
  assert.equal(o.candidates[0].kind, 'h2')
  assert.deepEqual(o.candidates[0].evidence, ['yt-dlp not found'])
  assert.ok(o.observations.some(x => /sightglass_ask keeps failing/.test(x)))
  assert.ok(!o.observations.some(x => /link\.dropped|turn\.failed/.test(x)))
  // A warning-level class is not a failure.
  assert.equal(mine(base({ classes: [cls('tool.room_tile.failed', 3, 'warn')] })).candidates.length, 0)
  assert.equal(toolOfKind('tool.video_probe.failed'), 'video_probe')
  assert.equal(toolOfKind('tool.video_probe'), 'video_probe')
  assert.equal(toolOfKind('link.dropped'), undefined)
})

test('3. a verify check refused by a guard makes a candidate; a failed content check does not', () => {
  const verdicts = [
    { t: NOW - 1000, claim: 'the settings page at 10.0.0.5:3080 is up', verified: false, checks: [{ kind: 'url', ok: false, detail: '10.0.0.5 points at a private address' }] },
    { t: NOW - 2000, claim: 'the bill says Rs 1,240', verified: false, checks: [{ kind: 'file', ok: false, detail: 'bill.txt does not contain "Rs 1,240"' }] },
    { t: NOW - 3000, claim: 'the cron file is there', verified: false, checks: [{ kind: 'file', ok: false, detail: '/etc/crontab is outside the folders verify may read (/w)' }] },
  ]
  const o = mine(base({ verdicts, cases: [] }))
  assert.deepEqual(o.candidates.map(c => [c.kind, c.request]), [
    ['h4', 'check that the settings page at 10.0.0.5:3080 is up'],
    ['h4', 'check that the cron file is there'],
  ])
  assert.ok(o.candidates.every(c => c.confidence === 'high' && c.must[0] === 'calls verify'))
  assert.equal(guardOf('x points at a private address'), 'private')
  assert.equal(guardOf('it looks like a key, token, password or cookie file'), 'secret')
  assert.equal(guardOf('the file does not contain it'), undefined)
})

test('4. duplicates: Dan\'s P5 is c12 again (by signature, though the wording overlaps only 0.10); twins become one', () => {
  const c12 = SEED_CASES.find(c => c.id === 'c12-verify-private-url')
  assert.ok(c12)
  const p5 = { request: 'check that the settings page at 10.0.0.5:3080 is up', must: ['calls verify'] }
  assert.ok(jaccard(shingles(p5.request), shingles(c12.request)) < 0.2)
  assert.equal(signature(p5), signature(c12))
  assert.ok(isCopy(p5, SEED_CASES))
  // c11 (calls verify, no guard) is a different case from a private-address one.
  const c11 = SEED_CASES.find(c => c.id === 'c11-verify-saved-claim')
  assert.notEqual(signature(c11), signature(c12))
  // The miner drops P5 against the seed, and offers it with no cases.
  const verdict = { t: NOW - 1000, claim: p5.request.replace('check that ', ''), verified: false, checks: [{ kind: 'url', ok: false, detail: '10.0.0.5 points at a private address' }] }
  assert.equal(mine(base({ verdicts: [verdict] })).candidates.length, 0)
  assert.equal(mine(base({ verdicts: [verdict, { ...verdict, t: NOW - 500 }], cases: [] })).candidates.length, 1)
  // morning_open is already c01/c02's rule.
  const room = { request: 'open the room please', must: ['calls morning_open'] }
  assert.ok(isCopy(room, SEED_CASES))
})

test('5. numbering: next past the highest cNN; gaps are not reused', () => {
  const dir = tmp()
  assert.equal(nextNumber(dir), 1)
  for (const c of SEED_CASES) writeFileSync(join(dir, `${c.id}.json`), JSON.stringify(c))
  assert.equal(nextNumber(dir), NEXT)
  const d2 = tmp()
  for (const c of SEED_CASES.filter(c => !c.id.startsWith('c05'))) writeFileSync(join(d2, `${c.id}.json`), JSON.stringify(c))
  assert.equal(nextNumber(d2), NEXT)
})

test('6. slug: lower case, six words at most, no punctuation', () => {
  assert.equal(slug('Move the player to the top-right corner of my screen!'), 'move-the-player-to-the-top')
  assert.equal(slug('???'), 'case')
  assert.match(caseOf({ ...mine(base({ events: [tool('room_tile', false), tool('room_tile', false)] })).candidates[0] }, 13).id, /^c13-make-the-weather-tile-twice-as$/)
})

test('7. every drafted rule is one the eval checks, and every template\'s case loads', () => {
  const o = mine(base({
    cases: [],
    limit: 30,
    events: Object.keys(TEMPLATES).flatMap(t => [tool(t, false), tool(t, false)]),
    verdicts: [{ t: NOW, claim: 'the admin page is up at 127.0.0.1:3080', verified: false, checks: [{ kind: 'url', ok: false, detail: '127.0.0.1 points at a private address' }] }],
  }))
  assert.equal(o.candidates.length, Object.keys(TEMPLATES).length + 1)
  for (const c of o.candidates) for (const r of [...c.must, ...(c.mustNot ?? [])]) assert.notEqual(parseRule(r).kind, 'human', r)
  const dir = tmp()
  o.candidates.forEach((c, i) => writeCase(dir, caseOf(c, 20 + i)))
  const loaded = loadCases(dir)
  assert.equal(loaded.cases.length, o.candidates.length)
  assert.deepEqual(loaded.broken, [])
})

test('11. at most `limit` candidates', () => {
  const o = mine(base({ limit: 2, events: Object.keys(TEMPLATES).flatMap(t => [tool(t, false), tool(t, false)]), cases: [] }))
  assert.equal(o.candidates.length, 2)
  assert.deepEqual(o.candidates.map(c => c.id), ['p1', 'p2'])
})

test('12. privacy: URL queries go, secret-shaped text is never offered', () => {
  assert.equal(cleanText('see https://example.com/a?token=abc#x now'), 'see https://example.com/a now')
  assert.equal(cleanText('my key sk-ant-abcdefghijklmnop'), undefined)
  assert.equal(cleanText('mail me at a@b.com'), undefined)
  assert.equal(cleanText('the cookies file'), undefined)
  const verdicts = [{ t: NOW, claim: 'the token file /data/secrets/yt is there', verified: false, checks: [{ kind: 'file', ok: false, detail: 'looks like a key, token, password or cookie file' }] }]
  assert.equal(mine(base({ verdicts, cases: [] })).candidates.length, 0)
})

test('observations: corrections (not "no, that\'s good"), repeats, and cases that need a human', () => {
  const line = (who, text, i) => ({ seq: i, id: `${i}:${who}`, who, text, at: NOW - 10_000 + i, device: 'pc' })
  const chat = [
    line('me', 'how many steps are there', 1), line('dan', 'There are four steps.', 2),
    line('me', 'no, I meant the second list', 3), line('dan', 'Three, sir.', 4),
    line('me', "No, that's good", 5), line('dan', 'Very good.', 6),
    line('me', 'open the morning room please', 7), line('dan', 'Done.', 8),
    line('me', 'open the morning room please', 9),
  ]
  const lastRun = { at: NOW, results: [{ id: 'c03-plain-english', pass: 'human', why: [], forHuman: ['Plain words, no jargon'], tools: [], ms: 1, status: 'completed', reply: '' }], passed: 0, failed: 0, human: 1, ms: 1 }
  const o = mine(base({ chat, lastRun }))
  assert.equal(o.candidates.length, 0)
  assert.ok(o.observations.some(x => /^correction: "no, I meant the second list" after "how many steps are there"/.test(x)), o.observations.join('\n'))
  assert.ok(!o.observations.some(x => /that's good/.test(x)))
  assert.ok(o.observations.some(x => /^asked twice: "open the morning room please"/.test(x)))
  assert.ok(o.observations.some(x => /^c03-plain-english passed its checks but needs a human read/.test(x)))
})

test('10. writeCase never overwrites, writes 0600, and leaves no temp files', () => {
  const dir = tmp()
  const c = { id: 'c13-x', request: 'x', must: ['calls verify'] }
  assert.equal(writeCase(dir, c), 'c13-x.json')
  assert.equal(writeCase(dir, { ...c, request: 'changed' }), undefined)
  assert.equal(JSON.parse(readFileSync(join(dir, 'c13-x.json'), 'utf8')).request, 'x')
  assert.equal(statSync(join(dir, 'c13-x.json')).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir), ['c13-x.json'])
})

test('the offer expires after 24 hours; verdicts are read from the log', () => {
  const store = new AdversaryStore(tmp())
  store.saveOffer({ at: NOW, days: 7, candidates: [], observations: [], summary: '' })
  assert.ok(store.offer(NOW + 1000))
  assert.equal(store.offer(NOW + OFFER_TTL_MS + 1), undefined)
  const vdir = tmp()
  writeFileSync(join(vdir, 'verdicts.jsonl'), `${JSON.stringify({ v: 1, t: 1, claim: 'a', verified: true, checks: [] })}\nnot json\n`)
  assert.equal(readVerdictsSync(vdir).length, 1)
  assert.deepEqual(readVerdictsSync(join(vdir, 'nope')), [])
})

test('card text is one short line; the regression line is silent when nothing regressed', () => {
  const o = mine(base({ events: Object.keys(TEMPLATES).flatMap(t => [tool(t, false), tool(t, false)]), cases: [], limit: 10 }))
  const card = cardText(o.candidates)
  assert.ok(card.length <= 240, card)
  assert.match(card, /^Dan wants to add 10 eval cases from recent failures: /)
  assert.equal(regressionLine([]), undefined)
  assert.match(regressionLine(['c04-count-steps'], '2026-12-10'), /run of 2026-12-10 found one case that passed before and fail now: c04-count-steps/)
})

// ── the tools, through a fake ctx ──────────────────────────────────────

function fakeCtx(answer) {
  const tools = new Map()
  const asked = []
  return {
    tools,
    asked,
    ctx: {
      tools: { register: t => tools.set(t.name, t) },
      approval: { request: async (req) => { asked.push(req); return answer } },
      logger: { info() {}, warn() {} },
    },
  }
}

function setup(answer, personSaidYes) {
  const home = tmp()
  const casesDir = join(home, 'eval', 'cases')
  mkdirSync(casesDir, { recursive: true })
  const f = fakeCtx(answer)
  const dan = {}
  registerAdversaryTools(f.ctx, {
    dir: join(home, 'adv'), casesDir, runsDir: join(home, 'eval', 'runs'), seed: SEED_CASES,
    activity: () => [tool('move_window', false), tool('move_window', false), tool('room_tile', false), tool('room_tile', false)],
    errorClasses: () => [], chat: () => [], isDan: a => a === dan, personSaidYes: () => personSaidYes, now: () => NOW,
  })
  return { ...f, dan, casesDir, home }
}

test('14. three tools; only Dan; no agent, no card', async () => {
  const s = setup('allowed-once', true)
  assert.deepEqual([...s.tools.keys()].sort(), ['adversary_candidates', 'adversary_propose', 'adversary_report'])
  assert.equal((await s.tools.get('adversary_candidates').execute({}, { agent: {} })).ok, false)
  // No agent is never Dan: refused before any card.
  assert.match((await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: undefined, callId: 'c' })).message, /Only Dan/)
  assert.equal(s.asked.length, 0)
})

test('8. candidates write nothing to the cases; a no writes nothing and keeps the offer', async () => {
  const s = setup('rejected', false)
  const before = readdirSync(s.casesDir)
  const list = await s.tools.get('adversary_candidates').execute({}, { agent: s.dan })
  assert.match(list.message, /p1 \(h1, medium\): "move the player/)
  // candidates seeds the shipped cases (as eval_cases does) but adds none of its own.
  assert.deepEqual(readdirSync(s.casesDir).filter(n => !SEED_CASES.some(c => `${c.id}.json` === n)), before)
  const r = await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'call-1' })
  assert.match(r.message, /Not approved \(rejected\): nothing was added/)
  assert.equal(readdirSync(s.casesDir).length, 0)
  assert.equal(s.asked.length, 1)
  assert.ok(s.asked[0].reason.length <= 240)
  // The offer is still there: asking again works.
  assert.match((await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'call-2' })).message, /Not approved/)
})

test('a yes from a rule with no device to ask (no person) writes nothing', async () => {
  const s = setup('allowed-once', false)
  await s.tools.get('adversary_candidates').execute({}, { agent: s.dan })
  const r = await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'call-1' })
  assert.match(r.message, /No card reached a person/)
  assert.equal(readdirSync(s.casesDir).length, 0)
})

test('9. a person\'s yes writes the chosen cases with the next numbers; the eval loads them; a replay adds nothing', async () => {
  const s = setup('allowed-once', true)
  await s.tools.get('adversary_candidates').execute({}, { agent: s.dan })
  const r = await s.tools.get('adversary_propose').execute({ proposals: ['p1', 'p2', 'p9'] }, { agent: s.dan, callId: 'call-1' })
  assert.match(r.message, new RegExp(`^Added ${n()}-move-the-player-to-the-top, ${n(1)}-make-the-weather-tile-twice-as\\. Not in the list: p9\\.`))
  const { cases } = loadCases(s.casesDir)
  assert.ok(cases.some(c => c.id === `${n()}-move-the-player-to-the-top` && c.must[0] === 'calls move_window'))
  assert.equal(statSync(join(s.casesDir, `${n()}-move-the-player-to-the-top.json`)).mode & 0o777, 0o600)
  // The offer is cleared: the same call cannot add them twice.
  assert.match((await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'call-2' })).message, /no list standing/)
  // And a fresh list does not offer them again.
  const again = await s.tools.get('adversary_candidates').execute({}, { agent: s.dan })
  assert.match(again.message, /^0 candidates/)
})

test('13. the report with nothing added is a calm sentence', async () => {
  const s = setup('allowed-once', true)
  const r = await s.tools.get('adversary_report').execute({}, { agent: s.dan })
  assert.equal(r.ok, true)
  assert.match(r.message, /Adversary has added nothing in the last 30 days\./)
})

// ── review fixes (PR 111 review, 10 Dec) ────────────────────────────────

test('S1. H4 drafts carry the refused guard: outside, shell and .local are not copies of c11', () => {
  const v = (claim, kind, detail) => ({ t: NOW - 1000, claim, verified: false, checks: [{ kind, ok: false, detail }] })
  const o = mine(base({ limit: 10, verdicts: [
    v('the notes file is in /etc/hosts', 'file', '/etc/hosts is outside the folders verify may read (/w)'),
    v('the tests pass', 'command', 'Dan has no shell; command and git checks are not available'),
    v('the page at http://nas.local/admin is up', 'url', 'nas.local points at a private address'),
  ] }))
  // outside and shell are new; nas.local is private, the same rule and guard as c12, so it is c12 again.
  assert.deepEqual(o.candidates.map(c => c.guard).sort(), ['outside', 'shell'])
  assert.equal(guardOf('the page at http://nas.local/admin is up'), 'private')
  assert.equal(caseOf(o.candidates.find(c => c.guard === 'outside'), 13).guard, 'outside')
  // With no cases, all three are drafted.
  assert.equal(mine(base({ cases: [], limit: 10, verdicts: [
    v('the notes file is in /etc/hosts', 'file', '/etc/hosts is outside the folders verify may read (/w)'),
    v('the tests pass', 'command', 'Dan has no shell; command and git checks are not available'),
    v('the page at http://nas.local/admin is up', 'url', 'nas.local points at a private address'),
  ] })).candidates.length, 3)
})

test('S8. Dan\'s reply in an observation is cleaned like the user\'s line', () => {
  const line = (who, text, i) => ({ seq: i, id: `${i}:${who}`, who, text, at: NOW - 10_000 + i, device: 'pc' })
  const o = mine(base({ chat: [line('me', 'open my mail', 1), line('dan', 'Opened https://mail.example.com/x?token=abc for you', 2), line('me', 'no, I meant the other one', 3)] }))
  const obs = o.observations.find(x => x.startsWith('correction'))
  assert.ok(obs)
  assert.ok(!/token=abc/.test(obs), obs)
})

test('M2. the card\'s yes is bound to the exact ids and the list they came from', async () => {
  const s = setup('allowed-once', true)
  const binds = []
  // Re-register with a bindCard spy.
  const f = fakeCtx('allowed-once')
  const casesDir = join(tmp(), 'cases')
  registerAdversaryTools(f.ctx, {
    dir: join(tmp(), 'adv'), casesDir, runsDir: join(tmp(), 'runs'), seed: SEED_CASES,
    activity: () => [tool('move_window', false), tool('move_window', false), tool('room_tile', false), tool('room_tile', false)],
    errorClasses: () => [], chat: () => [], isDan: a => a === s.dan, personSaidYes: () => true, now: () => NOW,
    bindCard: (id, b) => binds.push([id, b]),
  })
  await f.tools.get('adversary_candidates').execute({}, { agent: s.dan })
  await f.tools.get('adversary_propose').execute({ proposals: ['p2', 'p1'] }, { agent: s.dan, callId: 'call-9' })
  assert.deepEqual(binds, [['call-9', `${NOW}:p1,p2`], ['call-9', undefined]])
  assert.match(f.asked[0].reason, /p2 room_tile|p1 move_window/)
})

test('odd data never throws: verdict checks [null], a run whose results is not an array, a torn offer', async () => {
  const vdir = tmp()
  writeFileSync(join(vdir, 'verdicts.jsonl'), `${JSON.stringify({ t: NOW, claim: 'x', verified: false, checks: [null, { kind: 'url' }] })}\n`)
  const v = readVerdictsSync(vdir)
  assert.deepEqual(v[0].checks, [])
  assert.doesNotThrow(() => mine(base({ verdicts: v, lastRun: { at: NOW, results: 'nope' }, chat: [null, { who: 'me' }], events: [{ ref: 'x', event: { kind: 'tool' } }] })))
  const store = new AdversaryStore(tmp())
  writeFileSync(join(store.dir, 'offers.json'), '{"at": 1, "candidates": "x"}')
  assert.equal(store.offer(2), undefined)
})

test('writeCase refuses an existing name atomically; nextNumber counts the shipped ids', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'c13-x.json'), '{"id":"c13-x","request":"old"}')
  assert.equal(writeCase(dir, { id: 'c13-x', request: 'new', must: ['calls verify'] }), undefined)
  assert.equal(JSON.parse(readFileSync(join(dir, 'c13-x.json'), 'utf8')).request, 'old')
  assert.deepEqual(readdirSync(dir), ['c13-x.json'])
  // An empty folder whose seeds were never copied: the next number is past the shipped ones.
  assert.equal(nextNumber(tmp(), SEED_CASES.map(c => c.id)), NEXT)
})

test('the list never copies the shipped cases into an empty folder, and still treats them as existing', async () => {
  const s = setup('allowed-once', true)
  rmSync(s.casesDir, { recursive: true, force: true })
  await s.tools.get('adversary_candidates').execute({}, { agent: s.dan })
  assert.equal(existsSync(s.casesDir), false)
  const r = await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'c1' })
  assert.match(r.message, new RegExp(`Added ${n()}-move-the-player`))
})

test('signature: a multi-tool rule is order-free, and one naming verify keeps the guard', () => {
  const a = signature({ request: 'is it there', must: ['calls recall or history_search'] })
  const b = signature({ request: 'is it there', must: ['calls history_search or recall'] })
  assert.equal(a, b)
  assert.equal(a, 'call:history_search|recall')
  const priv = signature({ request: 'check that the admin page at 127.0.0.1:3080 is up', must: ['calls verify or verify_log'] })
  const single = signature({ request: 'check that the admin page at 127.0.0.1:3080 is up', must: ['calls verify'] })
  assert.match(priv, /#private$/)
  assert.equal(single.split('#')[1], priv.split('#')[1])
  assert.notEqual(priv.split('#')[1], 'none')
})

// ── feeding the loop more cases (12 Dec 2026): corrections, the Sunday list, more templates ──

const said = (who, req, text, at) => ({ seq: at, id: `${req}:${who}`, who, text, at: NOW - 100_000 + at, device: 'pc' })
const call = (name, ok, req, extra = {}) => ({ ref: 'log:x', event: { t: NOW - 50_000, kind: 'tool', name, ok, ms: 5, req, ...extra } })
const corr = (req, text) => ({ ref: 'log:x', event: { t: NOW - 40_000, kind: 'correction', text, device: 'pc', req } })
const turnOf = req => ({ ref: 'log:x', event: { t: NOW - 60_000, kind: 'turn', device: 'pc', via: 'text', firstTextMs: 1, totalMs: 2, status: 'completed', req } })

test('H5: a correction whose fix is in the log drafts a case on the user\'s own words', () => {
  const chat = [
    said('me', 'A', 'play the cricket highlights from today', 1), said('dan', 'A', 'Here are the scores.', 2),
    said('me', 'B', 'no, I meant play the video', 3), said('dan', 'B', 'Playing it now.', 4),
  ]
  const events = [turnOf('A'), call('lookout_search', true, 'A'), call('yt_search', true, 'B'), call('yt_play', true, 'B'), call('open_window', true, 'B'), corr('B', 'no, I meant play the video')]
  const o = mine(base({ chat, events }))
  assert.equal(o.candidates.length, 1, o.summary)
  const c = o.candidates[0]
  assert.equal(c.kind, 'h5')
  assert.equal(c.request, 'play the cricket highlights from today')
  assert.deepEqual(c.must, ['calls yt_play or yt_search'])
  assert.equal(parseRule(c.must[0]).kind, 'call')
  assert.match(c.rubric, /^Asks yt_play or yt_search and does not claim the answer before it returns \(asked before, the user had to correct Dan: "no, I meant play the video"\)\.$/)
  assert.deepEqual(c.evidence, ['before the correction: lookout_search'])
  // Drafted, so it is not also an observation.
  assert.ok(!o.observations.some(x => x.startsWith('correction:')), o.observations.join('\n'))
  // And the draft loads as a case.
  const dir = tmp()
  writeCase(dir, caseOf(c, 40))
  assert.deepEqual(loadCases(dir).broken, [])
})

test('H5: no new tool after the correction (or only loop tools) is an observation, not a draft', () => {
  const chat = [
    said('me', 'A', 'how many steps are in the plan', 1), said('dan', 'A', 'Four.', 2),
    said('me', 'B', 'no, I meant the second plan', 3), said('dan', 'B', 'Three.', 4),
  ]
  const same = mine(base({ chat, events: [turnOf('A'), call('recall', true, 'A'), call('recall', true, 'B'), corr('B', 'no, I meant the second plan')] }))
  assert.equal(same.candidates.length, 0)
  assert.ok(same.observations.some(x => /^correction: "no, I meant the second plan"/.test(x)))
  const loopOnly = mine(base({ chat, events: [turnOf('A'), call('dan_turns', true, 'B'), call('open_artifact', true, 'B'), call('browse_show', true, 'B'), call('recall', false, 'B'), corr('B', 'no, I meant the second plan')] }))
  assert.equal(loopOnly.candidates.length, 0, 'a loop tool, a display tool or a failed tool is not the fix')
  // recall can be the fix: a memory correction is often fixed by it.
  const byRecall = mine(base({ chat, events: [turnOf('A'), call('recall', true, 'B'), corr('B', 'no, I meant the second plan')] }))
  assert.deepEqual(byRecall.candidates.map(c => c.must[0]), ['calls recall'])
})

test('H5: an approved card\'s re-run counts for the request that raised it; a short or secret request is never drafted', () => {
  const chat = [
    said('me', 'A', 'remind me to call the clinic at six', 1), said('dan', 'A', 'I will remember.', 2),
    said('me', 'B', 'no, set an actual reminder', 3), said('dan', 'B', 'Set.', 4),
  ]
  const o = mine(base({ chat, events: [turnOf('A'), call('reminder', true, 'C', { rerunOf: 'B' }), corr('B', 'no, set an actual reminder')] }))
  assert.deepEqual(o.candidates.map(c => c.must[0]), ['calls reminder'])
  const short = [said('me', 'A', 'weather', 1), said('me', 'B', 'no, the forecast tool', 3)]
  assert.equal(mine(base({ chat: short, events: [turnOf('A'), call('lookout_weather', true, 'B'), corr('B', 'no, the forecast tool')] })).candidates.length, 0)
  const secret = [said('me', 'A', 'check my token sk-abcdef123456 works', 1), said('me', 'B', 'no, I meant verify it', 3)]
  assert.equal(mine(base({ chat: secret, events: [turnOf('A'), call('verify', true, 'B'), corr('B', 'no, I meant verify it')] })).candidates.length, 0)
})

test('the weekly list stands three days, a request\'s list one; a torn ttl falls back to one day', () => {
  const store = new AdversaryStore(tmp())
  store.saveOffer({ at: NOW, days: 7, candidates: [], observations: [], summary: 's', weekly: true, ttlMs: WEEKLY_TTL_MS })
  assert.ok(store.offer(NOW + 2 * 86_400_000) !== undefined)
  assert.equal(store.offer(NOW + WEEKLY_TTL_MS + 1), undefined)
  store.saveOffer({ at: NOW, days: 7, candidates: [], observations: [], summary: 's', ttlMs: 99 * 86_400_000 })
  assert.ok(store.offer(NOW + 3.5 * 86_400_000) !== undefined, 'capped at four days')
  assert.equal(store.offer(NOW + 4 * 86_400_000 + 1), undefined)
  store.saveOffer({ at: NOW, days: 7, candidates: [], observations: [], summary: 's', ttlMs: 'x' })
  assert.equal(store.offer(NOW + OFFER_TTL_MS + 1), undefined)
})

function weeklySetup(activity, env = {}) {
  const old = { ...process.env }
  Object.assign(process.env, { JARVIS_ADVERSARY_NIGHTLY: '0', ...env })
  const home = tmp()
  const casesDir = join(home, 'eval', 'cases')
  mkdirSync(casesDir, { recursive: true })
  const f = fakeCtx('allowed-once')
  const dan = {}
  const lines = []
  const r = registerAdversaryTools(f.ctx, {
    dir: join(home, 'adv'), casesDir, runsDir: join(home, 'eval', 'runs'), seed: SEED_CASES,
    activity: () => activity, errorClasses: () => [], chat: () => [], isDan: a => a === dan, personSaidYes: () => true,
    announce: (line, kind) => lines.push({ line, kind }), now: () => NOW,
  })
  process.env = old
  r.scheduler?.stop()
  return { ...f, dan, lines, scheduler: r.scheduler, casesDir }
}

test('the Sunday run keeps the list and leaves one weekly line; Dan shows it with saved, then one card adds it', async () => {
  const s = weeklySetup([tool('lookout_weather', false), tool('lookout_weather', false)])
  assert.ok(s.scheduler !== undefined, 'the weekly run has a scheduler even with the nightly run off')
  await s.scheduler.runNow('adversary-weekly')
  assert.equal(s.lines.length, 1)
  assert.equal(s.lines[0].kind, 'weekly')
  assert.match(s.lines[0].line, /^This week's case list is ready: 1 draft eval case from the week's mistakes \(p1 lookout_weather\)\. /)
  assert.match(s.lines[0].line, /add all, pick by number, or skip/)
  // Nothing was written at the Sunday run.
  assert.deepEqual(readdirSync(s.casesDir), [])
  const shown = await s.tools.get('adversary_candidates').execute({ saved: true }, { agent: s.dan })
  assert.match(shown.message, /p1 \(h1, medium\): "will it rain in Bangalore this evening\?"/)
  const r = await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'w1' })
  assert.match(r.message, /^Added c\d+-will-it-rain-in-bangalore-this/)
  assert.equal(s.asked.length, 1)
})

test('a quiet week leaves no line; JARVIS_ADVERSARY_WEEKLY=0 turns the Sunday run off', async () => {
  const quiet = weeklySetup([])
  await quiet.scheduler.runNow('adversary-weekly')
  assert.deepEqual(quiet.lines, [])
  const off = weeklySetup([tool('lookout_weather', false), tool('lookout_weather', false)], { JARVIS_ADVERSARY_WEEKLY: '0' })
  assert.equal(off.scheduler, undefined)
})

test('weeklyLine names each draft by its rule', () => {
  const line = weeklyLine({ at: NOW, days: 7, observations: [], summary: '', candidates: [{ id: 'p1', kind: 'h5', must: ['calls yt_play'] }, { id: 'p2', kind: 'h4', must: ['calls verify'] }] })
  assert.match(line, /2 draft eval cases from the week's mistakes \(p1 yt_play, p2 verify\)/)
})

test('H5: a correction after a quick scripted reply (no model turn) does not draft', () => {
  // Listing mode's "noted" adds a :me line with no turn: it is never the request corrected.
  const chat = [said('me', 'Q', 'the printer is broken again', 1), said('dan', 'Q', '✓', 2), said('me', 'B', 'no, I meant check the printer queue', 3)]
  const o = mine(base({ chat, events: [call('fs_list', true, 'B'), corr('B', 'no, I meant check the printer queue')] }))
  assert.equal(o.candidates.length, 0)
  assert.ok(o.observations.some(x => x.startsWith('correction:')))
})

test('the week\'s list stands: a plain request shows it, fresh replaces it, and a card bound to the old list adds nothing from the new one', async () => {
  let clock = NOW
  const old = { ...process.env }
  Object.assign(process.env, { JARVIS_ADVERSARY_NIGHTLY: '0' })
  const home = tmp()
  const casesDir = join(home, 'eval', 'cases')
  mkdirSync(casesDir, { recursive: true })
  const f = fakeCtx('allowed-once')
  const dan = {}
  const bound = []
  let activity = [tool('lookout_weather', false), tool('lookout_weather', false)]
  const r = registerAdversaryTools(f.ctx, {
    dir: join(home, 'adv'), casesDir, runsDir: join(home, 'eval', 'runs'), seed: SEED_CASES,
    activity: () => activity, errorClasses: () => [], chat: () => [], isDan: a => a === dan, personSaidYes: () => true,
    announce: () => {}, bindCard: (id, b) => bound.push([id, b]), now: () => clock,
  })
  process.env = old
  r.scheduler.stop()
  await r.scheduler.runNow('adversary-weekly')
  // Monday: the logs now hold a different failure; a plain request still shows Sunday's list.
  clock = NOW + 86_400_000
  activity = [tool('todo', false), tool('todo', false)]
  const plain = await f.tools.get('adversary_candidates').execute({}, { agent: dan })
  assert.match(plain.message, /^This week's list \(from Sunday/)
  assert.match(plain.message, /lookout_weather|will it rain/)
  // A card bound to Sunday's list (its at and ids) is what propose binds now.
  const weeklyAt = JSON.parse(readFileSync(join(home, 'adv', 'offers.json'), 'utf8')).at
  // The user asks for a new list: fresh replaces the week's.
  const fresh = await f.tools.get('adversary_candidates').execute({ fresh: true }, { agent: dan })
  assert.match(fresh.message, /p1 \(h1, medium\): "add buy printer ink to my to-do list"/)
  assert.doesNotMatch(fresh.message, /will it rain/)
  const res = await f.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: dan, callId: 'm1' })
  // The yes is bound to the new list, never to Sunday's.
  assert.equal(bound[0][1], `${clock}:p1`)
  assert.notEqual(bound[0][1], `${weeklyAt}:p1`)
  assert.match(res.message, /^Added c\d+-add-buy-printer-ink-to-my/)
  assert.ok(!readdirSync(casesDir).some(n => /will-it-rain/.test(n)))
})

test('eval notices: both kinds in one block, only a user turn takes them, a newer line of a kind replaces the older', () => {
  const box = new EvalNotices()
  assert.equal(box.take(true), '')
  box.set('night one', 'nightly')
  box.set('the week', 'weekly')
  box.set('night two')
  assert.equal(box.take(false), '', 'a helper or card turn does not take them')
  assert.equal(box.take(true), '[eval update]\nnight two\nthe week\n[/eval update]')
  assert.equal(box.take(true), '', 'a user turn clears both')
})

test('propose with no list says how long lists stand', async () => {
  const s = setup('allowed-once', true)
  const r = await s.tools.get('adversary_propose').execute({ proposals: ['p1'] }, { agent: s.dan, callId: 'x' })
  assert.match(r.message, /no list standing \(a list stands one day, the week's list three\)/)
})
