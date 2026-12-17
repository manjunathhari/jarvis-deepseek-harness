// Unit tests for files from the message box (docs/uploads.md): frames, checks, the library, what Dan gets.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { test } from 'node:test'
import { Library } from '../src/documents.ts'
import { Uploads, kindFor, safeName, seesImages, sniff, uploadsDir } from '../src/uploads.ts'
import { parseClientFrame } from '../src/protocol.ts'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5f8b7e40000000049454e44ae426082', 'hex')
const pdf = (content) => Buffer.concat([
  Buffer.from('%PDF-1.4\n1 0 obj << /Length 99 /Filter /FlateDecode >>\nstream\n', 'latin1'),
  deflateSync(Buffer.from(content, 'latin1')),
  Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
])
const id = (n) => `up-${String(n).padStart(32, '0')}`

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'uploads-'))
  const library = new Library(join(dir, 'library'))
  let t = Date.parse('2026-12-16T17:40:00Z')
  const uploads = new Uploads(uploadsDir(library, join(dir, 'fallback')), library, () => t)
  return { dir, library, uploads, tick: (ms) => { t += ms } }
}

/** Send a whole file the way the app does: start, then chunks of `size` bytes, the last one marked. */
async function send(uploads, device, uploadId, name, buf, size = 45_000) {
  assert.equal(await uploads.start(device, { uploadId, name, size: buf.length }), undefined)
  let done
  for (let seq = 0, at = 0; at < buf.length; seq += 1, at += size) {
    const last = at + size >= buf.length
    done = await uploads.chunk(device, { uploadId, seq, data: buf.subarray(at, at + size).toString('base64'), last })
    if (!last) assert.equal(done, undefined)
  }
  return done
}

test('names are made safe and types come from the bytes', () => {
  assert.equal(safeName('../../etc/passwd'), 'etc_passwd')
  assert.equal(safeName('Bill — March 2026.PDF'), 'Bill _ March 2026.pdf')
  assert.equal(safeName('a/b\\c\u0000.txt'), 'a_b_c_.txt')
  assert.equal(safeName('.hidden'), 'hidden')
  assert.equal(safeName('फोटो.jpg'), 'फोटो.jpg')
  assert.equal(safeName('...'), 'file')
  assert.equal(sniff(PNG), 'png')
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'jpeg')
  assert.equal(sniff(pdf('x')), 'pdf')
  assert.equal(sniff(Buffer.from('PK\x03\x04rest', 'latin1')), 'zip')
  assert.equal(sniff(Buffer.from('hello, world\n')), 'text')
  assert.equal(sniff(Buffer.from([0, 1, 2, 3])), 'binary')
  // The name says one thing, the bytes another: not trusted.
  assert.equal(kindFor('photo.png', 'png'), 'image')
  assert.equal(kindFor('photo.png', 'pdf'), 'other')
  assert.equal(kindFor('invoice.pdf', 'text'), 'other')
  assert.equal(kindFor('notes.md', 'text'), 'text')
  assert.equal(kindFor('report.docx', 'zip'), 'office')
  assert.equal(kindFor('tool.exe', 'binary'), 'other')
})

test('which brains are sent pictures', () => {
  assert.equal(seesImages('deepseek-official/deepseek-flash'), true)
  assert.equal(seesImages('anthropic/claude-sonnet-5-5'), true)
  assert.equal(seesImages('google/gemini-3.8-flash'), true)
  assert.equal(seesImages('deepseek-official/deepseek-v4-pro'), false)
  assert.equal(seesImages('ollama/qwen3.5:4b'), false)
})

test('a picture arrives in chunks, lands in the library and goes to Dan as a picture', async () => {
  const { uploads, library } = setup()
  const done = await send(uploads, 'phone', id(1), 'receipt.png', PNG, 20)
  assert.equal(done.ok, true)
  assert.equal(done.kept.kind, 'image')
  assert.match(done.kept.docId, /^[0-9a-f]{16}$/)
  assert.ok(done.kept.path.startsWith(join(library.dir, 'Uploads', '2026-12-16')))
  assert.deepEqual(readFileSync(done.kept.path), PNG)
  assert.ok(!existsSync(join(uploads.dir, '.partial', id(1))))
  // documents_find reaches it later.
  assert.equal(library.find('receipt')[0].id, done.kept.docId)
  const seen = []
  const out = await uploads.attach([id(1)], 'deepseek-official/deepseek-flash', async (images) => { seen.push(...images); return ['att-1'] })
  assert.deepEqual(out.images, ['att-1'])
  assert.equal(seen[0].mediaType, 'image/png')
  assert.deepEqual(out.chips, [{ id: id(1), name: 'receipt.png', kind: 'image' }])
  assert.match(out.note, /attached a file/)
  assert.match(out.note, /picture is attached/)
})

test('a brain that cannot see pictures is told so, and nothing is attached', async () => {
  const { uploads } = setup()
  await send(uploads, 'pc', id(2), 'shot.png', PNG)
  let called = false
  const out = await uploads.attach([id(2)], 'deepseek-official/deepseek-v4-pro', async () => { called = true; return ['x'] })
  assert.equal(called, false)
  assert.deepEqual(out.images, [])
  assert.match(out.note, /cannot see pictures/)
  assert.match(out.note, /DeepSeek Flash/)
})

test('a document goes to Dan as the start of its text, marked as the file\'s content', async () => {
  const { uploads } = setup()
  const long = 'Notice period is ninety days. '.repeat(600)
  const done = await send(uploads, 'pc', id(3), 'offer letter.pdf', pdf(`BT (${long}) Tj ET`))
  assert.equal(done.ok, true)
  assert.equal(done.kept.kind, 'pdf')
  const out = await uploads.attach([id(3)], 'deepseek-official/deepseek-flash', async () => [])
  assert.match(out.note, /Notice period is ninety days/)
  assert.match(out.note, /<<<file 1/)
  assert.match(out.note, /not the user's words/)
  assert.match(out.note, /documents_open with the library id/)
  assert.ok(out.note.length < 10_000)
})

test('a scan with no text, and a file that did not arrive, are both said plainly', async () => {
  const { uploads } = setup()
  await send(uploads, 'pc', id(4), 'scan.pdf', pdf('q 1 0 0 1 0 0 cm Q'))
  const out = await uploads.attach([id(4), id(99)], 'deepseek-official/deepseek-flash', async () => [])
  assert.match(out.note, /no text could be read/)
  assert.match(out.note, /File 2 did not arrive/)
  assert.equal(out.chips.length, 1)
})

test('chunks out of order, too many bytes, a short file, another device and a cancel are refused', async () => {
  const { uploads } = setup()
  assert.equal(await uploads.start('pc', { uploadId: id(5), name: 'a.txt', size: 10 }), undefined)
  const skip = await uploads.chunk('pc', { uploadId: id(5), seq: 1, data: Buffer.from('hello').toString('base64') })
  assert.equal(skip.ok, false)
  assert.match(skip.error, /went missing/)

  assert.equal(await uploads.start('pc', { uploadId: id(6), name: 'a.txt', size: 3 }), undefined)
  const big = await uploads.chunk('pc', { uploadId: id(6), seq: 0, data: Buffer.from('hello').toString('base64') })
  assert.match(big.error, /bigger/)

  assert.equal(await uploads.start('pc', { uploadId: id(7), name: 'a.txt', size: 10 }), undefined)
  const short = await uploads.chunk('pc', { uploadId: id(7), seq: 0, data: Buffer.from('hello').toString('base64'), last: true })
  assert.match(short.error, /short/)

  assert.equal(await uploads.start('pc', { uploadId: id(8), name: 'a.txt', size: 5 }), undefined)
  const other = await uploads.chunk('phone', { uploadId: id(8), seq: 0, data: Buffer.from('hello').toString('base64'), last: true })
  assert.equal(other.ok, false)
  uploads.cancel('pc', id(8))
  const gone = await uploads.chunk('pc', { uploadId: id(8), seq: 0, data: Buffer.from('hello').toString('base64'), last: true })
  assert.equal(gone.ok, false)

  assert.match(await uploads.start('pc', { uploadId: id(9), name: 'a.txt', size: 26 * 1024 * 1024 }), /at most/)
  // An id is used once.
  await send(uploads, 'pc', id(10), 'b.txt', Buffer.from('hi there'))
  assert.match(await uploads.start('pc', { uploadId: id(10), name: 'b.txt', size: 3 }), /already/)
})

test('a picture named wrongly is stored as what it is; a fake PDF is "other"', async () => {
  const { uploads } = setup()
  const a = await send(uploads, 'pc', id(11), 'photo.dat', PNG)
  assert.equal(a.kept.kind, 'image')
  assert.match(a.kept.path, /photo\.dat\.png$/)
  const b = await send(uploads, 'pc', id(12), 'invoice.pdf', Buffer.from('not a pdf at all'))
  assert.equal(b.kept.kind, 'other')
  const out = await uploads.attach([id(12)], 'deepseek-official/deepseek-flash', async () => [])
  assert.match(out.note, /cannot read this kind of file/)
})

test('the uploads index survives a restart', async () => {
  const { uploads, library, dir } = setup()
  await send(uploads, 'pc', id(13), 'kept.txt', Buffer.from('remember me'))
  const again = new Uploads(uploads.dir, library)
  const k = await again.get(id(13))
  assert.equal(k.name, 'kept.txt')
  assert.ok(readdirSync(join(library.dir, 'Uploads')).includes('.uploads.json'))
  assert.ok(dir)
})

test('say frames carry upload ids and may have no words; upload frames are checked', () => {
  const ok = parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r1', text: '', files: [id(1)] }))
  assert.deepEqual(ok.files, [id(1)])
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r1', text: '' })))
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r1', text: 'x', files: ['../x'] })))
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r1', text: 'x', files: [id(1), id(1)] })))
  const start = parseClientFrame(JSON.stringify({ v: 1, type: 'upload.start', uploadId: id(1), name: 'a.pdf', mime: 'application/pdf', size: 9 }))
  assert.equal(start.size, 9)
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'upload.chunk', uploadId: id(1), seq: 0, data: '<b>' })))
  const chunk = parseClientFrame(JSON.stringify({ v: 1, type: 'upload.chunk', uploadId: id(1), seq: 0, data: 'aGk=', last: true }))
  assert.equal(chunk.last, true)
})

test('chunks sent right behind the start (before it settles) wait for it', async () => {
  const { uploads } = setup()
  const buf = Buffer.from('hello there, a file in two parts')
  const started = uploads.start('pc', { uploadId: id(20), name: 'quick.txt', size: buf.length })
  const first = uploads.chunk('pc', { uploadId: id(20), seq: 0, data: buf.subarray(0, 12).toString('base64') })
  const last = uploads.chunk('pc', { uploadId: id(20), seq: 1, data: buf.subarray(12).toString('base64'), last: true })
  assert.equal(await started, undefined)
  assert.equal(await first, undefined)
  const done = await last
  assert.equal(done.ok, true, done.error)
  assert.deepEqual(readFileSync(done.kept.path), buf)
})
