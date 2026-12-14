// Unit tests for the error book: redaction, grouping, retention, forgetting, the activity log cursor.
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ERROR_RULES, ErrorBook, cleanText, fingerprint, findText, summaryText, takeReport } from '../src/errors.ts'

const DAY = 86_400_000
const T0 = Date.parse('2026-12-08T12:00:00Z')
const fresh = (opts = {}) => {
  let now = T0
  const book = new ErrorBook(mkdtempSync(join(tmpdir(), 'errs-')), { now: () => now, ...opts })
  return { book, at: t => { now = t } }
}

test('every severity from pc, phone and server is kept and found at once', () => {
  const { book } = fresh()
  const sev = ['debug', 'info', 'warn', 'error', 'fatal']
  const ids = book.add(sev.flatMap((s, i) => ['pc', 'phone', 'server'].map(src => ({ id: `${src}-${s}`, at: T0 - i * 1000, source: src, severity: s, kind: 'test', message: `synthetic ${s}` }))))
  assert.equal(ids.length, 15)
  assert.equal(book.find({ hours: 1, limit: 100 }).length, 15)
  assert.equal(book.find({ hours: 1, severity: 'error' }).length, 6)
  assert.equal(book.find({ source: 'phone', limit: 100 }).length, 5)
  assert.equal(book.find({ text: 'fatal' }).length, 3)
})

test('secrets, emails and phone numbers never reach a row', () => {
  const { book } = fresh()
  book.add([{ id: 'r1', source: 'pc', severity: 'error', kind: 'x', message: 'mail manj@example.com key sk-ABCdefGHIjklMNOpqr0123xyz call +91 98765 43210', detail: 'Bearer abcdefghijklmnopqrstuv' }])
  const [row] = book.find()
  for (const bad of ['manj@example.com', 'sk-ABC', '98765', 'abcdefghijklmnopqrstuv']) assert.ok(!JSON.stringify(row).includes(bad), `${bad} leaked: ${JSON.stringify(row)}`)
  assert.match(row.message, /\[email\].*\[key\].*\[number\]/)
  assert.equal(cleanText('word '.repeat(100), 400).length, 400)
})

test('1,000 identical errors are one class with a count; ids and numbers do not split it', () => {
  const { book } = fresh()
  book.add(Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}`, at: T0 - i, source: 'pc', severity: 'error', kind: 'tool.move_window', message: `Could not move w-${i}--t-world: the PC did not answer after ${i} ms` })))
  const s = book.summary(1)
  assert.equal(s.classes.length, 1)
  assert.equal(s.classes[0].inPeriod, 1000)
  assert.equal(s.classes[0].count, 1000)
  assert.equal(fingerprint('x', "unknown room field 'quota'"), fingerprint('x', "unknown room field 'tiles'"))
  assert.notEqual(fingerprint('x', 'yt-dlp not found'), fingerprint('y', 'yt-dlp not found'))
})

test('the same id sent twice is kept once and acknowledged both times', () => {
  const { book } = fresh()
  assert.deepEqual(book.add([{ id: 'a', source: 'phone', severity: 'warn', kind: 'link.offline', message: 'offline 4 min' }]), ['a'])
  assert.deepEqual(book.add([{ id: 'a', source: 'phone', severity: 'warn', kind: 'link.offline', message: 'offline 4 min' }]), ['a'])
  assert.equal(book.summary(1).total, 1)
  assert.deepEqual(book.add([{ id: 'bad id!', source: 'pc', severity: 'error', kind: 'x', message: 'm' }, { id: 'b', source: 'pc', severity: 'error', kind: 'x', message: '   ' }]), [])
})

test('an error that happened offline keeps its own time', () => {
  const { book } = fresh()
  book.add([{ id: 'off', at: T0 - 3 * 3_600_000, source: 'phone', severity: 'error', kind: 'page.error', message: 'boom' }])
  assert.equal(book.find({ hours: 1 }).length, 0)
  assert.equal(book.find({ hours: 4 })[0].at, T0 - 3 * 3_600_000)
})

test('the summary names the busiest classes and flags new ones', () => {
  const { book, at } = fresh()
  at(T0 - 5 * DAY)
  book.add([{ id: 'old', at: T0 - 5 * DAY, source: 'relay', severity: 'error', kind: 'tool.video_probe', message: 'yt-dlp not found' }])
  at(T0)
  book.add([
    { id: 'n1', source: 'relay', severity: 'error', kind: 'tool.video_probe', message: 'yt-dlp not found' },
    { id: 'n2', source: 'pc', severity: 'fatal', kind: 'panic', message: 'index out of bounds' },
    { id: 'n3', source: 'pc', severity: 'fatal', kind: 'panic', message: 'index out of bounds' },
  ])
  const s = book.summary(1)
  assert.equal(s.total, 3)
  assert.equal(s.classes[0].kind, 'panic')
  assert.equal(s.classes[0].isNew, true)
  assert.equal(s.classes[1].isNew, false)
  const text = summaryText(s, T0)
  assert.match(text, /3 errors in 2 classes/)
  assert.match(text, /2× \[fatal\] panic \(pc\) index out of bounds — new/)
  assert.equal(book.summary(7).total, 4)
})

test('retention: old entries go after 14 days, counts after 90; caps trim oldest first', () => {
  const { book, at } = fresh({ maxEntries: 5, maxClasses: 3 })
  book.add([{ id: 'month', at: T0 - 30 * DAY, source: 'pc', severity: 'error', kind: 'a', message: 'thirty days old' }])
  assert.equal(book.find().length, 0)
  assert.equal(book.summary(90).total, 1) // the day count stays
  at(T0 + 61 * DAY)
  book.add([{ id: 'x', source: 'pc', severity: 'error', kind: 'b', message: 'later' }])
  assert.equal(book.summary(90).classes.some(c => c.kind === 'a'), false)
  book.add(Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, at: T0 + 61 * DAY - (8 - i) * 1000, source: 'pc', severity: 'error', kind: `k${i}`, message: 'm' })))
  const rows = book.find({ limit: 100 })
  assert.equal(rows.length, 5)
  assert.ok(!rows.some(r => r.id === 'c0'))
  assert.ok(book.summary(1).classes.length <= 3)
})

test('forget yesterday removes its entries and corrects the classes', () => {
  const { book } = fresh()
  book.add([
    { id: 'y1', at: T0 - DAY, source: 'pc', severity: 'error', kind: 'a', message: 'same' },
    { id: 'y2', at: T0 - DAY, source: 'pc', severity: 'error', kind: 'b', message: 'only yesterday' },
    { id: 't1', at: T0, source: 'pc', severity: 'error', kind: 'a', message: 'same' },
  ])
  assert.equal(book.forget({ day: '2026-12-07' }), 2)
  const s = book.summary(7)
  assert.equal(s.total, 1)
  assert.equal(s.classes.length, 1)
  assert.equal(s.classes[0].count, 1)
  assert.throws(() => book.forget({}))
  const key = s.classes[0].key
  assert.equal(book.forget({ key }), 1)
  assert.equal(book.summary(7).total, 0)
})

test('the activity log is read once, with a cursor, and a torn last line waits', () => {
  const { book } = fresh()
  const dir = mkdtempSync(join(tmpdir(), 'act-'))
  const f = join(dir, '2026-12-08.jsonl')
  writeFileSync(f, [
    JSON.stringify({ t: T0 - 1000, kind: 'tool', name: 'morning_open', ok: false, ms: 20, error: 'unknown room field quota' }),
    JSON.stringify({ t: T0 - 900, kind: 'tool', name: 'morning_open', ok: true, ms: 20 }),
    JSON.stringify({ t: T0 - 800, kind: 'turn', device: 'phone', via: 'voice', firstTextMs: null, totalMs: 5, status: 'failed' }),
  ].join('\n') + '\n' + '{"t":' + T0 + ',"kind":"tool","name":"x","ok":fa')
  assert.equal(book.ingestActivity(dir), 2)
  assert.equal(book.ingestActivity(dir), 0)
  appendFileSync(f, 'lse,"ms":1,"error":"torn then whole"}\n')
  assert.equal(book.ingestActivity(dir), 1)
  const rows = book.find({ limit: 10 })
  assert.deepEqual(rows.map(r => r.kind).sort(), ['tool.morning_open', 'tool.x', 'turn.failed'])
  assert.match(findText(rows, T0), /a reply failed on the phone/)
})

test('every reported entry is acknowledged: kept, dropped as empty, or with the book off', () => {
  const { book } = fresh()
  const entries = [
    { id: 'e-1', at: T0, severity: 'error', kind: 'page.error', message: 'boom' },
    { id: 'e-2', at: T0, severity: 'error', kind: 'page.error', message: '\u0007\u0008' }, // empty once cleaned
  ]
  assert.deepEqual(takeReport(book, { device: 'mypc', phone: false }, entries).ids, ['e-1', 'e-2'])
  assert.equal(book.find().length, 1)
  const off = takeReport(undefined, { device: 'mypc', phone: false }, entries)
  assert.deepEqual(off.ids, ['e-1', 'e-2'])
  assert.equal(off.bookOff, true)
})

test('two devices sending the same id keep both entries', () => {
  const { book } = fresh()
  const e = [{ id: 'a', at: T0, severity: 'error', kind: 'x', message: 'same id' }]
  takeReport(book, { device: 'mypc', phone: false }, e)
  takeReport(book, { device: 'phone', phone: true }, e)
  assert.deepEqual(book.find().map(r => r.source).sort(), ['pc', 'phone'])
})

test('after forget, a class keeps the first and last time and sample of what is left', () => {
  const { book } = fresh()
  book.add([
    { id: 'old', at: T0 - 2 * DAY, source: 'pc', severity: 'error', kind: 'a', message: 'Could not move w-1' },
    { id: 'mid', at: T0 - DAY, source: 'pc', severity: 'error', kind: 'a', message: 'Could not move w-2' },
    { id: 'new', at: T0 - 1000, source: 'pc', severity: 'error', kind: 'a', message: 'Could not move w-3' },
  ])
  book.forget({ day: '2026-12-06' })
  let c = book.summary(7).classes[0]
  assert.equal(c.firstAt, T0 - DAY)
  assert.equal(c.count, 2)
  book.forget({ day: '2026-12-08' })
  c = book.summary(7).classes[0]
  assert.equal(c.lastAt, T0 - DAY)
  assert.equal(c.sample, 'Could not move w-2')
  // The forgotten day no longer counts: the class is now first seen on the 7th, so it is new in a 2-day summary.
  book.add([{ id: 'again', at: T0, source: 'pc', severity: 'error', kind: 'a', message: 'Could not move w-4' }])
  assert.equal(book.summary(2).classes[0].isNew, true)
  assert.equal(book.summary(2).classes[0].firstAt, T0 - DAY)
})

test('health counts a new class only once it repeats or is fatal', () => {
  const { book } = fresh()
  book.add([{ id: 'one', at: T0, source: 'pc', severity: 'error', kind: 'a', message: 'once' }])
  assert.equal(book.recent(24).newClasses, 0)
  book.add([1, 2].map(i => ({ id: `r${i}`, at: T0, source: 'pc', severity: 'error', kind: 'a', message: 'once' })))
  assert.equal(book.recent(24).newClasses, 1)
  book.add([{ id: 'f', at: T0, source: 'pc', severity: 'fatal', kind: 'panic', message: 'boom' }])
  assert.equal(book.recent(24).newClasses, 2)
})

test("Dan's hand-built tables in the same file are imported once, with his activity-log cursors", async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'legacy-'))
  const old = new DatabaseSync(join(dir, 'errors.db'))
  old.exec(`CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, received INTEGER NOT NULL, device TEXT, service TEXT, version TEXT,
      severity TEXT NOT NULL, component TEXT, class TEXT NOT NULL, message TEXT NOT NULL, context TEXT, stack TEXT, correlation TEXT, action TEXT, outcome TEXT, local TEXT, fingerprint TEXT NOT NULL);
    CREATE TABLE cursor (file TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
    INSERT INTO cursor VALUES ('2026-12-08.jsonl', 1234);`)
  const ins = old.prepare('INSERT INTO entries (at, received, device, service, severity, component, class, message, action, outcome, local, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  ins.run(T0 - 3_600_000, T0, 'pc', 'app', 'error', 'room', 'room.render.blank', 'The Morning Room went blank after tiles came back', null, 'gave up', 'seeded from what the user reported', 'f1')
  ins.run(T0 - 1_800_000, T0, null, 'relay', 'error', 'tool', 'tool.video_probe.failed', 'yt-dlp not found', 'calling video_probe', 'gave up', null, 'f2')
  old.close()
  const book = new ErrorBook(dir, { now: () => T0 })
  const rows = book.find({ limit: 10 })
  assert.equal(rows.length, 2)
  const blank = rows.find(r => r.kind === 'room.render.blank')
  assert.equal(blank.source, 'pc')
  assert.match(blank.detail, /gave up/)
  assert.equal(rows.find(r => r.kind === 'tool.video_probe.failed').source, 'relay')
  assert.equal(book.importLegacy(), 0, 'only once')
  book.close()
  assert.equal(new ErrorBook(dir, { now: () => T0 }).find({ limit: 10 }).length, 2, 'not again after a restart')
})

test('a new class is announced once, after the entries are kept', () => {
  const seen = []
  let book
  book = new ErrorBook(mkdtempSync(join(tmpdir(), 'errs-')), {
    now: () => Date.parse('2026-12-09T06:00:00Z'),
    // The entry is already readable when the listener runs: the write was committed first.
    onNewClass: (cls) => { seen.push({ ...cls, kept: book.find({ limit: 10 }).length }) },
  })
  book.add([{ source: 'relay', severity: 'fatal', kind: 'relay.crash', message: 'boom' }])
  book.add([{ source: 'relay', severity: 'fatal', kind: 'relay.crash', message: 'boom' }])
  assert.equal(seen.length, 1, 'only the first of a class')
  assert.equal(seen[0].severity, 'fatal')
  assert.equal(seen[0].kept, 1)
  // A listener that throws does not lose the entry.
  const bad = new ErrorBook(mkdtempSync(join(tmpdir(), 'errs-')), { onNewClass: () => { throw new Error('x') } })
  bad.add([{ source: 'relay', severity: 'error', kind: 'a.b', message: 'kept anyway' }])
  assert.equal(bad.find({ limit: 10 }).length, 1)
})

test('Dan may read the book on his own when something looks wrong, but not every turn', () => {
  assert.match(ERROR_RULES, /on your own, without being asked/)
  assert.match(ERROR_RULES, /one errors_find call \(hours 1\) before you answer/)
  assert.match(ERROR_RULES, /Do not read it every turn/)
  // Deleting still needs the user.
  assert.match(ERROR_RULES, /errors_forget deletes entries: only when the user asks, with confirm true/)
})
