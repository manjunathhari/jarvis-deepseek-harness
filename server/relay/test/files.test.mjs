// Unit tests for Dan's folder tools: what the model reads back, and what the orb card says.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FileApprovals, describe, reasonFor, unreachable } from '../src/files.ts'

test('a listing shows folders, sizes and dates', () => {
  const text = describe('list', {
    path: '.', truncated: false,
    entries: [
      { path: 'notes', kind: 'folder', size: null, modified: 1796499499 },
      { path: 'notes/todo.md', kind: 'file', size: 2048, modified: 1796499499 },
      { path: 'escape', kind: 'link', size: null, modified: null },
    ],
  })
  assert.match(text, /^Contents of \. \(3\):/)
  assert.match(text, /notes\/ {2}2026-12-05 19:38/)
  assert.match(text, /notes\/todo\.md {2}2\.0 KB/)
  assert.match(text, /escape {2}\(link, not followed\)/)
  assert.equal(describe('list', { path: 'empty', entries: [] }), 'empty is empty.')
})

test('reads, searches and changes read back plainly', () => {
  assert.equal(describe('read', { path: 'a.txt', text: 'hi', chars: 2, truncated: false }), 'a.txt:\nhi')
  assert.match(describe('read', { path: 'p.pdf', text: 'ab', chars: 9, truncated: true, extractedFrom: 'PDF' }), /extracted from a PDF[\s\S]*cut at 2 of 9/)
  assert.equal(describe('search', { query: 'bank', scanned: 3, results: [] }), 'No matches for "bank" (3 files searched).')
  assert.match(describe('search', { query: 'bank', results: [{ path: 'notes/todo.md', line: 2, excerpt: 'Call the bank' }] }), /notes\/todo\.md:2: Call the bank/)
  assert.equal(describe('write', { summary: 'created notes/new.md' }), 'Created notes/new.md.')
  assert.equal(describe('delete', { summary: 'sent a.txt to the Recycle Bin' }), 'Sent a.txt to the Recycle Bin.')
})

test('the card reason names the path and the first lines', () => {
  assert.equal(reasonFor({ op: 'write', path: 'notes/todo.md', content: 'Buy milk\nCall the bank' }),
    'Dan wants to save notes/todo.md in your Dan folder (22 B): "Buy milk / Call the bank"')
  assert.match(reasonFor({ op: 'write', path: 'x.md', content: 'a\nb\nc\nd' }), /"a \/ b \/ c…"/)
  assert.equal(reasonFor({ op: 'delete', path: 'old.txt' }), 'Dan wants to send old.txt to the Recycle Bin.')
  assert.equal(reasonFor({ op: 'move', path: 'a', dst: 'b' }), 'Dan wants to move a to b in your Dan folder.')
})

test('the approval id reaches the tool only for its own call', () => {
  const a = new FileApprovals()
  a.open('call-1', { op: 'delete', path: 'x' })
  assert.deepEqual(a.actionFor('call-1'), { op: 'delete', path: 'x' })
  assert.equal(a.actionFor('call-2'), undefined)
  a.shown('call-2', 'nope')
  a.shown('call-1', 'appr-1')
  assert.equal(a.close('call-1'), 'appr-1')
  assert.equal(a.actionFor('call-1'), undefined)
  assert.equal(a.close('call-1'), undefined)
})

test('the phone folder: its own wording on the card, and the way out when the PC is offline', () => {
  assert.equal(reasonFor({ op: 'mkdir', path: 'Manjunath' }, 'phone'), 'Dan wants to make the folder Manjunath in the Dan folder on this phone.')
  assert.equal(reasonFor({ op: 'delete', path: 'a.txt' }, 'phone'), 'Dan wants to move a.txt to Dan\'s bin on this phone.')
  assert.match(unreachable('pc', true), /PC is offline[\s\S]*target "phone"[\s\S]*only if the user agrees/)
  assert.equal(unreachable('pc', false), 'The PC is offline, so I cannot reach the Dan folder.')
  assert.match(unreachable('phone', true), /phone app is not connected/)
  const a = new FileApprovals()
  a.open('c', { op: 'mkdir', path: 'x' }, 'phone')
  assert.equal(a.targetFor('c'), 'phone')
  assert.equal(a.targetFor('other'), undefined)
})
