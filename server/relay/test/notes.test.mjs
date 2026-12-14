import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NoteStore, isNoteId } from '../src/notes.ts'
import { ConversationStore, kindOf } from '../src/conversations.ts'

const dir = () => mkdtempSync(join(tmpdir(), 'notes-'))

test('a note is kept, follows update_window, and survives a restart', () => {
  const d = dir()
  const made = []
  const s = new NoteStore(d)
  s.onCreate = n => made.push(n.noteId)
  const n = s.create('w-aaaa1111', '  Shopping list ', 'eggs\nmilk', { monospace: true })
  assert.ok(isNoteId(n.noteId))
  assert.deepEqual(made, [n.noteId])
  assert.equal(n.title, 'Shopping list')
  assert.equal(s.update('w-unknown', { content: 'x' }), undefined)
  s.update('w-aaaa1111', { content: 'eggs\nmilk\nbread', title: 'Shop' })
  s.addWindow(n.noteId, 'w-bbbb2222')
  s.update('w-bbbb2222', { style: { fontSize: 18 } })
  const again = new NoteStore(d)
  const r = again.get(n.noteId)
  assert.equal(r.content, 'eggs\nmilk\nbread')
  assert.equal(r.title, 'Shop')
  assert.deepEqual(r.style, { monospace: true, fontSize: 18 })
  assert.equal(r.version, 3)
  assert.equal(again.ofWindow('w-bbbb2222').noteId, n.noteId)
  assert.deepEqual(again.summary(n.noteId), { artifactId: n.noteId, title: 'Shop', type: 'note', created: r.created, updated: r.updated, versions: [1] })
  assert.equal(again.get('../etc/passwd'), undefined)
  assert.equal(kindOf('note'), 'note')
})

test('only the newest notes are kept', () => {
  const s = new NoteStore(dir(), () => {}, 3)
  const ids = ['a', 'b', 'c', 'd'].map((t, i) => s.create(`w-${i}`, t, t).noteId)
  assert.equal(s.get(ids[0]), undefined)
  assert.equal(s.ofWindow('w-0'), undefined)
  assert.ok(s.get(ids[3]))
})

test('a note is listed in the tray of the conversation that made it', () => {
  const notes = new NoteStore(dir())
  const conv = new ConversationStore(dir(), () => ({ lines: [], artifacts: [] }))
  notes.onCreate = n => conv.addArtifact(n.noteId, undefined, 'r-1')
  const n = notes.create('w-1', 'Prompt', 'copy me')
  const tray = conv.tray(id => notes.summary(id))
  assert.equal(tray.artifacts.length, 1)
  assert.equal(tray.artifacts[0].artifactId, n.noteId)
  assert.equal(tray.artifacts[0].kind, 'note')
  assert.equal(tray.artifacts[0].requestId, 'r-1')
})
