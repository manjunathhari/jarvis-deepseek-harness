// Unit tests for Local LLM help: the morning review's headline lines written ahead by the
// server's small model (Qwen on Ollama) and checked by Dan (DeepSeek) before they are kept.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  ARCHIVE_DAYS, BriefArchive, Busy, DanCheck, TEST_HEADLINE, healthCheck, KeptLines, MAX_PER_RUN, OllamaWriter, due, lineKey, lineProblem, missing,
  parseNumbered, parseVerdicts, polishReview, runOnce, startMinute, tidy,
} from '../src/local-help.ts'
import { MORNING_DEFAULTS, MorningSettingsStore, checkChange } from '../src/morning-schedule.ts'
import { parseClientFrame } from '../src/protocol.ts'

const ZONE = 'Asia/Kolkata'
const line = (text, extra = {}) => ({ text, item: null, title: '', url: '', source: '', ...extra })
const h = (title, source, item = 0) => line(`${title}, from ${source}.`, { item, title, url: `https://example.com/${item}`, source })
const REVIEW = {
  length: 5, seconds: 75, asOf: 1,
  segments: [
    { kind: 'weather', label: 'Weather', tile: 't-weather', channel: '', lines: [line('Good morning. It is 21 degrees.')] },
    { kind: 'world', label: 'World', tile: 't-world', channel: '', lines: [line('From around the world.'), h('Storm hits coast, 12 dead', 'BBC', 0), h('Talks resume in Geneva', 'NPR', 1)] },
    { kind: 'india', label: 'India', tile: 't-india', channel: '', lines: [line('Here in India.'), h('RBI holds rates', 'The Hindu', 0)] },
    { kind: 'close', label: 'Live TV', tile: 't-player', channel: 'ndtv', lines: [line('That is the morning.')] },
  ],
}
const tmp = () => mkdtempSync(join(tmpdir(), 'local-help-'))
/** 2026-12-11 at hh:mm in India. */
const ist = (hh, mm = 0) => Date.UTC(2026, 11, 11, hh, mm) - 330 * 60_000

test('code check refuses links, markup, chatter, odd lengths and invented numbers', () => {
  assert.equal(lineProblem('A storm has hit the coast, leaving 12 dead, the BBC reports.', 'Storm hits coast, 12 dead', 'BBC'), undefined)
  assert.match(lineProblem('A storm has hit the coast, leaving 15 dead, the BBC reports.', 'Storm hits coast, 12 dead', 'BBC'), /number 15/)
  assert.match(lineProblem('See https://bbc.co.uk for a storm on the coast today.', 'Storm', 'BBC'), /link/)
  assert.match(lineProblem('Sure! Here is the line about the storm today.', 'Storm', 'BBC'), /not a news line/)
  assert.equal(lineProblem('Storm.', 'Storm', 'BBC'), 'too short')
  assert.equal(lineProblem('word '.repeat(60), 'Storm', 'BBC'), 'too long')
  assert.match(lineProblem('The **storm** has hit the coast, the BBC reports.', 'Storm', 'BBC'), /markup/)
})

test('numbered answers parse, thinking is dropped, lines are tidied', () => {
  const m = parseNumbered('<think>hmm</think>\n1. "A storm has hit the coast"\n2) Talks resume.\nnoise\n1. duplicate')
  assert.equal(m.get(1), 'A storm has hit the coast.')
  assert.equal(m.get(2), 'Talks resume.')
  assert.equal(m.size, 2)
  assert.equal(tidy('  hello   there '), 'hello there.')
})

test("Dan's verdicts: ok, fix, garbage and missing items all handled", () => {
  assert.deepEqual(parseVerdicts('{"items":[{"i":0,"ok":true},{"i":1,"ok":false,"fix":"Better."},{"i":7,"ok":true}]}', 3),
    [{ ok: true }, { ok: false, fix: 'Better.' }, { ok: false }])
  assert.deepEqual(parseVerdicts('not json', 2), [{ ok: false }, { ok: false }])
  assert.deepEqual(parseVerdicts('```json\n{"items":[{"i":0,"ok":true}]}\n```', 1), [{ ok: true }])
  assert.deepEqual(parseVerdicts(undefined, 1), [{ ok: false }])
})

test('the review swaps in kept lines only for the same headline; the rest stays plain', () => {
  const kept = new KeptLines(join(tmp(), 'k.json'))
  kept.put({ text: 'The BBC reports a storm on the coast with 12 dead.', title: 'storm hits coast, 12 dead', source: 'bbc', at: 1, fixed: false })
  const r = polishReview(REVIEW, kept)
  assert.equal(r.swapped, 1)
  assert.equal(r.plain, 2)
  assert.equal(r.review.segments[1].lines[1].text, 'The BBC reports a storm on the coast with 12 dead.')
  assert.equal(r.review.segments[1].lines[1].url, 'https://example.com/0', 'the line keeps its headline for "more on that"')
  assert.equal(r.review.segments[1].lines[2].text, 'Talks resume in Geneva, from NPR.')
  assert.equal(REVIEW.segments[1].lines[1].text, 'Storm hits coast, 12 dead, from BBC.', 'the original is not changed')
  assert.deepEqual(missing(REVIEW, kept).map(s => [s.label, s.lines.map(l => l.title)]), [['World', ['Talks resume in Geneva']], ['India', ['RBI holds rates']]])
})

test('missing() stops at MAX_PER_RUN headlines', () => {
  const many = { ...REVIEW, segments: [{ kind: 'world', label: 'World', tile: '', channel: '', lines: Array.from({ length: MAX_PER_RUN + 5 }, (_, i) => h(`Story ${i}`, 'BBC', i)) }] }
  assert.equal(missing(many, new KeptLines(join(tmp(), 'k.json')))[0].lines.length, MAX_PER_RUN)
})

function fakeHost({ drafts, verdicts, busyAfter = Infinity }) {
  const logs = []
  const archived = []
  let sections = 0
  const host = {
    review: async () => REVIEW,
    writer: {
      model: 'qwen3.5:4b',
      ensure: async () => {},
      write: async (label, lines) => { sections++; return new Map(lines.map((l, i) => [i + 1, drafts[l.title]]).filter(([, t]) => t !== undefined)) },
    },
    checker: { model: 'deepseek-v4-flash', check: async items => items.map(it => verdicts[it.headline] ?? { ok: false }) },
    busy: () => sections >= busyAfter,
    now: () => 1000,
    log: m => logs.push(m),
    archive: l => archived.push(l),
  }
  return { host, logs, archived }
}

test('a run keeps checked lines, takes Dan\'s fixes, refuses the rest, and archives what it keeps', async () => {
  const kept = new KeptLines(join(tmp(), 'k.json'))
  const { host, logs, archived } = fakeHost({
    drafts: {
      'Storm hits coast, 12 dead': 'A storm has hit the coast, leaving 12 dead, the BBC reports.',
      'Talks resume in Geneva': 'Talks have resumed in Geneva after a long pause, says NPR.',
      'RBI holds rates': 'The Reserve Bank has held rates at 6 percent, The Hindu reports.',
    },
    verdicts: {
      'Storm hits coast, 12 dead': { ok: true },
      'Talks resume in Geneva': { ok: false, fix: 'Talks have resumed in Geneva, NPR reports.' },
    },
  })
  const note = await runOnce(host, kept)
  assert.deepEqual({ wrote: note.wrote, kept: note.kept, fixed: note.fixed, rejected: note.rejected }, { wrote: 3, kept: 2, fixed: 1, rejected: 1 })
  assert.equal(kept.get('Talks resume in Geneva', 'NPR').text, 'Talks have resumed in Geneva, NPR reports.')
  assert.equal(kept.get('RBI holds rates', 'The Hindu'), undefined, 'invented "6 percent" is refused by code')
  assert.ok(logs.some(l => /number 6/.test(l)))
  assert.deepEqual(archived.map(a => [a.section, a.source]), [['World', 'BBC'], ['World', 'NPR']])
  // A second run has nothing new for the kept headlines and does not call the writer for them.
  const again = fakeHost({ drafts: {}, verdicts: {} })
  const n2 = await runOnce(again.host, kept)
  assert.equal(n2.wrote, 0)
})

test("a fix from Dan that fails the code check is not kept", async () => {
  const kept = new KeptLines(join(tmp(), 'k.json'))
  const { host } = fakeHost({
    drafts: { 'Storm hits coast, 12 dead': 'A storm has hit the coast, leaving 12 dead, the BBC reports.' },
    verdicts: { 'Storm hits coast, 12 dead': { ok: false, fix: 'A storm has left 40 dead, the BBC reports today.' } },
  })
  const note = await runOnce(host, kept)
  assert.equal(note.kept, 0)
  assert.equal(note.rejected, 1)
})

test('a run gives way when Dan gets busy, and needs Dan\'s check', async () => {
  const kept = new KeptLines(join(tmp(), 'k.json'))
  const { host } = fakeHost({ drafts: { 'Storm hits coast, 12 dead': 'A storm has hit the coast, leaving 12 dead, the BBC reports.' }, verdicts: { 'Storm hits coast, 12 dead': { ok: true } }, busyAfter: 1 })
  await assert.rejects(runOnce(host, kept), Busy)
  assert.ok(kept.has('Storm hits coast, 12 dead', 'BBC'), 'what was done before Dan got busy is kept')
  await assert.rejects(runOnce({ ...host, checker: undefined }, kept), /DEEPSEEK_API_KEY/)
})

test('runs start at 07:00 (or half an hour before an earlier review), every 30 min, until 22:00', () => {
  assert.equal(startMinute('07:30'), 7 * 60)
  assert.equal(startMinute('06:30'), 6 * 60)
  assert.equal(startMinute('09:00'), 7 * 60)
  assert.equal(due(ist(6, 59), ZONE, '07:30', undefined), false)
  assert.equal(due(ist(7, 0), ZONE, '07:30', undefined), true)
  assert.equal(due(ist(7, 20), ZONE, '07:30', ist(7, 0)), false)
  assert.equal(due(ist(7, 30), ZONE, '07:30', ist(7, 0)), true)
  assert.equal(due(ist(7, 1), ZONE, '07:30', ist(21, 50) - 24 * 3600_000), true, 'a new day runs at once')
  assert.equal(due(ist(22, 5), ZONE, '07:30', ist(7, 0)), false)
})

test('kept lines survive a restart and old ones are dropped', () => {
  const file = join(tmp(), 'k.json')
  const a = new KeptLines(file)
  a.put({ text: 'Old line about something, the BBC reports.', title: 'Old', source: 'BBC', at: 0, fixed: false })
  a.put({ text: 'New line about something, the BBC reports.', title: 'New', source: 'BBC', at: 5 * 24 * 3600_000, fixed: true })
  a.last = { at: 1, ms: 2, wrote: 2, kept: 2, fixed: 1, rejected: 0 }
  a.prune(5 * 24 * 3600_000)
  a.save()
  const b = new KeptLines(file)
  assert.equal(b.size, 1)
  assert.ok(b.has('new', 'bbc'))
  assert.equal(b.last.kept, 2)
  writeFileSync(file, '{broken')
  assert.equal(new KeptLines(file).size, 0, 'a broken file starts empty')
  assert.equal(lineKey(' A  B ', 'X'), lineKey('a b', 'x'))
})

test('the archive keeps 90 days and finds old briefs by words, newest first', () => {
  const dir = join(tmp(), 'briefs')
  const zone = () => ZONE
  const arc = new BriefArchive(dir, zone)
  const day = 24 * 3600_000
  const now = ist(8)
  arc.add({ text: 'Namma Metro opens its pink line, The Hindu reports.', title: 'Pink line opens', source: 'The Hindu', at: 0, fixed: false, section: 'Bengaluru', url: 'https://thehindu.com/m' }, now - 3 * day)
  arc.add({ text: 'The metro fare goes up from Monday, Deccan Herald reports.', title: 'Metro fare hike', source: 'Deccan Herald', at: 0, fixed: false, section: 'Bengaluru' }, now)
  arc.add({ text: 'A metro strike in Paris, the BBC reports.', title: 'Paris strike', source: 'BBC', at: 0, fixed: false, section: 'World' }, now - 100 * day)
  const found = arc.search('metro', 30, now)
  assert.deepEqual(found.map(f => f.source), ['Deccan Herald', 'The Hindu'])
  assert.equal(found[1].date, '2026-12-08')
  assert.deepEqual(arc.search('pink metro', 30, now).map(f => f.source), ['The Hindu'])
  assert.deepEqual(arc.search('metro', 1, now).map(f => f.source), ['Deccan Herald'])
  arc.prune(now)
  assert.equal(readdirSync(dir).length, 2, `files older than ${ARCHIVE_DAYS} days are removed`)
})

test('the writer asks Ollama with thinking off and limited threads, and downloads the model once', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url.endsWith('/api/show')) return new Response('{}', { status: calls.filter(c => c.url.endsWith('/api/show')).length === 1 ? 404 : 200 })
    if (url.endsWith('/api/pull')) return new Response('{"status":"success"}')
    return new Response(JSON.stringify({ message: { content: '1. The BBC reports a storm on the coast.' } }))
  }
  const w = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch })
  await w.ensure()
  assert.ok(calls.some(c => c.url.endsWith('/api/pull') && c.body.model === 'qwen3.5:4b'))
  const out = await w.write('World', [REVIEW.segments[1].lines[1]])
  const chat = calls.find(c => c.url.endsWith('/api/chat')).body
  assert.equal(chat.think, false)
  assert.equal(chat.options.num_thread, 2)
  assert.match(chat.messages[1].content, /1\. Storm hits coast, 12 dead \(source: BBC\)/)
  assert.equal(out.get(1), 'The BBC reports a storm on the coast.')
})

test("Dan's check calls DeepSeek with the key and JSON mode", async () => {
  let seen
  const fetch = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[{"i":0,"ok":true}]}' } }] })) }
  const c = new DanCheck({ url: 'https://api.deepseek.com', key: 'sk-x', model: 'deepseek-v4-flash', fetch })
  assert.deepEqual(await c.check([{ headline: 'H', source: 'S', line: 'L' }]), [{ ok: true }])
  assert.equal(seen.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(seen.init.headers.authorization, 'Bearer sk-x')
  assert.equal(seen.body.response_format.type, 'json_object')
  assert.match(seen.body.messages[1].content, /"HEADLINE":"H"/)
})

test('the Settings switch: on by default, saved, and checked in the frame', () => {
  assert.equal(MORNING_DEFAULTS.localHelp, true)
  const dir = tmp()
  const store = new MorningSettingsStore(join(dir, 's.json'))
  assert.equal(store.get().localHelp, true)
  store.update({ localHelp: false })
  assert.equal(new MorningSettingsStore(join(dir, 's.json')).get().localHelp, false)
  assert.throws(() => checkChange({ localHelp: 'yes' }))
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'morning.set', localHelp: false })), { v: 1, type: 'morning.set', localHelp: false })
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'morning.set', localHelp: 1 })))
  assert.ok(!existsSync(join(dir, 'nothing')))
})

test('the health check: awake and helping, or says what is wrong', async () => {
  let t = 0
  const now = () => (t += 1500)
  const writer = (probe, answer) => ({ model: 'qwen3.5:4b', probe: async () => probe, write: async () => new Map(answer === undefined ? [] : [[1, answer]]) })
  const good = 'A city has opened a new public library with 50,000 books, the Test Desk reports.'
  const checker = { model: 'deepseek-v4-flash', check: async items => { assert.equal(items[0].headline, TEST_HEADLINE.title); return [{ ok: true }] } }
  const ok = await healthCheck({ writer: writer({ up: true, present: true, loaded: true }, good), checker, now })
  assert.equal(ok.ok, true)
  assert.match(ok.lines.join('\n'), /loaded in memory[\s\S]*Test line in 1\.5 s[\s\S]*passed/)
  const down = await healthCheck({ writer: writer({ up: false, present: false, loaded: false, error: 'ECONNREFUSED' }), checker, now })
  assert.deepEqual(down, { ok: false, lines: ['Ollama: not answering (ECONNREFUSED).'] })
  const gone = await healthCheck({ writer: writer({ up: true, present: false, loaded: false }), checker, now })
  assert.equal(gone.ok, false)
  assert.match(gone.lines[0], /NOT on disk/)
  const noKey = await healthCheck({ writer: writer({ up: true, present: true, loaded: false }, good), checker: undefined, now })
  assert.equal(noKey.ok, false)
  assert.match(noKey.lines.at(-1), /no DeepSeek key/)
  const invented = await healthCheck({ writer: writer({ up: true, present: true, loaded: true }, 'A city opened a library with 90,000 books, the Test Desk reports.'), checker, now })
  assert.equal(invented.ok, false, 'a line with an invented number fails the code check')
})

test('the probe reads Ollama tags and what is loaded', async () => {
  const fetch = async url => new Response(JSON.stringify(url.endsWith('/api/tags') ? { models: [{ name: 'qwen3.5:4b' }] } : { models: [] }))
  const w = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch })
  assert.deepEqual(await w.probe(), { up: true, present: true, loaded: false })
  const dead = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal((await dead.probe()).up, false)
})
