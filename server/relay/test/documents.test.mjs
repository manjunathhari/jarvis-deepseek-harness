// Unit tests for Dan's document library (docs/documents.md): readers, where it may look, scan, save, find, open.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, deflateSync } from 'node:zlib'
import { test } from 'node:test'
import { Library, libraryRoots, officeText, pdfText, registerDocumentTools, safeFolder, unzip, within, xmlText } from '../src/documents.ts'

/** A minimal ZIP with deflated members, as Office writes them. */
function zip(files) {
  const locals = []; const centrals = []; let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name); const data = deflateRawSync(Buffer.from(text))
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(data.length, 18); local.writeUInt16LE(nameBuf.length, 26)
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10)
    central.writeUInt32LE(data.length, 20); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

const pdf = (content) => Buffer.concat([
  Buffer.from('%PDF-1.4\n1 0 obj << /Length 99 /Filter /FlateDecode >>\nstream\n', 'latin1'),
  deflateSync(Buffer.from(content, 'latin1')),
  Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
])

test('reads PDF text from Tj and TJ, plain and hex', () => {
  const text = pdfText(pdf('BT (Electricity bill) Tj [(March ) (2026)] TJ <546f74616c> Tj (\\(paid\\)) Tj ET'))
  assert.match(text, /Electricity bill/)
  assert.match(text, /March/)
  assert.match(text, /Total/)
  assert.match(text, /\(paid\)/)
})

test('reads Word, PowerPoint and Excel text; slides in number order', () => {
  const docx = zip({ 'word/document.xml': '<w:document><w:p><w:r><w:t>Offer letter</w:t></w:r></w:p><w:p><w:t>Notice: 90 days &amp; more</w:t></w:p></w:document>' })
  assert.equal(officeText(docx, '.docx'), 'Offer letter\nNotice: 90 days & more')
  const pptx = zip({ 'ppt/slides/slide10.xml': '<a:p>ten</a:p>', 'ppt/slides/slide2.xml': '<a:p>two</a:p>' })
  assert.equal(officeText(pptx, '.pptx'), 'two\nten')
  const xlsx = zip({ 'xl/sharedStrings.xml': '<si><t>Amount</t></si>', 'xl/worksheets/sheet1.xml': '<c><v>42</v></c>' })
  assert.match(officeText(xlsx, '.xlsx'), /Amount[\s\S]*42/)
  assert.equal(xmlText('&#x41;&#66;&bogus;&#99999999;'), 'AB')
})

test('damaged archives give nothing instead of throwing', () => {
  assert.equal(unzip(Buffer.from('not a zip')).size, 0)
  const bad = zip({ 'word/document.xml': '<w:p>x</w:p>' })
  bad.writeUInt32LE(0xffffff00, bad.length - 22 + 16) // central directory points past the end
  assert.equal(unzip(bad).size, 0)
  assert.equal(officeText(Buffer.alloc(10), '.docx'), '')
})

test('a zip bomb member is skipped, not inflated', () => {
  const huge = deflateRawSync(Buffer.alloc(40_000_000))
  const z = zip({ 'word/document.xml': '<w:p>ok</w:p>' })
  // Replace the member with the bomb: rebuild by hand.
  const nameBuf = Buffer.from('word/document.xml')
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(huge.length, 18); local.writeUInt16LE(nameBuf.length, 26)
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(huge.length, 20); central.writeUInt16LE(nameBuf.length, 28)
  const cd = Buffer.concat([central, nameBuf])
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(30 + nameBuf.length + huge.length, 16)
  assert.equal(unzip(Buffer.concat([local, nameBuf, huge, cd, end])).size, 0)
  assert.equal(unzip(z).size, 1)
})

test('folder names for saving never leave the library', () => {
  assert.equal(safeFolder('Research'), 'Research')
  assert.equal(safeFolder('..'), 'Research')
  assert.equal(safeFolder('../../etc'), 'etc')
  assert.equal(safeFolder('.hidden'), 'hidden')
  assert.equal(safeFolder('text'), 'Research')
  assert.equal(safeFolder(undefined), 'Research')
  assert.equal(within('/a/b/c', ['/a/b']), true)
  assert.equal(within('/a/bc', ['/a/b']), false)
})

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'docs-'))
  const lib = join(base, 'library'); const work = join(base, 'workspace'); const secret = join(base, 'dsh')
  for (const d of [lib, work, secret]) mkdirSync(d, { recursive: true })
  writeFileSync(join(secret, 'credentials.json'), '{"key":"sk-secret"}')
  mkdirSync(join(lib, 'Bills'))
  writeFileSync(join(lib, 'Bills', 'electricity-march.pdf'), pdf('BT (BESCOM electricity bill March 2026) Tj ET'))
  writeFileSync(join(lib, 'Bills', 'notes.txt'), 'water bill paid')
  writeFileSync(join(lib, 'Bills', 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(work, 'plan.md'), '# Plan\nholiday in Goa')
  return { base, lib, work, secret, library: new Library(lib, [work]) }
}

test('scans the library and the workspace, never anywhere else', async () => {
  const { library, work, secret, base } = setup()
  const r = await library.scan(library.dir)
  assert.equal(r.added, 3)
  assert.equal((await library.scan(work)).added, 1)
  await assert.rejects(library.scan(secret), /outside the folders/)
  await assert.rejects(library.scan('/'), /outside the folders/)
  await assert.rejects(library.scan('../dsh'), /outside the folders/)
  // A link inside the library that points out of it is not followed, and cannot be scanned as a root.
  symlinkSync(secret, join(library.dir, 'escape'))
  await assert.rejects(library.scan(join(library.dir, 'escape')), /outside the folders/)
  const again = await library.scan(library.dir)
  assert.equal(again.added, 0)
  assert.equal(again.changed, 0)
  assert.ok(!JSON.stringify(library.data).includes('credentials'))
  void base
})

test('finds by words, kind and date; empty lists newest', async () => {
  const { library, work } = setup()
  await library.scan(library.dir); await library.scan(work)
  assert.deepEqual(library.find('electricity march').map(d => d.name), ['electricity-march.pdf'])
  assert.deepEqual(library.find('bill', { kind: 'text' }).map(d => d.name), ['notes.txt'])
  assert.equal(library.find('bill', { since: '2999-01-01' }).length, 0)
  assert.equal(library.find('').length, 4)
  assert.equal(library.find('goa')[0].name, 'plan.md')
})

test('keeps the index Dan built before (same file, same format)', async () => {
  const { library, lib } = setup()
  await library.scan(lib)
  const fresh = new Library(lib)
  await fresh.load()
  assert.equal(Object.keys(fresh.data.docs).length, 3)
  assert.ok(existsSync(join(lib, 'index.json')))
})

async function tools(library) {
  const map = new Map()
  const ctx = { tools: { register: t => map.set(t.name, t) }, logger: { info() {}, warn() {} } }
  const admitted = []
  registerDocumentTools(ctx, { library, admit: async imgs => { admitted.push(...imgs); return imgs.map((_, i) => ({ ref: i })) } })
  return { map, admitted, run: (name, args) => map.get(name).execute(args, { signal: undefined }) }
}

test('the tools: scan, find, open text and pictures, save notes into Research', async () => {
  const { library, lib } = setup()
  const { run, admitted } = await tools(library)
  assert.match((await run('documents_scan', {})).message, /3 new/)
  const found = await run('documents_find', { query: 'electricity' })
  const id = /id ([0-9a-f]{16})/.exec(found.message)[1]
  assert.match((await run('documents_open', { id })).message, /BESCOM/)
  const pic = /id ([0-9a-f]{16})/.exec((await run('documents_find', { query: 'photo' })).message)[1]
  const opened = await run('documents_open', { id: pic })
  assert.equal(opened.ok, true); assert.equal(admitted.length, 1); assert.equal(admitted[0].mediaType, 'image/png')
  const saved = await run('documents_save', { title: 'Hernia mesh notes', text: 'Lightweight mesh.', folder: '../../outside' })
  assert.equal(saved.ok, true)
  assert.match(saved.message, new RegExp(`${lib.replace(/[/\\]/g, '.')}.outside.hernia-mesh-notes-`))
  assert.match((await run('documents_find', { query: 'mesh' })).message, /hernia-mesh-notes/)
  assert.equal((await run('documents_open', { id: 'nope' })).ok, false)
  assert.equal((await run('documents_scan', { folder: '/etc' })).ok, false)
})

test('an entry indexed before the limit, outside the allowed folders, stays closed', async () => {
  const { library, lib, secret } = setup()
  writeFileSync(join(lib, 'index.json'), JSON.stringify({ version: 1, docs: { aaaaaaaaaaaaaaaa: {
    id: 'aaaaaaaaaaaaaaaa', root: secret, path: join(secret, 'credentials.json'), name: 'credentials.json', ext: '.json', kind: 'image',
    size: 10, mtime: 0, date: '2026-12-08', chars: 0, excerpt: '',
  } } }))
  const { run, admitted } = await tools(library)
  const r = await run('documents_open', { id: 'aaaaaaaaaaaaaaaa' })
  assert.equal(r.ok, false)
  assert.match(r.message, /outside/)
  assert.equal(admitted.length, 0)
  void readFileSync
})

test('an old entry from outside the allowed folders never shows in a search, not even its excerpt, and a scan drops it', async () => {
  const { library, lib, secret } = setup()
  writeFileSync(join(lib, 'index.json'), JSON.stringify({ version: 1, docs: { bbbbbbbbbbbbbbbb: {
    id: 'bbbbbbbbbbbbbbbb', root: secret, path: join(secret, 'bill.pdf'), name: 'bill.pdf', ext: '.pdf', kind: 'pdf',
    size: 10, mtime: 0, date: '2026-12-08', chars: 40, excerpt: 'electricity bill SECRET-EXCERPT',
  } } }))
  mkdirSync(join(lib, 'text'), { recursive: true })
  writeFileSync(join(lib, 'text', 'bbbbbbbbbbbbbbbb.txt'), 'electricity bill SECRET-EXCERPT')
  const { run } = await tools(library)
  const found = await run('documents_find', { query: 'electricity' })
  assert.doesNotMatch(found.message, /SECRET-EXCERPT|bill\.pdf/)
  assert.doesNotMatch((await run('documents_find', {})).message, /bill\.pdf/)
  await run('documents_scan', {})
  assert.equal(library.data.docs.bbbbbbbbbbbbbbbb, undefined)
  assert.equal(existsSync(join(lib, 'text', 'bbbbbbbbbbbbbbbb.txt')), false)
  assert.ok(!readFileSync(join(lib, 'index.json'), 'utf8').includes('SECRET'))
})

test('saving the same title twice in one second keeps both', async () => {
  const fixed = Date.UTC(2026, 11, 9, 1, 0, 0)
  const { lib } = setup()
  const library = new Library(lib, [], () => fixed)
  const a = await library.saveDocument('Same title', 'one', 'Research')
  const b = await library.saveDocument('Same title', 'two', 'Research')
  assert.notEqual(a.path, b.path)
  assert.match(b.path, /-2\.md$/)
  assert.match(readFileSync(a.path, 'utf8'), /one/)
  assert.match(readFileSync(b.path, 'utf8'), /two/)
})

test('the dream reports can be read, but not the rest of the dream folder', async () => {
  const base = mkdtempSync(join(tmpdir(), 'docs-dream-'))
  const workspace = join(base, 'workspace'); mkdirSync(workspace)
  const dream = join(base, 'dream')
  mkdirSync(join(dream, 'reports'), { recursive: true })
  mkdirSync(join(dream, 'emptied'))
  writeFileSync(join(dream, 'reports', '2026-12-15-0300.md'), '# Dream report\n\nRead 126 of 1791 memories.\n')
  writeFileSync(join(dream, 'state.json'), '{}')
  writeFileSync(join(dream, 'emptied', 'x.jsonl'), '{"content":"an emptied memory"}\n')
  const roots = libraryRoots(workspace, dream, {})
  assert.deepEqual(roots.filter(Boolean), [workspace, join(dream, 'reports')])
  const library = new Library(join(base, 'library'), roots)

  assert.equal((await library.allowed(join(dream, 'reports'))).ok, true)
  assert.equal((await library.allowed(dream)).ok, false)
  assert.equal((await library.allowed(join(dream, 'emptied'))).ok, false)
  const r = await library.scan(join(dream, 'reports'))
  assert.equal(r.added, 1)
  assert.equal(library.find('dream report')[0]?.name, '2026-12-15-0300.md')
  // Read-only: nothing new appears in the reports folder.
  assert.deepEqual(readdirSync(join(dream, 'reports')), ['2026-12-15-0300.md'])
})
