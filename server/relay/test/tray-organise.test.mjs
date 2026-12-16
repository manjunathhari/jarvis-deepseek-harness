// Unit tests for the tidy tray (docs/conversations.md): month counts beyond the newest rows,
// one month on request, the quiet gap, conversations Dan's announcements started, and search.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ChatLog } from '../src/chat-log.ts'
import { ArtifactStore } from '../src/artifacts.ts'
import { ConversationStore, DEFAULT_GAP_HOURS, RECENT_ROWS, kindOf, monthKey } from '../src/conversations.ts'
import { TrayIndex, find, findText, plainText, titleMatches } from '../src/tray-search.ts'
import { parseClientFrame } from '../src/protocol.ts'
import { handoverNote } from '../src/context-budget.ts'

const root = mkdtempSync(join(tmpdir(), 'tray-org-'))
test.after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = () => join(root, `t${++n}`)
const H = 3_600_000

function setup(dir = fresh()) {
  const chat = new ChatLog(join(dir, 'chat', 'chat.jsonl'))
  const arts = new ArtifactStore(join(dir, 'arts'))
  const conv = new ConversationStore(join(dir, 'conv'), () => ({ lines: chat.all(), artifacts: [] }))
  const index = new TrayIndex(join(dir, 'conv'))
  chat.onAdd = l => { const c = conv.addLine(l); index.addLine(c, l) }
  arts.onCreate = (r, parent) => { conv.addArtifact(r.artifactId, parent); index.setItem(r.artifactId, `${r.title} ${plainText(r.type, r.versions.at(-1).content)}`) }
  arts.onUpdate = r => index.setItem(r.artifactId, `${r.title} ${plainText(r.type, r.versions.at(-1).content)}`)
  const summary = id => arts.summary(id)
  const tray = () => conv.tray(summary)
  let r = 0
  const say = (text, at) => {
    const id = `q${++r}`
    conv.beginRequest(id)
    chat.add({ id: `${id}:me`, who: 'me', text, device: 'phone', ...(at ? { at } : {}) })
    chat.add({ id: `${id}:dan`, who: 'dan', text: `Done: ${text}`, device: 'phone', ...(at ? { at } : {}) })
    return id
  }
  const items = function* () {
    for (const [id, l] of conv.links()) {
      const s = arts.summary(id)
      if (!s) continue
      yield { artifactId: id, title: s.title, type: s.type, kind: kindOf(s.type), version: s.versions.at(-1), updated: s.updated, conversationId: l.c, ...(l.d ? { deletedAt: l.d } : {}) }
    }
  }
  const search = (q, kind) => find({ index, conversations: () => conv.all(), currentId: () => conv.currentId, items, count: () => 0 }, q, kind)
  return { dir, chat, arts, conv, index, tray, say, search }
}

test('the tray frame: the newest rows, a count per month for the rest, and one month on request', () => {
  const s = setup()
  // Conversations a month apart, oldest first, more than the frame holds.
  const total = RECENT_ROWS + 40
  // Within the last 90 days, so none of them is in the Archive.
  const base = Date.now() - 80 * 24 * H
  for (let i = 0; i < total; i++) {
    s.say(`topic number ${i}`)
    const m = s.conv.current()
    m.created = base + i * 2 * H
    m.updated = base + i * 2 * H + 60_000
    s.conv.start()
  }
  const t = s.tray()
  assert.equal(t.conversations.length, RECENT_ROWS)
  assert.equal(t.older.reduce((a, b) => a + b.count, 0), 40)
  assert.ok(t.older.every(o => /^\d{4}-\d{2}$/.test(o.month)))
  assert.equal(t.gapHours, DEFAULT_GAP_HOURS)
  // The oldest month's rows come on request, newest first, and include the older ones.
  const oldest = monthKey(base + 60_000)
  const rows = s.conv.month(oldest, id => s.arts.summary(id))
  // Every conversation updated in that month (the 8 days of test data can straddle a month end).
  const inOldest = Array.from({ length: total }, (_, i) => base + i * 2 * H + 60_000).filter(u => monthKey(u) === oldest).length
  assert.equal(rows.length, inOldest)
  assert.ok(rows.length > 0)
  assert.ok(rows.every(r => monthKey(r.updated) === oldest))
  assert.ok(rows[0].updated >= rows[rows.length - 1].updated)
  assert.deepEqual(s.conv.month('1999-01', id => s.arts.summary(id)), [])
})

test('quiet gap: only after the gap, never on an empty or just reopened conversation, and settable', () => {
  const s = setup()
  assert.equal(s.conv.quiet(), false, 'empty: nothing to set aside')
  s.say('plan the garden')
  assert.equal(s.conv.quiet(), false)
  const later = Date.now() + 3 * H + 1000
  assert.equal(s.conv.quiet(later), true)
  assert.equal(s.conv.setGapHours(6), true)
  assert.equal(s.conv.quiet(later), false)
  assert.equal(s.conv.quiet(Date.now() + 6 * H + 1000), true)
  assert.equal(s.conv.setGapHours(0), true)
  assert.equal(s.conv.quiet(Date.now() + 100 * H), false, '0 = never')
  assert.equal(s.conv.setGapHours(5), false, 'only the choices')
  assert.equal(s.conv.setGapHours('3'), false)
  s.conv.setGapHours(3)
  // A conversation reopened now is not quiet, however old its last line.
  const old = s.conv.currentId
  s.conv.current().updated = Date.now() - 10 * H
  s.conv.start()
  s.say('something else')
  s.conv.open(old)
  assert.equal(s.conv.quiet(), false)
  assert.equal(s.conv.quiet(Date.now() + 3 * H + 1000), true)
  // The choice is kept with the index.
  const again = new ConversationStore(join(s.dir, 'conv'), () => ({ lines: [], artifacts: [] }))
  assert.equal(again.gapHours, 3)
})

test('a conversation Dan\'s announcement started keeps its source until the user speaks', () => {
  const s = setup()
  s.say('first thing')
  s.conv.start()
  s.conv.markSource('reminder')
  s.chat.add({ id: 'helper-1:dan', who: 'dan', text: 'Reminder: call the bank.', device: 'phone', origin: 'helper' })
  const id = s.conv.currentId
  s.conv.meta(id).created -= 1000
  assert.equal(s.conv.meta(id).source, 'reminder')
  s.conv.start()
  const row = s.tray().conversations.find(c => c.id === id)
  assert.equal(row.source, 'reminder')
  // Marking never touches a conversation that already has something in it.
  s.say('hello')
  s.conv.markSource('alfred')
  assert.equal(s.conv.current().source, undefined)
  // The user replying in an announcement's conversation makes it an ordinary one.
  s.conv.open(id)
  s.say('ok, done that')
  assert.equal(s.conv.meta(id).source, undefined)
  // start() can carry a source too.
  s.conv.start('alfred')
  assert.equal(s.conv.current().source, 'alfred')
})

test('the handover note after a quiet gap carries the last exchanges', () => {
  const note = handoverNote([{ who: 'me', text: 'plan the garden' }, { who: 'dan', text: 'Here is a plan.' }], 'quiet', { title: 'Garden', hours: 3 })
  assert.match(note, /Nothing was said for 3 hours/)
  assert.match(note, /"Garden"/)
  assert.match(note, /User: plan the garden/)
  assert.match(note, /refers back/)
})

test('plain text of artefacts: markup out, words in', () => {
  assert.equal(plainText('html', '<html><style>p{color:red}</style><script>var x=1</script><p>EV&nbsp;charger <b>quotes</b></p></html>'), 'EV charger quotes')
  assert.equal(plainText('markdown', '# Quotes\n\n| a | b |\n[link text](http://x)'), 'Quotes a b link text')
  assert.match(plainText('react', 'export default function App(){ return <div className="p-4">Home power budget</div> }'), /Home power budget/)
  assert.equal(plainText('svg', '<svg><text>Donor figure</text></svg>'), 'Donor figure')
  assert.ok(plainText('markdown', 'x '.repeat(300_000)).length <= 200_000)
})

test('title matching: every word, the last a prefix', () => {
  assert.ok(titleMatches('EV charger quotes compared', 'ev charg'))
  assert.ok(titleMatches('EV charger quotes compared', 'quotes'))
  assert.ok(!titleMatches('EV charger quotes compared', 'garage'))
  assert.ok(!titleMatches('anything', '  '))
})

test('search: artefacts by title and by words inside, conversations, and lines said', () => {
  const s = setup()
  s.say('get three quotes for the EV charger, wall box only')
  const q = s.arts.create('markdown', 'EV charger quotes compared', '# Quotes\nThree wall boxes.')
  const evConv = s.conv.currentId
  s.conv.start()
  s.say('home budget please')
  s.arts.create('react', 'Home power budget', 'export default () => <div>the 7 kW EV charger adds about 300 units a month</div>')
  s.arts.create('svg', 'Garden plan', '<svg><text>roses</text></svg>')
  const f = s.search('ev charg')
  assert.deepEqual(f.artifacts.map(a => a.title), ['EV charger quotes compared', 'Home power budget'], 'title match first, then a match inside')
  assert.equal(f.artifacts[0].conversationId, evConv)
  assert.equal(f.artifacts[0].snippet, undefined)
  assert.match(f.artifacts[1].snippet, /EV charger adds/)
  assert.ok(f.conversations.some(c => c.id === evConv))
  assert.ok(f.lines.some(l => l.who === 'me' && /wall box/.test(l.snippet) && l.conversationId === evConv))
  assert.equal(f.counts.document, 1)
  assert.equal(f.counts.app, 1)
  assert.equal(f.counts.picture, 1)
  // A kind narrows the artefacts; no words lists the newest of that kind.
  assert.deepEqual(s.search('ev charg', 'document').artifacts.map(a => a.artifactId), [q.artifactId])
  const lib = s.search('', 'picture')
  assert.deepEqual(lib.artifacts.map(a => a.title), ['Garden plan'])
  assert.deepEqual(lib.lines, [])
  // A new version is found by its new words, not the old ones.
  s.arts.update(q.artifactId, '# Quotes\nFour solar panels.')
  assert.equal(s.search('wall boxes').artifacts.length, 0)
  assert.equal(s.search('solar').artifacts[0].artifactId, q.artifactId)
  // Deleted ones stay findable, marked.
  s.conv.setDeleted(q.artifactId, true)
  assert.ok(s.search('solar').artifacts[0].deletedAt > 0)
  // Nothing found, and odd input, are fine.
  const none = s.search('zebra')
  assert.equal(none.artifacts.length + none.conversations.length + none.lines.length, 0)
  assert.match(findText(none), /Nothing in the tray matches "zebra"/)
  assert.doesNotThrow(() => s.search('"* OR NEAR( -'))
  assert.match(findText(f), /art-[a-z0-9]+ "EV charger quotes compared"/)
})

test('the index is built again from the files, and only once', async () => {
  const s = setup()
  s.say('the hernia case report')
  s.arts.create('markdown', 'Case report draft', 'Right lobe, open, hernia at three months.')
  s.index.close()
  rmSync(join(s.dir, 'conv', 'search.db'), { force: true })
  const ix = new TrayIndex(join(s.dir, 'conv'))
  assert.equal(ix.ready, false)
  const n = await ix.rebuild({
    conversations: () => s.conv.all().map(c => ({ id: c.id, lines: () => s.conv.linesOf(c.id) })),
    items: () => s.conv.links().map(([id]) => id),
    text: id => { const a = s.arts.latestOf(id); return a && `${a.title} ${plainText(a.type, a.content)}` },
  })
  assert.deepEqual(n, { lines: 2, items: 1 })
  assert.equal(ix.ready, true)
  assert.equal(ix.matchItems('lobe').length, 1)
  assert.equal(ix.matchLines('hernia').length, 2)
  // A line seen twice is indexed once.
  ix.addLine(s.conv.currentId, s.conv.currentLines()[0])
  assert.equal(ix.size().lines, 2)
  ix.close()
  const again = new TrayIndex(join(s.dir, 'conv'))
  assert.equal(again.ready, true)
  again.close()
})

test('tray.do: search, month and gap', () => {
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"search","query":"ev charger","kind":"document"}'),
    { v: 1, type: 'tray.do', action: 'search', query: 'ev charger', kind: 'document' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"search"}'), { v: 1, type: 'tray.do', action: 'search' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"month","month":"2026-11"}'), { v: 1, type: 'tray.do', action: 'month', month: '2026-11' })
  assert.deepEqual(parseClientFrame('{"v":1,"type":"tray.do","action":"gap","hours":6}'), { v: 1, type: 'tray.do', action: 'gap', hours: 6 })
  for (const bad of [
    '{"v":1,"type":"tray.do","action":"month"}',
    '{"v":1,"type":"tray.do","action":"month","month":"2026-13"}',
    '{"v":1,"type":"tray.do","action":"gap"}',
    '{"v":1,"type":"tray.do","action":"gap","hours":1.5}',
    '{"v":1,"type":"tray.do","action":"gap","hours":30}',
    '{"v":1,"type":"tray.do","action":"search","kind":"video"}',
    `{"v":1,"type":"tray.do","action":"search","query":"${'x'.repeat(201)}"}`,
  ]) assert.throws(() => parseClientFrame(bad), undefined, bad)
})
