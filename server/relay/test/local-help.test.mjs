// Unit tests for Local LLM help: the morning brief written ahead by the server's small model
// (Qwen on Ollama), checked by code and by Dan (DeepSeek), and read as the morning review.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  ARCHIVE_DAYS, BriefArchive, BriefStore, Busy, CLOSINGS, DanCheck, MAX_SINCE, OllamaWriter, SINCE_OPTIONS, TEST_STORY,
  briefName, briefReview, checkPassage, closingOf, due, healthCheck, parseNumbered, parseVerdicts, passageOptions,
  sentences, spokenTime, startMinute, tidy, writeBrief, writeSince, writerRequest,
} from '../src/local-help.ts'
import { MorningSettingsStore, checkChange } from '../src/morning-schedule.ts'
import { parseClientFrame } from '../src/protocol.ts'

const ZONE = 'Asia/Kolkata'
const tmp = () => mkdtempSync(join(tmpdir(), 'local-help-'))
/** 2026-12-11 at hh:mm in India. */
const ist = (hh, mm = 0) => Date.UTC(2026, 11, 11, hh, mm) - 330 * 60_000
const sec = ms => Math.floor(ms / 1000)

const STORM = { title: 'Storm hits Kerala coast, 12 dead', source: 'The Hindu', url: 'https://thehindu.com/storm', published: sec(ist(6)), outlets: 3, summary: 'Cyclone Asha made landfall near Kochi. Officials said 12 people died and 3,400 were moved to relief camps.' }
const STORM_OK = 'Cyclone Asha has hit the Kerala coast near Kochi, The Hindu reports. Officials said 12 people died, and 3,400 were moved to relief camps.'
const LOOSE = { ...passageOptions(STORM), words: [10, 70] }

// ── the code check (rules 2 to 4) ──────────────────────────────────────

test('a passage that keeps to the source passes', () => {
  assert.equal(checkPassage(STORM_OK, STORM, LOOSE), undefined)
})

test('the code check refuses invented numbers, rounding, number words, dates and names', () => {
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi, The Hindu reports. Officials said 12 people died, and 3,500 were moved.', STORM, LOOSE), /number 3,500/)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi, The Hindu reports. Officials said 12 people died, and about three thousand were moved.', STORM, LOOSE), /number word "three"/)
  assert.match(checkPassage('Cyclone Asha hit the Kerala coast near Kochi on Tuesday, The Hindu reports. Officials said 12 people died.', STORM, LOOSE), /date "tuesday"/)
  assert.match(checkPassage('Cyclone Asha hit the Kerala coast near Kochi last night, The Hindu reports. Officials said 12 people died.', STORM, LOOSE), /date "last night"/)
  assert.match(checkPassage('Cyclone Asha hit the Kerala coast near Kochi, The Hindu reports. Chief Minister Vijayan said 12 people died.', STORM, LOOSE), /name "Minister"|name "Vijayan"/)
  assert.match(checkPassage('Cyclone Asha hit the Kerala coast near Kochi and Mangalore, The Hindu reports. Officials said 12 people died.', STORM, LOOSE), /name "Mangalore"/)
})

test('the code check refuses "according to", the outlet twice or late, chatter, links and odd lengths', () => {
  assert.match(checkPassage('According to The Hindu, Cyclone Asha has hit the Kerala coast near Kochi. Officials said 12 people died.', STORM, LOOSE), /banned phrase/i)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi, the report says. Officials said 12 people died, The Hindu adds.', STORM, LOOSE), /banned phrase/)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi, The Hindu reports. Officials told The Hindu that 12 people died.', STORM, LOOSE), /more than once/)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi. Officials told The Hindu that 12 people died.', STORM, LOOSE), /not named in the first sentence/)
  assert.match(checkPassage('The Hindu says Cyclone Asha has hit the Kerala coast near Kochi with great force. Officials said 12 people died.', STORM, LOOSE), /not at the end of the first sentence/)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi. Officials said 12 people died.', STORM, LOOSE), /not named/)
  assert.match(checkPassage('Sure! Cyclone Asha has hit the Kerala coast near Kochi, The Hindu reports. Officials said 12 died.', STORM, LOOSE), /not a news passage/)
  assert.match(checkPassage('See https://thehindu.com for Cyclone Asha, The Hindu reports. Officials said 12 people died.', STORM, LOOSE), /link/)
  assert.match(checkPassage(STORM_OK, STORM, passageOptions(STORM)), /too short/, 'a story with a summary needs 35 words')
  assert.match(checkPassage('Cyclone Asha has hit Kochi, The Hindu reports. Officials said 12 people died. Camps opened. Roads closed.', STORM, LOOSE), /4 sentences/)
})

test('the closing phrase never repeats twice in a row', () => {
  assert.equal(closingOf(STORM_OK, 'The Hindu'), 'reports')
  assert.equal(closingOf('A thing happened, the BBC has the story. More.', 'BBC'), 'has the story')
  const o = { ...passageOptions(STORM, 'reports'), words: [10, 70] }
  assert.match(checkPassage(STORM_OK, STORM, o), /same closing phrase/)
  assert.equal(checkPassage(STORM_OK.replace('reports', 'has the story'), STORM, o), undefined)
})

test('a story with no summary gets a shorter passage from the headline alone', () => {
  const bare = { ...STORM, summary: '' }
  assert.equal(checkPassage('A storm has hit the Kerala coast, and 12 people are dead, The Hindu reports.', bare, passageOptions(bare)), undefined)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast, and 12 people are dead, The Hindu reports.', bare, passageOptions(bare)), /name "Asha"/)
})

test('since lines: one sentence, the outlet once anywhere', () => {
  assert.equal(checkPassage('The Hindu reports that Cyclone Asha has hit the Kerala coast near Kochi, and 12 people died.', STORM, SINCE_OPTIONS), undefined)
  assert.match(checkPassage('Cyclone Asha hit Kochi. Officials said 12 people died. Camps opened, The Hindu reports.', STORM, SINCE_OPTIONS), /3 sentences/)
})

test('sentences split on full stops followed by a capital, not inside figures', () => {
  assert.deepEqual(sentences('It rose 3.5 percent, the BBC reports. Markets were calm.'), ['It rose 3.5 percent, the BBC reports.', 'Markets were calm.'])
})

// ── times in words (rules 9 and 11) ────────────────────────────────────

test('times are said the way people say them', () => {
  assert.equal(spokenTime(7, 0), "seven o'clock")
  assert.equal(spokenTime(6, 40), 'six forty')
  assert.equal(spokenTime(7, 5), 'seven oh five')
  assert.equal(spokenTime(12, 15), 'twelve fifteen')
  assert.equal(spokenTime(18, 32), 'six thirty two')
  assert.equal(briefName('07:00'), "the seven o'clock brief")
  assert.equal(briefName('07:30'), 'the seven thirty brief')
})

// ── the writer and Dan's check ─────────────────────────────────────────

test('numbered answers parse, run-on lines join, thinking is dropped, text is tidied', () => {
  const m = parseNumbered('<think>hmm</think>\n1. "First passage, the BBC reports.\nIt goes on"\n2) Second\n1. duplicate\nnoise')
  assert.equal(m.get(1), 'First passage, the BBC reports. It goes on.')
  assert.equal(m.get(2), 'Second.')
  assert.equal(tidy('  "Hello"  '), 'Hello.')
})

test('the writer request gives headline, summary, outlet and ending as data', () => {
  const r = writerRequest('World', [{ title: STORM.title, source: STORM.source, summary: STORM.summary, ending: 'reports' }, { title: 'X', source: 'BBC', summary: '' }])
  assert.match(r, /1\. HEADLINE: Storm hits Kerala coast, 12 dead\n {3}SUMMARY: Cyclone Asha[^\n]*\n {3}OUTLET: The Hindu\n {3}ENDING: reports/)
  assert.match(r, /2\. HEADLINE: X\n {3}SUMMARY: \(none\)\n {3}OUTLET: BBC\nAnswer:$/)
})

test("Dan's verdicts: ok, fix, garbage and missing items all handled", () => {
  assert.deepEqual(parseVerdicts('{"items":[{"i":0,"ok":true},{"i":1,"ok":false,"fix":"Better."},{"i":7,"ok":true}]}', 3), [{ ok: true }, { ok: false, fix: 'Better.' }, { ok: false }])
  assert.deepEqual(parseVerdicts('not json', 2), [{ ok: false }, { ok: false }])
  assert.deepEqual(parseVerdicts('```json\n{"items":[{"i":0,"ok":true}]}\n```', 1), [{ ok: true }])
})

test('the writer asks Ollama with thinking off and limited threads, and downloads the model once', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url.endsWith('/api/show')) return new Response('{}', { status: calls.filter(c => c.url.endsWith('/api/show')).length === 1 ? 404 : 200 })
    if (url.endsWith('/api/pull')) return new Response('{"status":"success"}')
    return new Response(JSON.stringify({ message: { content: `1. ${STORM_OK}` } }))
  }
  const w = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch })
  await w.ensure()
  assert.ok(calls.some(c => c.url.endsWith('/api/pull') && c.body.model === 'qwen3.5:4b'))
  const out = await w.write('World', [{ title: STORM.title, source: STORM.source, summary: STORM.summary, ending: 'reports' }])
  const chat = calls.find(c => c.url.endsWith('/api/chat')).body
  assert.equal(chat.think, false)
  assert.equal(chat.options.num_thread, 2)
  assert.match(chat.messages[0].content, /35 to 70 words/)
  assert.match(chat.messages[1].content, /SUMMARY: Cyclone Asha/)
  assert.equal(out.get(1), STORM_OK)
  await w.write('Since', [{ title: STORM.title, source: STORM.source, summary: '' }], true)
  assert.match(calls.filter(c => c.url.endsWith('/api/chat')).at(-1).body.messages[0].content, /ONE spoken sentence/)
})

test("Dan's check calls DeepSeek with the key, JSON mode, and the summary", async () => {
  let seen
  const fetch = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[{"i":0,"ok":true}]}' } }] })) }
  const c = new DanCheck({ url: 'https://api.deepseek.com', key: 'sk-x', model: 'deepseek-v4-flash', fetch })
  assert.deepEqual(await c.check([{ headline: 'H', summary: 'S1', source: 'S', passage: 'P', note: 'n' }]), [{ ok: true }])
  assert.equal(seen.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(seen.init.headers.authorization, 'Bearer sk-x')
  assert.equal(seen.body.response_format.type, 'json_object')
  assert.match(seen.body.messages[1].content, /"HEADLINE":"H","SUMMARY":"S1","OUTLET":"S","PASSAGE":"P"/)
  assert.match(seen.body.messages[0].content, /motive/)
})

// ── writing the brief (rules 1 to 8) ───────────────────────────────────

const story = (title, source, summary, extra = {}) => ({ title, source, url: `https://example.com/${encodeURIComponent(title)}`, published: sec(ist(6, 10)), outlets: 1, summary, ...extra })
const long = (lead, source, ending, tail) => `${lead}, ${source} ${ending}. ${tail}`

const WORLD1 = story('Ceasefire agreed in Gaza after Cairo talks', 'BBC', 'Israel and Hamas agreed a ceasefire after talks in Cairo. The truce is to start at noon and last for 72 hours while aid lorries move in.', { outlets: 4 })
const WORLD2 = story('Storm batters Portugal coast', 'NPR', 'Storm Bruno hit the coast of Portugal. Thousands of homes lost power and the airport in Lisbon closed for six hours.')
const INDIA1 = story('Parliament passes the data protection bill', 'NDTV', 'The Lok Sabha passed the data protection bill by voice vote. The bill sets fines for companies that leak personal data and creates a new board to hear complaints.')
const SPORT1 = story('India win the series in Perth', 'The Hindu', '')
const SOURCE = {
  asOf: sec(ist(6, 40)),
  top: { ...WORLD1, title: 'Gaza ceasefire agreed after Cairo talks' },
  topAsOf: sec(ist(6, 38)),
  tiles: [
    { scope: 'world', label: 'World', asOf: sec(ist(6, 35)), stale: false, stories: [WORLD2] },
    { scope: 'india', label: 'India', asOf: sec(ist(6, 36)), stale: false, stories: [INDIA1] },
    { scope: 'local', label: 'Bengaluru and Karnataka', asOf: sec(ist(6, 37)), stale: false, stories: [] },
    { scope: 'sport', label: 'Sport', asOf: sec(ist(6, 39)), stale: false, stories: [SPORT1] },
  ],
}
const GOOD = {
  'Gaza ceasefire agreed after Cairo talks': e => long('Israel and Hamas have agreed a ceasefire after talks in Cairo', 'the BBC', e, 'The truce is to start at noon and last for 72 hours, and aid lorries are to move in while it holds, which is why so much rests on it.'),
  'Storm batters Portugal coast': e => long('Storm Bruno has battered the coast of Portugal', 'NPR', e, 'Thousands of homes lost power, and the airport in Lisbon closed for six hours, which left many travellers stranded for much of the day across the region.'),
  'Parliament passes the data protection bill': e => long('The Lok Sabha has passed the data protection bill by voice vote', 'NDTV', e, 'The bill sets fines for companies that leak personal data, and it creates a new board to hear complaints from people.'),
  'India win the series in Perth': e => `India have won the series in Perth, The Hindu ${e}.`,
}

function fakeHost({ verdict = () => ({ ok: true }), drafts = (st, ending) => GOOD[st.title](ending), busyAfter = Infinity, source = SOURCE } = {}) {
  const log = []
  const archived = []
  let writes = 0
  let t = ist(6, 40)
  return {
    log, archived,
    host: {
      source: async () => structuredClone(source),
      writer: {
        model: 'qwen3.5:4b',
        ensure: async () => {},
        write: async (_label, items, since) => { writes++; return new Map(items.map((it, i) => [i + 1, since ? `${it.source} reports that ${it.title.toLowerCase()}.` : drafts(it, it.ending)])) },
      },
      checker: { model: 'deepseek-v4-flash', check: async items => items.map(verdict) },
      busy: () => writes >= busyAfter,
      now: () => (t += 1000),
      zone: () => ZONE,
      log: m => log.push(m),
      archive: row => archived.push(row),
    },
  }
}

test('the brief: most covered first, then each tile; outlets named once; closings never repeat; all stamped and counted', async () => {
  const f = fakeHost()
  const b = await writeBrief(f.host)
  assert.equal(b.date, '2026-12-11')
  assert.ok(b.startedAt >= ist(6, 40) && b.writtenAt > b.startedAt)
  assert.equal(b.topGatheredAt, sec(ist(6, 38)))
  assert.ok(b.top, f.log.join('\n'))
  assert.match(b.top.text, /^Israel and Hamas/)
  assert.deepEqual(b.tiles.map(t => [t.scope, t.passages.length, t.gatheredAt]), [['world', 1, sec(ist(6, 35))], ['india', 1, sec(ist(6, 36))], ['local', 0, sec(ist(6, 37))], ['sport', 1, sec(ist(6, 39))]], f.log.join('\n'))
  assert.deepEqual(b.counts, { written: 4, corrected: 0, dropped: 0 })
  const all = [b.top, ...b.tiles.flatMap(t => t.passages)]
  assert.deepEqual(all.map(p => closingOf(p.text, p.source)), CLOSINGS.slice(0, 4))
  assert.equal(f.archived.length, 4)
  assert.equal(f.archived[0].section, 'Most covered')
})

test("Dan's rewrite replaces a wrong passage; a rewrite that breaks the rules, or no rewrite, drops it", async () => {
  const f = fakeHost({
    drafts: (st, e) => st.title.includes('Portugal') ? GOOD[st.title](e).replace('six hours', 'many hours') : GOOD[st.title](e),
    verdict: it => it.headline.includes('Portugal') ? { ok: false, fix: GOOD['Storm batters Portugal coast']('has the story') }
      : it.headline.includes('Parliament') ? { ok: false, fix: 'The Lok Sabha has passed the data protection bill on Monday, NDTV says. The bill sets fines for companies that leak personal data, and it creates a new board to hear complaints.' }
      : it.headline.includes('Perth') ? { ok: false } : { ok: true },
  })
  const b = await writeBrief(f.host)
  const world = b.tiles.find(t => t.scope === 'world').passages[0]
  assert.ok(world, f.log.join('\n'))
  assert.equal(world.fixed, true)
  assert.match(world.text, /six hours/)
  assert.equal(b.tiles.find(t => t.scope === 'india').passages.length, 0, 'the rewrite adds a day: dropped')
  assert.equal(b.tiles.find(t => t.scope === 'sport').passages.length, 0, 'Dan refused without a rewrite: dropped')
  assert.deepEqual(b.counts, { written: 4, corrected: 1, dropped: 2 })
  assert.ok(f.log.some(l => /dropped "Parliament/.test(l)))
})

test('a draft Dan passes but the code check refuses is never read', async () => {
  const f = fakeHost({ drafts: (st, e) => st.title.includes('Perth') ? `India have won the series in Perth on Sunday, The Hindu ${e}.` : GOOD[st.title](e) })
  const b = await writeBrief(f.host)
  assert.equal(b.tiles.find(t => t.scope === 'sport').passages.length, 0)
  assert.equal(b.counts.dropped, 1)
})

test('the brief gives way when Dan gets busy, and needs Dan\'s check', async () => {
  await assert.rejects(writeBrief(fakeHost({ busyAfter: 1 }).host), Busy)
  const f = fakeHost()
  f.host.checker = undefined
  await assert.rejects(writeBrief(f.host), /DEEPSEEK_API_KEY/)
})

// ── since and corrections (rules 11 and 12) ────────────────────────────

test('new stories since the brief: one line each, checked; old and already-used stories are not', async () => {
  const b = await writeBrief(fakeHost().host)
  const later = structuredClone(SOURCE)
  const BREAKING = story('Namma Metro pink line opens to passengers in Bengaluru', 'Deccan Herald', 'The pink line of Namma Metro opened to passengers.', { published: sec(ist(7, 5)), outlets: 2 })
  const OLD = story('Old story from last night', 'BBC', 'Nothing new.', { published: sec(ist(5, 0)) })
  later.tiles[2].stories = [BREAKING, OLD]
  const g = fakeHost({ source: later })
  const r = await writeSince(g.host, b)
  assert.deepEqual(r, { added: 1, corrected: 0 }, g.log.join('\n'))
  assert.equal(b.since[0].text, 'Deccan Herald reports that namma metro pink line opens to passengers in bengaluru.')
  assert.equal(b.counts.written, 5)
  assert.ok(b.lastSinceAt > 0)
  assert.deepEqual(await writeSince(g.host, b), { added: 0, corrected: 0 }, 'a story is never used twice')
  assert.ok(MAX_SINCE >= 1)
})

test('reading: "the seven o\'clock brief", weather, most covered, tiles in order, since lines, close; read text never changes, a correction is said once', async () => {
  const b = await writeBrief(fakeHost().host)
  b.since.push({ title: 'Metro line opens', source: 'Deccan Herald', url: 'u', summary: '', text: 'The pink line has opened, Deccan Herald reports.', fixed: false, at: ist(7, 5) })
  const line = text => ({ text, item: null, title: '', url: '', source: '' })
  const plain = {
    length: 10, seconds: 100, asOf: 1,
    segments: [
      { kind: 'weather', label: 'Weather', tile: 't-weather', channel: '', lines: [line('Good morning. In Bengaluru it is 21 degrees.'), line('No rain to speak of.')] },
      { kind: 'top', label: 'Most covered', tile: 't-top', channel: '', lines: [line('plain top')] },
      { kind: 'world', label: 'World', tile: 't-world', channel: '', lines: [line('plain world')] },
      { kind: 'close', label: 'Live TV', tile: 't-player', channel: 'ndtv', lines: [line('That is the morning. Shall I put on NDTV live?')] },
    ],
  }
  const r = briefReview(plain, b, briefName('07:00'), ZONE, ist(7, 20))
  assert.deepEqual(r.segments.map(s => s.kind), ['weather', 'top', 'world', 'india', 'sport', 'since', 'close'])
  assert.equal(r.segments[0].lines[0].text, "Good morning. This is the seven o'clock brief.")
  assert.equal(r.segments[0].lines[1].text, 'In Bengaluru it is 21 degrees.')
  assert.equal(r.segments[1].tile, 't-top')
  assert.equal(r.segments[4].tile, 't-sport')
  assert.match(r.segments[5].lines[0].text, /^Since six forty — The pink line has opened/)
  assert.equal(r.segments[6].channel, 'ndtv')
  assert.ok(!JSON.stringify(r).includes('plain world'), 'the brief replaces the plain headlines')
  assert.equal(b.readAt, ist(7, 20))

  // The storm story changes at its source after it was read: one correction, said once, the passage itself untouched.
  const read = b.tiles.find(t => t.scope === 'world').passages[0].text
  const changed = structuredClone(SOURCE)
  changed.tiles[0].stories = [{ ...WORLD2, summary: 'Storm Bruno hit the coast of Portugal. Thousands of homes lost power and the airport in Lisbon closed for nine hours.' }]
  const fixText = 'The airport in Lisbon closed for nine hours after Storm Bruno hit the coast of Portugal, NPR reports.'
  const g = fakeHost({ source: changed, verdict: it => it.headline.includes('Portugal') ? { ok: false, fix: fixText } : { ok: true } })
  const c = await writeSince(g.host, b)
  assert.equal(c.corrected, 1, g.log.join('\n'))
  assert.equal(b.tiles.find(t => t.scope === 'world').passages[0].text, read, 'what was read is never revised')
  const r2 = briefReview(plain, b, briefName('07:00'), ZONE, ist(8))
  assert.ok(r2.segments.find(s => s.kind === 'since').lines.some(l => l.text === `Correction — ${fixText}`))
  const r3 = briefReview(plain, b, briefName('07:00'), ZONE, ist(9))
  assert.ok(!JSON.stringify(r3).includes('Correction'), 'said once')
  assert.equal(b.readAt, ist(7, 20), 'first read time kept')
  assert.equal((await writeSince(g.host, b)).corrected, 0, 'never corrected twice')
})

// ── when ───────────────────────────────────────────────────────────────

test('the brief starts 20 minutes before the review time; then a look for new stories every 30 minutes until 22:00', () => {
  assert.equal(startMinute('07:00'), 6 * 60 + 40)
  assert.equal(startMinute('07:30'), 7 * 60 + 10)
  assert.equal(startMinute('00:10'), 0)
  assert.equal(due(ist(6, 39), ZONE, '07:00', undefined, undefined), undefined)
  assert.equal(due(ist(6, 40), ZONE, '07:00', undefined, undefined), 'brief')
  const b = { date: '2026-12-11', startedAt: ist(6, 40), writtenAt: ist(6, 48), tiles: [], since: [], corrections: [], seen: [], counts: {} }
  assert.equal(due(ist(7, 0), ZONE, '07:00', b, undefined), undefined)
  assert.equal(due(ist(7, 18), ZONE, '07:00', b, undefined), 'since')
  assert.equal(due(ist(7, 18), ZONE, '07:00', { ...b, lastSinceAt: ist(7, 0) }, undefined), undefined)
  assert.equal(due(ist(22, 5), ZONE, '07:00', b, undefined), undefined)
  assert.equal(due(ist(6, 50), ZONE, '07:00', { ...b, date: '2026-12-10' }, undefined), 'brief', "yesterday's brief does not count")
  assert.equal(due(ist(6, 50), ZONE, '07:00', undefined, { at: ist(6, 45), error: 'Ollama down' }), undefined, 'a failed brief waits 10 minutes')
  assert.equal(due(ist(6, 56), ZONE, '07:00', undefined, { at: ist(6, 45), error: 'Ollama down' }), 'brief')
})

// ── keeping ────────────────────────────────────────────────────────────

test("today's brief survives a restart", async () => {
  const dir = tmp()
  const s = new BriefStore(join(dir, 'local-help.json'))
  s.brief = await writeBrief(fakeHost().host)
  s.last = { at: 1 }
  s.save()
  const again = new BriefStore(join(dir, 'local-help.json'))
  assert.equal(again.brief.top.text, s.brief.top.text)
  assert.deepEqual(again.last, { at: 1 })
})

test('the archive keeps 90 days, keeps each whole brief, and finds old passages by words, newest first', async () => {
  const dir = join(tmp(), 'briefs')
  const arc = new BriefArchive(dir, () => ZONE)
  const day = 24 * 3600_000
  const now = ist(8)
  arc.add({ text: 'Namma Metro opens its pink line, The Hindu reports.', title: 'Pink line opens', source: 'The Hindu', section: 'Bengaluru', url: 'https://thehindu.com/m' }, now - 3 * day)
  arc.add({ text: 'The metro fare goes up, Deccan Herald reports.', title: 'Metro fare hike', source: 'Deccan Herald', section: 'Bengaluru', url: '' }, now)
  arc.add({ text: 'A metro strike in Paris, the BBC reports.', title: 'Paris strike', source: 'BBC', section: 'World', url: '' }, now - 100 * day)
  arc.keepBrief(await writeBrief(fakeHost().host))
  assert.equal(JSON.parse(readFileSync(join(dir, '2026-12-11.brief.json'), 'utf8')).counts.written, 4)
  const found = arc.search('metro', 30, now)
  assert.deepEqual(found.map(f => f.source), ['Deccan Herald', 'The Hindu'])
  assert.equal(found[1].date, '2026-12-08')
  assert.deepEqual(arc.search('pink metro', 30, now).map(f => f.source), ['The Hindu'])
  arc.prune(now)
  assert.equal(readdirSync(dir).length, 3, `files older than ${ARCHIVE_DAYS} days are removed`)
})

// ── Settings and the health check ──────────────────────────────────────

test('the Settings switch: on by default, saved, and checked in the frame', () => {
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
  const good = 'A new public library with 50,000 books has opened in the old town hall, the Test Desk reports. It has a children\'s room, and the city council says it will open seven days a week for everyone.'
  assert.equal(checkPassage(good, TEST_STORY, passageOptions(TEST_STORY)), undefined)
  const checker = { model: 'deepseek-v4-flash', check: async items => { assert.equal(items[0].headline, TEST_STORY.title); assert.equal(items[0].summary, TEST_STORY.summary); return [{ ok: true }] } }
  const ok = await healthCheck({ writer: writer({ up: true, present: true, loaded: true }, good), checker, now })
  assert.equal(ok.ok, true, ok.lines.join('\n'))
  assert.match(ok.lines.join('\n'), /loaded in memory[\s\S]*Test passage in 1\.5 s[\s\S]*passed/)
  const down = await healthCheck({ writer: writer({ up: false, present: false, loaded: false, error: 'ECONNREFUSED' }), checker, now })
  assert.deepEqual(down, { ok: false, lines: ['Ollama: not answering (ECONNREFUSED).'] })
  const gone = await healthCheck({ writer: writer({ up: true, present: false, loaded: false }), checker, now })
  assert.equal(gone.ok, false)
  assert.match(gone.lines[0], /NOT on disk/)
  const noKey = await healthCheck({ writer: writer({ up: true, present: true, loaded: false }, good), checker: undefined, now })
  assert.equal(noKey.ok, false)
  assert.match(noKey.lines.at(-1), /no DeepSeek key/)
  const invented = await healthCheck({ writer: writer({ up: true, present: true, loaded: true }, good.replace('50,000', '90,000')), checker, now })
  assert.equal(invented.ok, false, 'a passage with an invented number fails the code check')
})

test('the probe reads Ollama tags and what is loaded', async () => {
  const fetch = async url => new Response(JSON.stringify(url.endsWith('/api/tags') ? { models: [{ name: 'qwen3.5:4b' }] } : { models: [] }))
  const w = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch })
  assert.deepEqual(await w.probe(), { up: true, present: true, loaded: false })
  const dead = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal((await dead.probe()).up, false)
})
