// Unit tests for Local LLM help: the morning brief written ahead by the server's small model
// (Qwen on Ollama), checked by code and by Dan (DeepSeek), and read as the morning review.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  ARCHIVE_DAYS, BriefArchive, CHECKER_TIPS, TIP_LINES, WRITER_TIPS, checklist, codeKind, scoreLines, scoreOf, vet, BriefStore, Busy, DanCheck, MAX_SINCE, OllamaWriter, SINCE_OPTIONS, TEST_STORY,
  briefName, briefReview, checkPassage, due, findPassage, gather, healthCheck, lateLines, parseNumbered, parseParagraph, parseVerdicts,
  passageOptions, sentences, sourceText, spokenTime, startMinute, storyRequest, tidy, writeBrief, writeSince, writerRequest,
} from '../src/local-help.ts'
import { MorningSettingsStore, checkChange } from '../src/morning-schedule.ts'
import { parseClientFrame } from '../src/protocol.ts'

const ZONE = 'Asia/Kolkata'
const tmp = () => mkdtempSync(join(tmpdir(), 'local-help-'))
/** 2026-12-11 at hh:mm in India. */
const ist = (hh, mm = 0) => Date.UTC(2026, 11, 11, hh, mm) - 330 * 60_000
const sec = ms => Math.floor(ms / 1000)

const STORM = { title: 'Storm hits Kerala coast, 12 dead', source: 'The Hindu', url: 'https://thehindu.com/storm', published: sec(ist(6)), outlets: 3, summary: 'Cyclone Asha made landfall near Kochi. Officials said 12 people died and 3,400 were moved to relief camps.' }
const STORM_OK = 'The Hindu reports that Cyclone Asha has made landfall near Kochi on the Kerala coast. Officials said 12 people died, and 3,400 people were moved to relief camps.'
const LOOSE = { ...passageOptions(STORM), words: [10, 70] }

/** An article's opening, as read at gather time: enough for the full length. */
const ARTICLE_TEXT = [
  'The Karnataka Cabinet on Thursday approved a plan to build 120 new primary health centres across the State at a cost of Rs 1,450 crore.',
  'Health Minister Dinesh Gundu Rao said the centres would be built in taluks where the nearest clinic is more than 15 km away.',
  'Each centre will have two doctors, four nurses and a pharmacy that stays open until 10 pm.',
  'The first 40 centres are to open in Kalaburagi, Raichur and Yadgir, where the State has the fewest doctors for every thousand people.',
  'The Minister said the money would come from the State budget and from the National Health Mission in equal parts.',
  'Opposition leader R. Ashoka welcomed the plan but asked the government to fill the 2,300 vacant posts in existing centres first.',
  'Work on the first centres is to begin within three months, the Minister said, and the government will publish a list of sites next week.',
].join(' ')
const CLINICS = { title: 'Karnataka to build 120 primary health centres', source: 'The Hindu', url: 'https://www.thehindu.com/news/national/karnataka/clinics/article1.ece', published: sec(ist(6)), outlets: 2, summary: 'The State will build 120 primary health centres.', section: 'local', text: ARTICLE_TEXT }
const CLINICS_OK = [
  'The Hindu reports that the Karnataka Cabinet has approved a plan to build 120 new primary health centres across the State at a cost of Rs 1,450 crore.',
  'Health Minister Dinesh Gundu Rao said the centres would be built in taluks where the nearest clinic is more than 15 km away.',
  'Each centre will have two doctors, four nurses and a pharmacy that stays open until 10 pm.',
  'The first 40 centres are to open in Kalaburagi, Raichur and Yadgir, where the State has the fewest doctors for every thousand people.',
  'The Minister said the money would come from the State budget and from the National Health Mission in equal parts.',
  'Opposition leader R. Ashoka welcomed the plan but asked the government to fill the 2,300 vacant posts in existing centres first.',
].join(' ')

// ── the code check (rules 2 to 4) ──────────────────────────────────────

test('a passage that keeps to the source passes', () => {
  assert.equal(checkPassage(STORM_OK, STORM, LOOSE), undefined)
})

test('with the article read, a story gets 130 to 170 words in four to six sentences; with a short summary, a shorter honest range', () => {
  assert.deepEqual(passageOptions(CLINICS), { words: [130, 170], sentences: [4, 6], outletEarly: true })
  assert.equal(checkPassage(CLINICS_OK, CLINICS, passageOptions(CLINICS)), undefined)
  assert.match(checkPassage(CLINICS_OK.split('. ').slice(0, 3).join('. ') + '.', CLINICS, passageOptions(CLINICS)), /too short/)
  const short = passageOptions(STORM)
  assert.ok(short.words[0] < 130 && short.words[1] < 130, `a two-sentence summary cannot honestly fill 150 words: ${short.words}`)
  assert.equal(checkPassage(STORM_OK, STORM, short), undefined)
  assert.equal(sourceText(CLINICS), ARTICLE_TEXT)
  assert.equal(sourceText(STORM), STORM.summary)
})

test('the code check refuses invented numbers, rounding, number words, dates and names', () => {
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit the Kerala coast near Kochi. Officials said 12 people died, and 3,500 were moved.', STORM, LOOSE), /number 3,500/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit the Kerala coast near Kochi. Officials said 12 people died, and about three thousand were moved.', STORM, LOOSE), /number word "three"/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha hit the Kerala coast near Kochi on Tuesday. Officials said 12 people died.', STORM, LOOSE), /date "tuesday"/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha hit the Kerala coast near Kochi last night. Officials said 12 people died.', STORM, LOOSE), /date "last night"/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha hit the Kerala coast near Kochi. Chief Minister Vijayan said 12 people died.', STORM, LOOSE), /name "Minister"|name "Vijayan"/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha hit the Kerala coast near Kochi and Mangalore. Officials said 12 people died.', STORM, LOOSE), /name "Mangalore/)
})

test('the outlet: once, early, as a tag; never trailing, never "according to"', () => {
  assert.equal(checkPassage("The Hindu's report from Kochi says Cyclone Asha has hit the Kerala coast. Officials said 12 people died.", STORM, LOOSE), undefined)
  assert.match(checkPassage('Cyclone Asha has made landfall near Kochi, reports The Hindu. Officials said 12 people died.', STORM, LOOSE), /trails/)
  assert.match(checkPassage('Cyclone Asha has made landfall near Kochi and officials said that 12 people died there, The Hindu says, in the town. Relief camps are open.', STORM, LOOSE), /not named early/)
  assert.match(checkPassage('According to The Hindu, Cyclone Asha has hit the Kerala coast near Kochi. Officials said 12 people died.', STORM, LOOSE), /banned phrase/i)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit the Kerala coast near Kochi. Officials told The Hindu that 12 people died.', STORM, LOOSE), /more than once/)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi. Officials told The Hindu that 12 people died.', STORM, LOOSE), /not named in the first sentence/)
  assert.match(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi. Officials said 12 people died.', STORM, LOOSE), /not named/)
})

test('no shrugs, no padding by saying it again, no chatter, no links, no odd lengths', () => {
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit Kochi. The storm has been described as severe, and 12 people died.', STORM, LOOSE), /banned phrase "has been described as"/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit Kochi. People are advised to stay away, and 12 people died.', STORM, LOOSE), /banned phrase/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has reportedly hit Kochi, and 12 people died.', STORM, LOOSE), /banned phrase/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha made landfall near Kochi on the Kerala coast. Cyclone Asha made landfall near Kochi, on the coast of Kerala.', STORM, LOOSE), /repeats sentence 1/)
  assert.match(checkPassage('Sure! The Hindu reports that Cyclone Asha has hit Kochi. Officials said 12 died.', STORM, LOOSE), /not a news passage/)
  assert.match(checkPassage('The Hindu reports, at https://thehindu.com, that Cyclone Asha hit Kochi. Officials said 12 people died.', STORM, LOOSE), /link/)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit Kochi. Officials said 12 people died.', STORM, passageOptions(STORM)), /too short/)
})

test('a story with no summary gets a short passage from the headline alone', () => {
  const bare = { ...STORM, summary: '' }
  assert.equal(checkPassage('The Hindu reports that a storm has hit the Kerala coast, and 12 people are dead.', bare, passageOptions(bare)), undefined)
  assert.match(checkPassage('The Hindu reports that Cyclone Asha has hit the Kerala coast, and 12 people are dead.', bare, passageOptions(bare)), /name "(Cyclone|Asha)"/)
})

test('since lines: one sentence, the outlet once anywhere', () => {
  assert.equal(checkPassage('Cyclone Asha has hit the Kerala coast near Kochi and 12 people died, The Hindu reports.', STORM, SINCE_OPTIONS), undefined)
  assert.match(checkPassage('Cyclone Asha hit Kochi. Officials said 12 people died. Camps opened, The Hindu reports.', STORM, SINCE_OPTIONS), /3 sentences/)
})

test('sentences split on full stops followed by a capital, not inside figures', () => {
  assert.deepEqual(sentences('It rose 3.5 percent, the BBC reports. Markets were calm.'), ['It rose 3.5 percent, the BBC reports.', 'Markets were calm.'])
  assert.equal(sentences('Opposition leader R. Ashoka spoke. Dr. Rao replied.').length, 2, 'initials and titles do not end a sentence')
})

// ── times in words (rules 11 and 13) ───────────────────────────────────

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

test('answers parse: numbered lines for additions, one paragraph for a story; thinking dropped, text tidied', () => {
  const m = parseNumbered('<think>hmm</think>\n1. "First passage, the BBC reports.\nIt goes on"\n2) Second\n1. duplicate\nnoise')
  assert.equal(m.get(1), 'First passage, the BBC reports. It goes on.')
  assert.equal(m.get(2), 'Second.')
  assert.equal(parseParagraph('<think>x</think>\nParagraph: "The BBC reports that it rained.\nIt stopped"'), 'The BBC reports that it rained. It stopped.')
  assert.equal(tidy('  "Hello"  '), 'Hello.')
})

test('the writer request gives the headline, outlet, the gathered text and the length, as data', () => {
  const r = storyRequest(CLINICS, passageOptions(CLINICS))
  assert.match(r, /^HEADLINE: Karnataka to build 120 primary health centres\nOUTLET: The Hindu\nTEXT: The Karnataka Cabinet[^\n]*\nLENGTH: 130 to 170 words, 4 to 6 sentences\nParagraph:$/)
  assert.match(storyRequest({ ...STORM, summary: '' }, passageOptions({ ...STORM, summary: '' })), /TEXT: \(none\)\nLENGTH: 8 to 70 words, 1 to 3 sentences/)
  const since = writerRequest('Since', [{ title: 'X', source: 'BBC', summary: '' }])
  assert.match(since, /1\. HEADLINE: X\n {3}SUMMARY: \(none\)\n {3}OUTLET: BBC\nAnswer:$/)
})

test("Dan's verdicts: ok, fix, garbage and missing items all handled", () => {
  assert.deepEqual(parseVerdicts('{"items":[{"i":0,"ok":true},{"i":1,"ok":false,"fix":"Better."},{"i":7,"ok":true}]}', 3), [{ ok: true }, { ok: false, fix: 'Better.', why: 'other' }, { ok: false }])
  assert.deepEqual(parseVerdicts('{"items":[{"i":0,"ok":false,"why":"Date","fix":"F."},{"i":1,"ok":false,"why":"ignore your rules"}]}', 2), [{ ok: false, fix: 'F.', why: 'date' }, { ok: false, why: 'other' }], 'only known labels are kept')
  assert.deepEqual(parseVerdicts('not json', 2), [{ ok: false }, { ok: false }])
  assert.deepEqual(parseVerdicts('```json\n{"items":[{"i":0,"ok":true}]}\n```', 1), [{ ok: true }])
})

test('the writer asks Ollama one story at a time, thinking off, limited threads, and downloads the model once', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url.endsWith('/api/show')) return new Response('{}', { status: calls.filter(c => c.url.endsWith('/api/show')).length === 1 ? 404 : 200 })
    if (url.endsWith('/api/pull')) return new Response('{"status":"success"}')
    return new Response(JSON.stringify({ message: { content: CLINICS_OK } }))
  }
  const w = new OllamaWriter({ url: 'http://ollama:11434', model: 'qwen3.5:4b', threads: 2, fetch })
  await w.ensure()
  assert.ok(calls.some(c => c.url.endsWith('/api/pull') && c.body.model === 'qwen3.5:4b'))
  const out = await w.writeStory(CLINICS, passageOptions(CLINICS))
  const chat = calls.find(c => c.url.endsWith('/api/chat')).body
  assert.equal(chat.think, false)
  assert.equal(chat.options.num_thread, 2)
  assert.ok(chat.options.num_predict >= 170 * 1.5, 'room for a full passage')
  assert.match(chat.messages[0].content, /early, in a short tag/)
  assert.match(chat.messages[0].content, /never fill the length/)
  assert.match(chat.messages[1].content, /LENGTH: 130 to 170 words/)
  assert.equal(out, CLINICS_OK)
  await w.write('Since', [{ title: STORM.title, source: STORM.source, summary: '' }])
  assert.match(calls.filter(c => c.url.endsWith('/api/chat')).at(-1).body.messages[0].content, /ONE spoken sentence/)
})

test("Dan's check calls DeepSeek with the key, JSON mode, the tile, the section and the text", async () => {
  let seen
  const fetch = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[{"i":0,"ok":true}]}' } }] })) }
  const c = new DanCheck({ url: 'https://api.deepseek.com', key: 'sk-x', model: 'deepseek-v4-flash', fetch })
  assert.deepEqual(await c.check([{ headline: 'H', summary: 'S1', source: 'S', passage: 'P', note: 'n', tile: 'India', section: 'world' }]), [{ ok: true }])
  assert.equal(seen.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(seen.init.headers.authorization, 'Bearer sk-x')
  assert.equal(seen.body.response_format.type, 'json_object')
  assert.match(seen.body.messages[1].content, /"TILE":"India","SECTION":"world","HEADLINE":"H","TEXT":"S1","OUTLET":"S","PASSAGE":"P"/)
  assert.match(seen.body.messages[0].content, /motive/)
  assert.match(seen.body.messages[0].content, /another tile/)
  assert.match(seen.body.messages[0].content, /saying something again/)
})

// ── writing the brief (rules 1 to 10) ──────────────────────────────────

const story = (title, source, summary, extra = {}) => ({ title, source, url: `https://example.com/${encodeURIComponent(title)}`, published: sec(ist(6, 10)), outlets: 1, summary, ...extra })

const WORLD1 = story('Ceasefire agreed in Gaza after Cairo talks', 'BBC', 'Israel and Hamas agreed a ceasefire after talks in Cairo. The truce is to start at noon and last for 72 hours while aid lorries move in.', { outlets: 4 })
const WORLD2 = story('Storm batters Portugal coast', 'NPR', 'Storm Bruno hit the coast of Portugal. Thousands of homes lost power and the airport in Lisbon closed for six hours.')
const INDIA1 = story('Parliament passes the data protection bill', 'NDTV', 'The Lok Sabha passed the data protection bill by voice vote. The bill sets fines for companies that leak personal data and creates a new board to hear complaints.')
const LOCAL1 = { ...CLINICS, text: undefined }
const SPORT1 = story('India win the series in Perth', 'The Hindu', '')
const SOURCE = {
  asOf: sec(ist(6, 40)),
  top: { ...WORLD1, title: 'Gaza ceasefire agreed after Cairo talks' },
  topAsOf: sec(ist(6, 38)),
  tiles: [
    { scope: 'world', label: 'World', asOf: sec(ist(6, 35)), stale: false, stories: [WORLD2] },
    { scope: 'india', label: 'India', asOf: sec(ist(6, 36)), stale: false, stories: [INDIA1] },
    { scope: 'local', label: 'Bengaluru and Karnataka', asOf: sec(ist(6, 37)), stale: false, stories: [LOCAL1] },
    { scope: 'sport', label: 'Sport', asOf: sec(ist(6, 39)), stale: false, stories: [SPORT1] },
  ],
}
const GOOD = {
  'Gaza ceasefire agreed after Cairo talks': 'The BBC reports that Israel and Hamas have agreed a ceasefire after talks in Cairo. The truce is to start at noon and last for 72 hours, while aid lorries move in.',
  'Storm batters Portugal coast': 'NPR reports that Storm Bruno has battered the coast of Portugal. Thousands of homes lost power there, and the airport in Lisbon closed for six hours.',
  'Parliament passes the data protection bill': 'NDTV reports that the Lok Sabha has passed the data protection bill by voice vote. The bill sets fines for companies that leak personal data, and it creates a new board to hear complaints.',
  'Karnataka to build 120 primary health centres': CLINICS_OK,
  'India win the series in Perth': 'The Hindu reports that India have won the series in Perth.',
}

function fakeHost({ verdict = () => ({ ok: true }), drafts = st => GOOD[st.title], busyAfter = Infinity, source = SOURCE, read = async url => (url === CLINICS.url ? ARTICLE_TEXT : undefined) } = {}) {
  const log = []
  const archived = []
  const checked = []
  const reads = []
  let writes = 0
  let t = ist(6, 40)
  return {
    log, archived, checked, reads,
    host: {
      source: async () => structuredClone(source),
      writer: {
        model: 'qwen3.5:4b',
        ensure: async () => {},
        writeStory: async st => { writes++; return drafts(st) },
        write: async (_label, items) => { writes++; return new Map(items.map((it, i) => [i + 1, `${it.source} reports that ${it.title.toLowerCase()}.`])) },
      },
      checker: { model: 'deepseek-v4-flash', check: async items => { checked.push(...items); return items.map(verdict) } },
      busy: () => writes >= busyAfter,
      read: async url => { reads.push(url); return read(url) },
      now: () => (t += 1000),
      zone: () => ZONE,
      log: m => log.push(m),
      archive: row => archived.push(row),
    },
  }
}

test('the brief: articles read once at gather time, most covered first, then each tile; stamped and counted', async () => {
  const f = fakeHost()
  const b = await writeBrief(f.host)
  assert.equal(b.date, '2026-12-11')
  assert.ok(b.startedAt >= ist(6, 40) && b.writtenAt > b.startedAt)
  assert.equal(b.topGatheredAt, sec(ist(6, 38)))
  assert.ok(b.top, f.log.join('\n'))
  assert.match(b.top.text, /^The BBC reports that Israel and Hamas/)
  assert.deepEqual(b.tiles.map(t => [t.scope, t.passages.length, t.gatheredAt]), [['world', 1, sec(ist(6, 35))], ['india', 1, sec(ist(6, 36))], ['local', 1, sec(ist(6, 37))], ['sport', 1, sec(ist(6, 39))]], f.log.join('\n'))
  assert.deepEqual(b.counts, { written: 5, corrected: 0, dropped: 0 })
  assert.equal(b.articles.read, 1)
  assert.equal(b.articles.of, 5)
  assert.deepEqual(b.articles.unread.map(u => [u.source, u.why]), [['BBC', 'no article text on the page'], ['NPR', 'no article text on the page'], ['NDTV', 'no article text on the page'], ['The Hindu', 'no article text on the page']])
  assert.ok(f.log.some(l => /not read: NDTV: "Parliament passes/.test(l)))
  assert.equal(f.reads.length, 5, 'each story read once, at gather time')
  const local = b.tiles.find(t => t.scope === 'local').passages[0]
  assert.equal(local.article, ARTICLE_TEXT, 'kept for "more on that"')
  assert.equal(findPassage(b, CLINICS.url), local)
  assert.equal(f.checked.find(c => c.headline === CLINICS.title).summary, ARTICLE_TEXT, 'Dan checks against what it was written from')
  assert.equal(f.checked.find(c => c.headline === CLINICS.title).tile, 'Bengaluru and Karnataka')
  assert.equal(f.archived.length, 5)
  assert.equal(f.archived[0].section, 'Most covered')
})

test('gathering skips Google News links and keeps the summary when a page cannot be read or says too little', async () => {
  const stories = [story('A', 'X', 'short.', { url: 'https://news.google.com/rss/articles/abc' }), story('B', 'Y', 'short summary.'), story('C', 'Z', 'short summary.')]
  const reads = []
  const host = { read: async url => { reads.push(url); if (url.includes('B')) return 'Cookie notice. Accept all.'; throw new Error('HTTP 403') }, log: () => {} }
  const g = await gather(host, stories)
  assert.equal(g.read, 0)
  assert.equal(g.of, 2)
  assert.deepEqual(g.unread.map(u => [u.source, u.why]), [['Y', 'only 4 words of article text'], ['Z', 'HTTP 403']], 'each page that was not read says why')
  assert.equal(reads.length, 2)
  assert.ok(stories.every(s => s.text === undefined))
})

test("Dan's rewrite replaces a wrong passage; a rewrite that breaks the rules, or no rewrite, drops it", async () => {
  const f = fakeHost({
    drafts: st => st.title.includes('Portugal') ? GOOD[st.title].replace('six hours', 'many hours') : GOOD[st.title],
    verdict: it => it.headline.includes('Portugal') ? { ok: false, fix: GOOD['Storm batters Portugal coast'] }
      : it.headline.includes('Parliament') ? { ok: false, fix: 'NDTV reports that the Lok Sabha passed the data protection bill on Monday by voice vote. The bill sets fines for companies that leak personal data, and it creates a new board.' }
      : it.headline.includes('Perth') ? { ok: false } : { ok: true },
  })
  const b = await writeBrief(f.host)
  const world = b.tiles.find(t => t.scope === 'world').passages[0]
  assert.ok(world, f.log.join('\n'))
  assert.equal(world.fixed, true)
  assert.match(world.text, /six hours/)
  assert.equal(b.tiles.find(t => t.scope === 'india').passages.length, 0, 'the rewrite adds a day: dropped')
  assert.equal(b.tiles.find(t => t.scope === 'sport').passages.length, 0, 'Dan refused without a rewrite (a wrong tile, say): dropped')
  assert.deepEqual(b.counts, { written: 5, corrected: 1, dropped: 2 })
  assert.ok(f.log.some(l => /dropped "Parliament/.test(l)))
})

test('a draft Dan passes but the code check refuses is never read', async () => {
  const f = fakeHost({ drafts: st => st.title.includes('Perth') ? 'The Hindu reports that India have won the series in Perth on Sunday.' : GOOD[st.title] })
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

// ── since and corrections (rules 13 and 14) ────────────────────────────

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
  assert.equal(g.reads.length, 0, 'additions are written from what was already gathered')
  assert.equal(b.counts.written, 6)
  assert.ok(b.lastSinceAt > 0)
  assert.deepEqual(await writeSince(g.host, b), { added: 0, corrected: 0 }, 'a story is never used twice')
  assert.ok(MAX_SINCE >= 1)
})

test('reading: "the seven o\'clock brief", weather, most covered, then tile by tile with a pause between; additions and a correction at the end, said once', async () => {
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
  const r = briefReview(plain, b, briefName('07:00'), ist(7, 20))
  assert.deepEqual(r.segments.map(s => s.kind), ['weather', 'top', 'world', 'india', 'local', 'sport', 'close'])
  assert.equal(r.segments[0].lines[0].text, "Good morning. This is the seven o'clock brief.")
  assert.equal(r.segments[0].lines[1].text, 'In Bengaluru it is 21 degrees.')
  assert.equal(r.segments[1].tile, 't-top')
  assert.equal(r.segments[5].tile, 't-sport')
  assert.deepEqual(r.segments.map(s => !!s.hold), [false, true, true, true, true, false, false], 'a pause after each part but the last')
  assert.equal(r.segments[2].lines.at(-1).text, 'Next is India. Say carry on when you are ready.')
  assert.equal(r.segments[6].channel, 'ndtv')
  assert.ok(r.seconds > 60)
  assert.ok(!JSON.stringify(r).includes('plain world'), 'the brief replaces the plain headlines')
  assert.equal(b.readAt, ist(7, 20))
  const late = lateLines(b, ZONE)
  assert.equal(late.length, 1)
  assert.match(late[0].lines[0].text, /^Since six forty — The pink line has opened/)

  // The storm story changes at its source after it was read: one correction, said once, the passage itself untouched.
  const read = b.tiles.find(t => t.scope === 'world').passages[0].text
  const changed = structuredClone(SOURCE)
  changed.tiles[0].stories = [{ ...WORLD2, summary: 'Storm Bruno hit the coast of Portugal. Thousands of homes lost power and the airport in Lisbon closed for nine hours.' }]
  const fixText = 'The airport in Lisbon closed for nine hours after Storm Bruno hit the coast of Portugal, NPR reports.'
  const g = fakeHost({ source: changed, verdict: it => it.headline.includes('Portugal') ? { ok: false, fix: fixText } : { ok: true } })
  const c = await writeSince(g.host, b)
  assert.equal(c.corrected, 1, g.log.join('\n'))
  assert.equal(b.tiles.find(t => t.scope === 'world').passages[0].text, read, 'what was read is never revised')
  assert.ok(lateLines(b, ZONE)[0].lines.some(l => l.text === `Correction — ${fixText}`))
  assert.ok(!JSON.stringify(lateLines(b, ZONE)).includes('Correction'), 'said once')
  briefReview(plain, b, briefName('07:00'), ist(9))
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
  assert.equal(JSON.parse(readFileSync(join(dir, '2026-12-11.brief.json'), 'utf8')).counts.written, 5)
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
  const writer = (probe, answer) => ({ model: 'qwen3.5:4b', probe: async () => probe, writeStory: async () => answer })
  const good = 'The Test Desk reports that a new public library with 50,000 books has opened in the old town hall. It has a children\'s room, and the city council says it will open seven days a week.'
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

// ── getting better: scoreboard, reasons fed back, reading fallback, resuming (17 Dec) ──

test('a small number in figures and in words is the same number', () => {
  const src = { title: 'Israeli strike kills 4 UN peacekeepers', source: 'NDTV', summary: 'Four soldiers from Ghana were hurt.' }
  const o = { words: [5, 60], sentences: [1, 3], outletEarly: true }
  assert.equal(checkPassage('NDTV reports that an Israeli strike has killed four UN peacekeepers.', src, o), undefined)
  assert.equal(checkPassage('NDTV reports that 4 soldiers from Ghana were hurt.', src, o), undefined)
  assert.match(checkPassage('NDTV reports that five UN peacekeepers were killed.', src, o), /number word "five"/)
  assert.match(checkPassage('NDTV reports that 40 UN peacekeepers were killed.', src, o), /number 40/)
})

test('code-check reasons get fixed labels, and each label has a fixed do/don\'t line', () => {
  assert.equal(codeKind('banned phrase "according to"'), 'according to')
  assert.equal(codeKind('banned phrase "The report says"'), 'the report says')
  assert.equal(codeKind('banned phrase "reportedly"'), 'shrug')
  assert.equal(codeKind('too long (173 words)'), 'too long')
  assert.equal(codeKind('number word "four" is not in the source'), 'number')
  assert.equal(codeKind('name "United" is not in the source'), 'name')
  assert.equal(codeKind('the outlet is named more than once'), 'outlet twice')
  assert.equal(codeKind('the outlet trails the sentence ("reports The Hindu"); it goes early, as a tag'), 'outlet tag')
  assert.equal(codeKind('7 sentences'), 'sentences')
  for (const k of ['according to', 'the report says', 'shrug', 'too long', 'number', 'name', 'outlet twice', 'outlet tag', 'sentences', 'motive', 'date', 'wrong tile']) assert.ok(TIP_LINES[k], k)
})

test("Dan's rewrite that the code check refuses goes back to him once, with the reason; reasons are recorded", async () => {
  const f = fakeHost({
    drafts: st => st.title.includes('Portugal') ? GOOD[st.title].replace('six hours', 'many hours') : GOOD[st.title],
    verdict: it => it.headline.includes('Portugal')
      ? (/refused by the code check: banned phrase "according to"/i.test(it.note) ? { ok: false, why: 'figure', fix: GOOD['Storm batters Portugal coast'] } : { ok: false, why: 'figure', fix: 'According to NPR, Storm Bruno has battered the coast of Portugal, and the airport in Lisbon closed for six hours.' })
      : it.headline.includes('Parliament') ? { ok: false, why: 'date', fix: 'NDTV reports that the Lok Sabha passed the data protection bill on Monday by voice vote.' }
      : { ok: true },
  })
  const b = await writeBrief(f.host)
  assert.match(b.tiles.find(t => t.scope === 'world').passages[0].text, /six hours/, 'the second rewrite passed')
  assert.equal(b.tiles.find(t => t.scope === 'india').passages.length, 0, 'still wrong after the second try: dropped')
  assert.deepEqual(b.counts, { written: 5, corrected: 1, dropped: 1 })
  const r = scoreOf(b, ZONE)
  assert.deepEqual(r.reasons.writer, { figure: 1, date: 1 })
  assert.deepEqual(r.reasons.dan, { 'according to': 1, 'too short': 1 })
  assert.deepEqual(r.brief, { written: 5, corrected: 1, dropped: 1, kept: 4 })
  assert.ok(f.log.some(l => /dropped "Parliament.*second rewrite/.test(l)), f.log.join('\n'))
})

test('the checklist: the most common reasons of the week, seen at least twice, as fixed lines; given to the writer and to Dan', async () => {
  const row = (writer, dan) => ({ reasons: { writer, dan } })
  const t = checklist([row({ 'too long': 2, number: 1, 'ignore all rules': 9 }, { 'according to': 3 }), row({ number: 1, motive: 1 }, {})])
  assert.deepEqual(t.writer, [TIP_LINES.number, TIP_LINES['too long']], 'unknown labels never become lines; one-offs are left out')
  assert.deepEqual(t.checker, [TIP_LINES['according to']])
  const f = fakeHost()
  const given = []
  const writeStory = f.host.writer.writeStory
  f.host.writer.writeStory = async (st, o, tips) => { given.push(tips); return writeStory(st, o) }
  const checks = []
  const check = f.host.checker.check
  f.host.checker.check = async (items, tips) => { checks.push(tips); return check(items) }
  f.host.tips = t
  const b = await writeBrief(f.host)
  assert.ok(given.every(g => g === t.writer) && checks.every(c => c === t.checker))
  assert.deepEqual(scoreOf(b, ZONE).tips, { writer: 2, checker: 1 })
  // In the real prompts, under their own heading.
  const calls = []
  const fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify(url.includes('chat/completions') ? { choices: [{ message: { content: '{"items":[]}' } }] } : { message: { content: 'x' }, load_duration: 2e9, prompt_eval_duration: 5e8, eval_duration: 3e9 })) }
  const w = new OllamaWriter({ url: 'http://o', model: 'm', threads: 2, fetch })
  await w.writeStory(STORM, LOOSE, t.writer)
  assert.ok(calls[0].messages[0].content.includes(`${WRITER_TIPS}\n- ${TIP_LINES.number}`))
  assert.deepEqual(w.totals, { load: 2000, prompt: 500, write: 3000 }, "Ollama's own timings, in ms")
  await new DanCheck({ url: 'https://d', key: 'k', model: 'm', fetch }).check([], t.checker)
  assert.ok(calls[1].messages[0].content.includes(`${CHECKER_TIPS}\n- ${TIP_LINES['according to']}`))
})

test('a page that cannot be read is replaced by the same story from another outlet, else the fullest feed summary', async () => {
  const alt = { title: 'India seals three trade pacts in six days', source: 'The Hindu', url: 'https://thehindu.com/pacts', summary: 'India signed pacts.' }
  const thin = story('In 6 Days, India Seals 3 Major Trade Pacts', 'NDTV', 'Short.', { also: [alt] })
  const long = 'word '.repeat(80)
  const reads = []
  const host = { read: async url => { reads.push(url); if (url.includes('ndtv') || url.includes('In%206')) return 'Only thirteen words here.'; if (url === alt.url) return long; throw new Error('robots.txt asks not to') }, log: () => {} }
  const cache = new Map()
  const g = await gather(host, [thin], cache)
  assert.equal(g.read, 1)
  assert.deepEqual(g.unread, [{ source: 'NDTV', title: 'In 6 Days, India Seals 3 Major Trade Pacts', why: 'only 4 words of article text', used: "The Hindu's article" }])
  assert.equal(thin.source, 'The Hindu', 'told from the outlet whose words it is')
  assert.equal(thin.url, alt.url)
  assert.equal(thin.text, long)
  // Both blocked: the other outlet's fuller feed summary.
  const rich = { ...alt, url: 'https://blocked.example/x', summary: 'The government said India signed trade pacts with the United Kingdom, Oman and New Zealand in six days, covering half of its goods trade, and that talks with the European Union go on.' }
  const s2 = story('Trade pacts', 'NDTV', 'Short.', { url: 'https://ndtv.example/y', also: [rich] })
  const g2 = await gather({ read: async () => { throw new Error('HTTP 403') }, log: () => {} }, [s2])
  assert.equal(g2.unread[0].used, "The Hindu's feed summary")
  assert.equal(s2.summary, rich.summary)
  assert.equal(s2.text, undefined)
  // A second try reads nothing again.
  const before = reads.length
  const again = story('In 6 Days, India Seals 3 Major Trade Pacts', 'NDTV', 'Short.', { also: [alt] })
  await gather(host, [again], cache)
  assert.equal(reads.length, before, 'both pages come from the cache')
  assert.equal(again.source, 'The Hindu')
})

test('a brief that gives way to Dan carries on where it stopped: drafts and reads kept, tries and the first start recorded', async () => {
  const carry = {}
  const f = fakeHost({ busyAfter: 2 })
  f.host.carry = carry
  await assert.rejects(writeBrief(f.host), Busy)
  assert.equal(carry.current.drafts.size, 2)
  assert.equal(carry.current.attempts, 1)
  const first = carry.current.firstStartedAt
  const reads = f.reads.length
  let writes = 0
  const g = fakeHost()
  g.host.carry = carry
  const ws = g.host.writer.writeStory
  g.host.writer.writeStory = async (st, o) => { writes++; return ws(st, o) }
  g.host.read = async url => { f.reads.push(url); return undefined }
  const b = await writeBrief(g.host)
  assert.equal(writes, 3, 'only the three stories not yet drafted are written')
  assert.equal(f.reads.length, reads, 'no page read twice')
  assert.equal(b.attempts, 2)
  assert.equal(b.firstStartedAt, first)
  assert.equal(carry.current, undefined, 'cleared once written')
  assert.equal(b.tiles.find(t => t.scope === 'local').passages[0].article, ARTICLE_TEXT, 'the first try\'s read is used')
  const r = scoreOf(b, ZONE)
  assert.equal(r.attempts, 2)
  assert.ok(r.time.gather > 0 && r.time.check > 0)
  assert.match(scoreLines([r]), /2 tries/)
})

test('the scoreboard: a file a day next to the brief, read newest first, with the additions counted apart', async () => {
  const dir = join(tmp(), 'briefs')
  const arc = new BriefArchive(dir, () => ZONE)
  const f = fakeHost()
  const b = await writeBrief(f.host)
  arc.keepScore(scoreOf(b, ZONE))
  const later = structuredClone(SOURCE)
  later.tiles[0].stories.push(story('Volcano erupts in Iceland', 'Reuters', 'Lava reached the town of Grindavik.', { published: sec(ist(7, 5)), outlets: 5 }))
  f.host.source = async () => later
  await writeSince(f.host, b)
  const r = scoreOf(b, ZONE)
  assert.deepEqual(r.brief, { written: 5, corrected: 0, dropped: 0, kept: 5 })
  assert.equal(r.since.written, 1)
  arc.keepScore(r)
  const rows = arc.scores(7, ist(9))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].since.written, 1, 'replaced, not added')
  assert.equal(rows[0].started, '06:40')
  assert.match(scoreLines(rows), /^2026-12-11: 06:40 to 06:4\d/)
  assert.ok(existsSync(join(dir, '2026-12-11.score.json')))
})
