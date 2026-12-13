// Unit tests for Dan's desktop rules (pc-policy.ts, docs/pc-control.md).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as p from '../src/pc-policy.ts'
import { snapshotText } from './pc-fixture.mjs'

const apps = [...p.DEFAULT_PC_APPS]

test('a Snapshot is read: focused window, windows, elements with their window', () => {
  const snap = p.parseSnapshot(snapshotText())
  assert.equal(snap.focused, 'Untitled - Notepad')
  assert.deepEqual(snap.windows, ['Untitled - Notepad', 'Inbox - Outlook'])
  assert.equal(snap.elements.length, 7)
  const doc = snap.elements.find(e => e.name === 'Text editor')
  assert.deepEqual({ label: doc.label, ctrl: doc.ctrl, focused: doc.focused, value: doc.value, window: doc.window, top: doc.top },
    { label: 3, ctrl: 'document', focused: true, value: 'Hello', window: 'Untitled - Notepad', top: 'Untitled - Notepad' })
  const save = snap.elements.find(e => e.name === 'Save')
  assert.equal(save.window, 'Save as')
  assert.equal(save.top, 'Untitled - Notepad')
})

test('no focused window, and an empty tree, read as nothing', () => {
  const snap = p.parseSnapshot(snapshotText({ focused: null, tree: 'No elements' }))
  assert.equal(snap.focused, undefined)
  assert.equal(snap.elements.length, 0)
})

test('apps are matched by their window title', () => {
  assert.equal(p.appOf('Untitled - Notepad', apps), 'Notepad')
  assert.equal(p.appOf('*shopping.txt - Notepad', apps), 'Notepad')
  assert.equal(p.appOf('Calculator', apps), 'Calculator')
  assert.equal(p.appOf('Notepad++', apps), undefined)
  assert.equal(p.appOf('Inbox - Outlook', apps), undefined)
  assert.deepEqual(p.pcApps(' Notepad , Paint '), ['Notepad', 'Paint'])
  assert.deepEqual(p.pcApps(''), apps)
})

test('elements are found by name in allowed windows only, never guessed', () => {
  const snap = p.parseSnapshot(snapshotText())
  const edit = p.findElement(snap, 'edit', apps)
  assert.equal(edit.ok && edit.element.label, 1)
  assert.equal(p.findElement(snap, 'time/date', apps).ok, true)
  assert.match(p.findElement(snap, 'Reply', apps).reason, /no element called/)
  const outlook = p.parseSnapshot(snapshotText({ tree: `desktop
└── window "Inbox - Outlook"
    └── [#0] (10,10) button "Reply"  [action: click]` }))
  assert.match(p.findElement(outlook, 'Reply', apps).reason, /window Dan may not use/)
  const twice = p.parseSnapshot(snapshotText({ tree: `desktop
└── window "Untitled - Notepad"
    ├── [#0] (10,10) button "Bold"  [action: click]
    └── [#1] (20,10) menuitem "Bold"  [action: click]` }))
  assert.match(p.findElement(twice, 'Bold', apps).reason, /more than one/)
  assert.equal(p.findElement(twice, 'Bold', apps, 'menuitem').ok, true)
})

test('risky names, dialogs and password fields ask again', () => {
  const snap = p.parseSnapshot(snapshotText())
  const by = n => snap.elements.find(e => e.name === n)
  assert.equal(p.actionCardReason('click', by('Edit')), undefined)
  assert.equal(p.actionCardReason('click', by('Time/Date')), undefined)
  assert.match(p.actionCardReason('click', by('Close')), /can save/)
  assert.match(p.actionCardReason('click', by('Save')), /dialog/)
  assert.match(p.actionCardReason('type', by('File name:')), /dialog/)
  assert.equal(p.actionCardReason('type', by('Text editor')), undefined)
  assert.match(p.actionCardReason('type', { ...by('Text editor'), password: true }), /password/)
  for (const n of ['Send', 'Buy now', 'Delete', 'Sign in', 'OK', "Don't Save", 'Install']) assert.equal(p.isRiskyName(n), true, n)
  for (const n of ['File', 'Edit', 'Format', 'Bold', 'Word wrap']) assert.equal(p.isRiskyName(n), false, n)
})

test('keys: safe ones pass, saving ones ask, system ones never', () => {
  assert.deepEqual(p.checkKey('Enter'), { ok: true, card: false, key: 'enter' })
  assert.deepEqual(p.checkKey('Ctrl + Z'), { ok: true, card: false, key: 'ctrl+z' })
  assert.deepEqual(p.checkKey('ctrl+s'), { ok: true, card: true, key: 'ctrl+s' })
  assert.equal(p.checkKey('alt+f4').ok && p.checkKey('alt+f4').card, true)
  for (const k of ['win+r', 'Win', 'alt+tab', 'ctrl+alt+delete', 'ctrl+shift+esc', 'ctrl+esc']) assert.equal(p.checkKey(k).ok, false, k)
  assert.equal(p.checkKey('ctrl+shift+p').ok, false)
})

test('the screen view names only allowed apps and counts the rest', () => {
  const text = p.describeScreen(p.parseSnapshot(snapshotText()), apps)
  assert.match(text, /Focused window: Untitled - Notepad \(Notepad\)/)
  assert.match(text, /document "Text editor" \[focused\] value: "Hello"/)
  assert.match(text, /1 other window Dan may not use/)
  assert.doesNotMatch(text, /Outlook/)
  const hidden = p.describeScreen(p.parseSnapshot(snapshotText({ focused: 'Inbox - Outlook' })), apps)
  assert.match(hidden, /an app Dan may not use/)
  assert.doesNotMatch(hidden, /Outlook|Text editor/)
})

test('takeover answers and the PC address check', () => {
  assert.equal(p.userTookOver('USER_CONTROL: the user is using the computer'), true)
  assert.equal(p.userTookOver('Single left clicked at (1,2).'), false)
  assert.equal(p.checkPcUrl('http://100.101.102.103:47391/mcp'), true)
  for (const u of ['http://192.168.1.5:47391/mcp', 'https://100.101.1.1:47391/mcp', 'http://100.200.1.1:47391/mcp', 'http://100.101.1.1:80/mcp', 'http://100.101.1.1:47391/']) {
    assert.equal(p.checkPcUrl(u), false, u)
  }
})

test('pc.control frames: on needs a tailnet address, a 64-hex key and a version; off may say why', async () => {
  const { parseClientFrame } = await import('../src/protocol.ts')
  const on = { v: 1, type: 'pc.control', on: true, url: 'http://100.101.102.103:47391/mcp', key: 'a'.repeat(64), version: '0.9.1' }
  assert.deepEqual(parseClientFrame(JSON.stringify(on)), on)
  for (const bad of [{ url: 'http://10.0.0.5:47391/mcp' }, { key: 'short' }, { version: '<x>' }]) {
    assert.throws(() => parseClientFrame(JSON.stringify({ ...on, ...bad })))
  }
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'pc.control', on: false, reason: 'switched off' })), { v: 1, type: 'pc.control', on: false, reason: 'switched off' })
})
