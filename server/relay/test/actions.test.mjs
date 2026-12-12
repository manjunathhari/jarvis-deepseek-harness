// Unit tests for action chips (src/actions.ts, docs/conversations.md "Action chips").
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MAX_ACTIONS, MAX_ACTION_LABEL, actionOf, addAction, baseName, hostOf } from '../src/actions.ts'
import { ChatLog } from '../src/chat-log.ts'

test('web, file, note and room calls become chips', () => {
  assert.deepEqual(actionOf('lookout_read', { url: 'https://www.bbc.co.uk/news/world' }), { kind: 'web', label: 'read bbc.co.uk' })
  assert.deepEqual(actionOf('browse_open', { url: 'bbc.com' }), { kind: 'web', label: 'opened bbc.com' })
  assert.deepEqual(actionOf('fs_write', { path: 'notes/report.pdf', content: 'x' }), { kind: 'file', label: 'saved report.pdf' })
  assert.deepEqual(actionOf('fs_move', { src: 'a.txt', dst: 'old\\b.txt' }), { kind: 'file', label: 'moved to b.txt' })
  assert.deepEqual(actionOf('open_window', { kind: 'note', title: 'Shopping list', content: 'eggs' }), { kind: 'note', label: 'note: Shopping list' })
  assert.deepEqual(actionOf('morning_open', {}), { kind: 'room', label: 'opened Morning Room' })
  assert.deepEqual(actionOf('lookout_search', { query: 'hernia mesh trials' }), { kind: 'search', label: 'searched “hernia mesh trials”' })
  assert.deepEqual(actionOf('reminder', { action: 'add', text: 'call the clinic', when: '+1h' }), { kind: 'reminder', label: 'reminder: call the clinic' })
  assert.deepEqual(actionOf('todo', { action: 'done', id: 3 }), { kind: 'todo', label: 'ticked off' })
  assert.deepEqual(actionOf('yt_play', { channel: 'DW' }), { kind: 'video', label: 'playing DW' })
})

test('reads and lists are not chips; bad addresses are left out', () => {
  for (const name of ['fs_read', 'fs_list', 'list_windows', 'open_artifact', 'update_artifact', 'spawn_helper', 'health_check']) {
    assert.equal(actionOf(name, { path: 'a.txt' }), undefined, name)
  }
  assert.equal(actionOf('reminder', { action: 'list' }), undefined)
  assert.equal(actionOf('todo', { action: 'list' }), undefined)
  assert.equal(actionOf('lookout_read', { url: 'javascript:alert(1)' }), undefined)
  assert.equal(actionOf('lookout_read', {}), undefined)
  assert.equal(actionOf('fs_write', null), undefined)
  assert.equal(hostOf('file:///etc/passwd'), undefined)
  assert.equal(baseName('a/b/'), 'b')
})

test('labels are one short plain line', () => {
  const c = actionOf('open_window', { title: `Line one\nline two ${'x'.repeat(200)}` })
  assert.ok(c.label.length <= MAX_ACTION_LABEL)
  assert.ok(!/[\u0000-\u001f]/.test(c.label))
  assert.ok(c.label.endsWith('…'))
})

test('a reply keeps each chip once, at most eight', () => {
  const list = []
  assert.equal(addAction(list, { kind: 'web', label: 'read bbc.co.uk' }), true)
  assert.equal(addAction(list, { kind: 'web', label: 'read bbc.co.uk' }), false)
  for (let i = 0; i < 20; i++) addAction(list, { kind: 'file', label: `saved f${i}.txt` })
  assert.equal(list.length, MAX_ACTIONS)
})

test('the chat log keeps a reply\'s chips, and only when there are some', () => {
  const dir = mkdtempSync(join(tmpdir(), 'actions-'))
  try {
    const file = join(dir, 'chat.jsonl')
    const log = new ChatLog(file)
    log.add({ id: 'r1:dan', who: 'dan', text: 'Done.', device: 'pc', actions: [{ kind: 'file', label: 'saved report.pdf' }] })
    log.add({ id: 'r2:dan', who: 'dan', text: 'Hi.', device: 'pc', actions: [] })
    const [a, b] = log.since('pc', undefined).lines
    assert.deepEqual(a.actions, [{ kind: 'file', label: 'saved report.pdf' }])
    assert.equal('actions' in b, false)
    const again = new ChatLog(file)
    assert.deepEqual(again.all()[0].actions, [{ kind: 'file', label: 'saved report.pdf' }])
    assert.match(readFileSync(file, 'utf8'), /saved report\.pdf/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
