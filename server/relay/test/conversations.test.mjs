// Unit tests for conversations and the artefact tray (docs/conversations.md).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ChatLog } from '../src/chat-log.ts'
import { ArtifactStore } from '../src/artifacts.ts'
import { ConversationStore, MIGRATION_GAP_MS, NEW_TITLE, kindOf, migrate, titleFrom } from '../src/conversations.ts'

const root = mkdtempSync(join(tmpdir(), 'conv-'))
test.after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = () => join(root, `t${++n}`)

/** A chat log, an artefact store and the conversations over them, wired as index.ts does. */
function setup(dir = fresh(), seed) {
  const chat = new ChatLog(join(dir, 'chat', 'chat.jsonl'))
  const arts = new ArtifactStore(join(dir, 'arts'))
  if (seed) seed(chat, arts)
  const conv = new ConversationStore(join(dir, 'conv'), () => ({ lines: chat.all(), artifacts: [...arts.allSummaries().values()] }))
  chat.onAdd = l => conv.addLine(l)
  arts.onCreate = (r, parent) => conv.addArtifact(r.artifactId, parent)
  const tray = () => conv.tray(id => arts.summary(id))
  let r = 0
  const say = (text, device = 'phone') => {
    const id = `q${++r}`
    conv.beginRequest(id)
    chat.add({ id: `${id}:me`, who: 'me', text, device })
    chat.add({ id: `${id}:dan`, who: 'dan', text: `Done: ${text}`, device })
    return id
  }
  return { dir, chat, arts, conv, tray, say }
}

test('titles: the first request, one line, 40 characters at most', () => {
  assert.equal(titleFrom('  hello\n there '), 'hello there')
  const long = titleFrom('we have consent, right lobe, open, hernia at three months')
  assert.equal(long.length, 40)
  assert.ok(long.endsWith('…'))
  assert.equal(titleFrom('   '), NEW_TITLE)
})

test('kinds the user sees', () => {
  assert.equal(kindOf('react'), 'app')
  assert.equal(kindOf('html'), 'app')
  assert.equal(kindOf('html', '.archify/x/y.html'), 'diagram')
  assert.equal(kindOf('markdown'), 'document')
  assert.equal(kindOf('svg'), 'picture')
  assert.equal(kindOf('mermaid'), 'diagram')
  assert.equal(kindOf('code'), 'code')
})

test('the tray holds only this conversation; new empties it; reopening brings it back unchanged', () => {
  const s = setup()
  s.say('we have consent, right lobe, open, hernia at three months')
  const draft = s.arts.create('markdown', 'Case report draft', '# v1')
  s.arts.update(draft.artifactId, '# v2')
  const shortlist = s.arts.create('markdown', 'Journal shortlist', '- A', undefined, undefined, draft.artifactId)
  s.arts.create('svg', 'Donor hernia figure', '<svg/>')
  let t = s.tray()
  assert.equal(t.conversation.title, 'we have consent, right lobe, open, hern…')
  assert.deepEqual(t.artifacts.map(a => [a.title, a.kind, a.version, a.parentId ?? null]), [
    ['Case report draft', 'document', 2, null],
    ['Journal shortlist', 'document', 1, draft.artifactId],
    ['Donor hernia figure', 'picture', 1, null],
  ])
  const first = t.conversation.id

  s.conv.start()
  t = s.tray()
  assert.notEqual(t.conversation.id, first)
  assert.equal(t.conversation.title, NEW_TITLE)
  assert.deepEqual(t.artifacts, [])
  assert.deepEqual(t.conversations.map(c => [c.id, c.count]), [[first, 3]])
  assert.deepEqual(s.conv.since('phone', undefined, s.chat.latestSeq).lines, [])

  s.say('add a sport tile')
  s.arts.create('react', 'Sport tile sketch', 'export default () => null')
  assert.equal(s.tray().artifacts.length, 1)
  assert.equal(s.tray().conversation.title, 'add a sport tile')

  const back = s.conv.open(first)
  assert.equal(back.id, first)
  t = s.tray()
  assert.deepEqual(t.artifacts.map(a => a.title), ['Case report draft', 'Journal shortlist', 'Donor hernia figure'])
  assert.equal(t.artifacts[0].versions, 2)
  assert.equal(s.arts.get(draft.artifactId).versions[0].content, '# v1', 'versions unchanged')
  assert.deepEqual(s.conv.since('phone', undefined, s.chat.latestSeq).lines.map(l => l.who), ['me', 'dan'])
  assert.equal(t.conversations[0].title, 'add a sport tile')
  assert.ok(shortlist)
})

test('a device showing another conversation gets this one whole (reset)', () => {
  const s = setup()
  s.say('one')
  const a = s.conv.currentId
  s.conv.start()
  s.say('two')
  const r = s.conv.since('phone', 2, s.chat.latestSeq, 200, a)
  assert.equal(r.reset, true)
  assert.deepEqual(r.lines.map(l => l.text), ['two', 'Done: two'])
  const same = s.conv.since('phone', s.chat.latestSeq - 1, s.chat.latestSeq, 200, s.conv.currentId)
  assert.equal(same.reset, false)
  assert.deepEqual(same.lines.map(l => l.text), ['Done: two'])
  assert.deepEqual(s.conv.since('pc', undefined, s.chat.latestSeq).lines, [], 'each device sees only its own lines')
})

test("Dan's reply joins the conversation its request began in, even after a switch", () => {
  const s = setup()
  s.conv.beginRequest('r9')
  s.chat.add({ id: 'r9:me', who: 'me', text: 'make a plan', device: 'pc' })
  const a = s.conv.currentId
  s.conv.start()
  s.chat.add({ id: 'r9:dan', who: 'dan', text: 'Here is the plan.', device: 'pc' })
  assert.deepEqual(s.conv.linesOf(a).map(l => l.id), ['r9:me', 'r9:dan'])
  assert.deepEqual(s.conv.currentLines(), [])
})

test('an artefact made during a running request files under that request\'s conversation', () => {
  const s = setup()
  s.conv.beginRequest('r1')
  s.chat.add({ id: 'r1:me', who: 'me', text: 'draw it', device: 'pc' })
  const home = s.conv.currentId
  s.arts.onCreate = (r) => s.conv.addArtifact(r.artifactId, undefined, 'r1') // index.ts passes the running request
  s.conv.start()
  const f = s.arts.create('svg', 'Figure', '<svg/>')
  assert.equal(s.conv.link(f.artifactId).c, home)
  assert.deepEqual(s.tray().artifacts, [])
})

test('delete is a mark: the artefact stays findable in its conversation and can be restored', () => {
  const s = setup()
  s.say('x')
  const a = s.arts.create('html', 'First figure sketch', '<p>1</p>')
  const b = s.arts.create('html', 'Child', '<p>2</p>', undefined, undefined, a.artifactId)
  s.conv.setDeleted(a.artifactId, true)
  let t = s.tray()
  const gone = t.artifacts.find(x => x.artifactId === a.artifactId)
  assert.ok(gone.deletedAt > 0)
  assert.equal(t.artifacts.find(x => x.artifactId === b.artifactId).parentId, undefined, 'a child of a deleted parent stands alone')
  assert.ok(existsSync(join(s.dir, 'arts', `${a.artifactId}.json`)), 'the file is kept')
  assert.deepEqual(s.conv.artifactsOf(), [b.artifactId])
  s.conv.start()
  assert.equal(s.tray().conversations[0].count, 1, 'counts leave deleted ones out')
  s.conv.setDeleted(a.artifactId, false)
  assert.equal(s.tray().conversations[0].count, 2)
})

test('new conversation on an empty one reuses it; leaving a blank one drops it', () => {
  const s = setup()
  const a = s.conv.start().id
  assert.equal(s.conv.start().id, a)
  s.say('hello')
  const first = s.conv.currentId
  s.conv.start()
  const blank = s.conv.currentId
  s.conv.open(first)
  assert.equal(s.conv.meta(blank), undefined)
  assert.deepEqual(s.tray().conversations, [])
})

test('rename: user titles stick and are cleaned', () => {
  const s = setup()
  const id = s.conv.currentId
  assert.equal(s.conv.rename(id, '   '), undefined)
  s.conv.rename(id, 'Hernia\ncase report')
  s.say('first request')
  assert.equal(s.tray().conversation.title, 'Hernia case report')
})

test('everything survives a restart', () => {
  const s = setup()
  s.say('one')
  s.arts.create('markdown', 'Doc', '# a')
  const id = s.conv.currentId
  const again = setup(s.dir)
  assert.equal(again.conv.currentId, id)
  assert.equal(again.tray().artifacts.length, 1)
  assert.deepEqual(again.conv.since('phone', undefined, again.chat.latestSeq).lines.map(l => l.text), ['one', 'Done: one'])
})

test('first start groups old chat and artefacts: nothing deleted, versions kept', () => {
  const H = 3600_000
  const t0 = Date.parse('2026-12-09T04:00:00Z')
  const line = (seq, at, who, text) => ({ seq, id: `r${seq}:${who}`, who, text, at, device: 'phone' })
  const lines = [
    line(1, t0, 'me', 'morning room tiles please'), line(2, t0 + 60_000, 'dan', 'ok'),
    line(3, t0 + 2 * H, 'me', 'add a sport tile'), line(4, t0 + 2 * H + 1000, 'dan', 'ok'),
    line(5, t0 + 6 * H, 'me', 'hernia case report'), line(6, t0 + 6 * H + 1000, 'dan', 'ok'),
  ]
  const arts = [
    { artifactId: 'art-old', title: 'Old plan', type: 'markdown', created: t0 - 48 * H, updated: t0, versions: [1, 2, 3] },
    { artifactId: 'art-tile', title: 'Sport tile', type: 'react', created: t0 + 2 * H + 500, updated: t0, versions: [1] },
    { artifactId: 'art-draft', title: 'Draft', type: 'markdown', created: t0 + 7 * H, updated: t0, versions: [1, 2] },
  ]
  const m = migrate(lines, arts)
  assert.equal(m.conversations.length, 3)
  const byId = Object.fromEntries(m.conversations.map(c => [c.id, c]))
  assert.match(byId[m.links['art-old'].c].title, /^Earlier work · 7 Dec 2026$/)
  assert.equal(byId[m.links['art-tile'].c].title, 'morning room tiles please')
  assert.equal(byId[m.links['art-draft'].c].title, 'hernia case report')
  assert.equal(m.current, m.links['art-draft'].c)
  assert.equal(m.lines.get(m.links['art-tile'].c).length, 4, 'the 3 h gap splits, a 2 h one does not')
  assert.ok(MIGRATION_GAP_MS === 3 * H)
})

test('the real first start: existing files grouped, artefact files untouched', () => {
  const dir = fresh()
  let before
  const s = setup(dir, (chat, arts) => {
    chat.add({ id: 'r1:me', who: 'me', text: 'draft the paper', device: 'pc' })
    chat.add({ id: 'r1:dan', who: 'dan', text: 'Done.', device: 'pc' })
    const a = arts.create('markdown', 'Paper', '# 1')
    arts.update(a.artifactId, '# 2')
    before = readFileSync(join(dir, 'arts', `${a.artifactId}.json`), 'utf8')
  })
  const id = readdirSync(join(dir, 'arts')).find(f => f.endsWith('.json')).slice(0, -5)
  assert.equal(readFileSync(join(dir, 'arts', `${id}.json`), 'utf8'), before)
  const t = s.tray()
  assert.equal(t.conversation.title, 'draft the paper')
  assert.deepEqual(t.artifacts.map(a => [a.title, a.version]), [['Paper', 2]])
  assert.deepEqual(s.conv.since('pc', undefined, s.chat.latestSeq).lines.map(l => l.id), ['r1:me', 'r1:dan'])
})

test('a broken index is kept aside, never silently lost', () => {
  const s = setup()
  s.say('hi')
  writeFileSync(join(s.dir, 'conv', 'index.json'), '{not json')
  const warnings = []
  new ConversationStore(join(s.dir, 'conv'), () => ({ lines: [], artifacts: [] }), m => warnings.push(m))
  assert.ok(readdirSync(join(s.dir, 'conv')).some(f => f.startsWith('index.broken-')))
  assert.ok(warnings.some(w => /unreadable/.test(w)))
})

test('twenty artefacts list fast', () => {
  const s = setup()
  s.say('lots')
  for (let i = 0; i < 20; i++) s.arts.create('markdown', `Doc ${i}`, '# x'.repeat(5000))
  const again = setup(s.dir)
  const t0 = performance.now()
  const t = again.tray()
  const ms = performance.now() - t0
  assert.equal(t.artifacts.length, 20)
  assert.ok(ms < 500, `tray built in ${ms.toFixed(1)} ms`)
})

test("a helper's artefact goes to the conversation it was started in, even after the user moved on", () => {
  const s = setup()
  s.say('draw g')
  const home = s.conv.currentId
  s.arts.onCreate = (r, parent, conv) => s.conv.addArtifact(r.artifactId, parent, undefined, conv)
  s.conv.start()
  s.say('something else')
  const a = s.arts.create('svg', 'g = GM/r²', '<svg/>', undefined, undefined, undefined, home)
  assert.equal(s.conv.link(a.artifactId).c, home)
  assert.deepEqual(s.tray().artifacts, [])
})

test('each artefact knows the request that made it and the ones that changed it', () => {
  const s = setup()
  let running
  // As index.ts: Dan's own name the running request; a helper's, the request that started it.
  s.arts.onCreate = (r, parent, conversationId, requestId) => s.conv.addArtifact(r.artifactId, parent, requestId !== undefined ? requestId : conversationId === undefined ? running : undefined, conversationId)
  s.arts.onUpdate = (r, requestId) => s.conv.updatedBy(r.artifactId, requestId === undefined ? running : requestId ?? undefined)
  running = 'r1'
  s.conv.beginRequest('r1')
  s.chat.add({ id: 'r1:me', who: 'me', text: `Make me a weekly plan   for the clinic,\nwith ${'theatre lists '.repeat(8)}`, device: 'pc' })
  const plan = s.arts.create('markdown', 'Weekly plan', '# v1')
  running = 'r2'
  s.conv.beginRequest('r2')
  s.chat.add({ id: 'r2:me', who: 'me', text: 'add Friday', device: 'phone' })
  s.arts.update(plan.artifactId, '# v2')
  s.arts.update(plan.artifactId, '# v3') // the same request twice: noted once
  // A builder helper started by r1 finishes while r2 runs: its artefact names r1, not r2.
  const helper = s.arts.create('svg', 'Helper figure', '<svg/>', undefined, undefined, undefined, s.conv.currentId, 'r1')
  s.arts.update(helper.artifactId, '<svg>2</svg>', undefined, undefined, null) // a helper's own revision names no other request
  const loose = s.arts.create('svg', 'Old helper figure', '<svg/>', undefined, undefined, undefined, s.conv.currentId)
  // Alfred's plan lands while r2 runs but names the request that started the job; his board names none.
  const plan2 = s.arts.create('markdown', 'Alfred plan a1 v1', '# plan', undefined, undefined, undefined, undefined, 'r1')
  const board = s.arts.create('html', "Alfred's jobs", '<p/>', undefined, undefined, undefined, undefined, '')
  running = undefined
  const [p, h, old, ap, ab] = s.tray().artifacts
  assert.equal(ap.artifactId, plan2.artifactId)
  assert.equal(ap.requestId, 'r1', "Alfred's plan names the request that started his job")
  assert.equal(ab.artifactId, board.artifactId)
  assert.equal(ab.requestId, undefined, "Alfred's board names no request")
  assert.equal(p.requestId, 'r1')
  assert.ok(p.request.startsWith('Make me a weekly plan for the clinic, with theatre'))
  assert.ok(p.request.length <= 80 && p.request.endsWith('…'))
  assert.deepEqual(p.updatedBy, ['r2'])
  assert.equal(h.artifactId, helper.artifactId)
  assert.equal(h.requestId, 'r1', "a helper's artefact names the request that started the helper")
  assert.equal(h.updatedBy, undefined, "a helper's revision is not put on the request running then")
  assert.equal(old.artifactId, loose.artifactId)
  assert.equal(old.requestId, undefined, 'a helper with no request behind it names none')
  for (let i = 3; i < 12; i++) s.conv.updatedBy(plan.artifactId, `r${i}`)
  assert.deepEqual(s.tray().artifacts[0].updatedBy, ['r7', 'r8', 'r9', 'r10', 'r11'], 'the last five')
  // Kept across a restart.
  const again = new ConversationStore(join(s.dir, 'conv'), () => ({ lines: [], artifacts: [] }))
  assert.equal(again.link(plan.artifactId).r, 'r1')
})
