// Unit tests for Dan's desktop rules (pc-policy.ts, docs/pc-control.md).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as p from '../src/pc-policy.ts'
import { notepadElements } from './pc-fixture.mjs'

const apps = p.pcApps('')
const win = (id, process, title, area = 100) => ({ id, process, title, focused: false, minimized: false, area })

test('the app list: known names only, never a custom entry', () => {
  assert.deepEqual(apps.map(a => a.name), ['Notepad', 'Calculator', 'Paint'])
  assert.deepEqual(p.pcApps(' notepad , Outlook, Notepad ').map(a => a.name), ['Notepad'], 'unknown names and repeats are dropped')
  assert.deepEqual(p.pcApps('WordPad').map(a => a.name), apps.map(a => a.name), 'WordPad is not on the PC\'s list (it lives outside Windows\' trusted folders)')
  assert.deepEqual(p.pcApps('paint').map(a => a.name), ['Paint'])
  assert.deepEqual(p.pcApps('Sumatra=SumatraPDF:sumatrapdf.exe').map(a => a.name), apps.map(a => a.name), 'the PC only knows its own table')
  assert.deepEqual(p.pcApps('Shell=cmd:cmd.exe').map(a => a.name), apps.map(a => a.name), 'a shell never gets on the list')
  assert.equal(p.appOfProcess('NOTEPAD.EXE', apps)?.name, 'Notepad')
  assert.equal(p.appOfProcess('CalculatorApp.exe', apps)?.name, 'Calculator')
  assert.equal(p.appOfProcess('outlook.exe', apps), undefined)
})

test('the PC\'s answers are read: windows, snapshots, errors', () => {
  const ws = p.parseWindows({ windows: [{ id: 'w-1', app: 'notepad.exe', title: 'Untitled - Notepad', focused: true, minimized: false, width: 10, height: 20 }, { id: 'w-2', app: 'cmd.exe', title: 'x' }, { app: 'no id' }], other: 4 })
  assert.deepEqual(ws, [{ id: 'w-1', process: 'notepad.exe', title: 'Untitled - Notepad', focused: true, minimized: false, area: 200 }], 'a hidden app slipping through is dropped here too')
  const snap = p.parseSnapshot({ snapshot: 's1', window: 'w-1', app: 'notepad.exe', complete: true, elements: notepadElements('s1', 'Hello') })
  assert.equal(snap.elements.length, 5)
  assert.deepEqual(snap.elements[0], { ref: '@s1:e1', role: 'textfield', name: 'Text Editor', value: 'Hello', actions: ['SetValue', 'TypeText', 'Scroll', 'SetFocus'], states: [], depth: 0 })
  assert.equal(snap.elements[4].ref, undefined)
  assert.equal(p.parseSnapshot({ elements: [{ ref: 'not a ref', name: 'x' }] }).elements[0].ref, undefined)
  assert.deepEqual(p.readReply('{"ok":false,"error":{"code":"STALE_REF","message":"use --headed","retry":"safe"}}'), { ok: false, code: 'STALE_REF', message: 'the window changed before the step ran', retry: 'safe' }, 'plain words, never the PC\'s prose')
  assert.deepEqual(p.readReply('Unknown argument'), { ok: false, code: 'REFUSED', message: 'the PC refused that step' })
  assert.equal(p.readReply('{"ok":false,"error":{"code":"<b>x</b>"}}').code, 'FAILED')
  assert.equal(p.readReply(undefined).ok, false)
  assert.equal(p.readReply('{"ok":true,"windows":[]}').ok, true)
})

test('dialogs: a titled picker, or any window of an app that is not its largest', () => {
  const d = p.dialogIds([win('w-1', 'notepad.exe', '*Untitled - Notepad', 400_000), win('w-3', 'notepad.exe', 'Notepad', 50_000), win('w-4', 'mspaint.exe', 'Save As', 9e9), win('w-5', 'calc.exe', 'Calculator', 1)])
  assert.deepEqual([...d].sort(), ['w-3', 'w-4'])
  // Other languages' pickers and prompts.
  for (const t of ['Speichern unter', 'Öffnen', 'Enregistrer sous', 'Ouvrir', 'Guardar como', 'Salva con nome', 'Opslaan als', 'Drucken', 'Сохранить как', 'Zapisz jako', 'Farklı Kaydet', '另存为', '名前を付けて保存', '다른 이름으로 저장']) {
    assert.ok(p.dialogIds([win('w-9', 'notepad.exe', t, 9e9)]).has('w-9'), t)
  }
  assert.ok(!p.dialogIds([win('w-9', 'notepad.exe', 'Openings.txt - Notepad', 9e9)]).has('w-9'), 'a word boundary, not a prefix')
  // A document named like a picker is still a main window.
  for (const t of ['Open.txt - Notepad', 'Save - Notepad', '*Find - Notepad', 'Font.txt', 'Open.png – Paint']) {
    assert.equal(p.isDialogTitle(t), false, t)
    assert.ok(!p.dialogIds([win('w-9', 'notepad.exe', t, 9e9)]).has('w-9'), t)
  }
  for (const t of ['Open', 'Save As', 'Find', 'Font', 'Suchen', 'Rechercher', 'Buscar', 'Fonte', '查找', '検索', '찾기']) assert.ok(p.isDialogTitle(t), t)
  // A picker drawn inside the main window: the snapshot's top element is a dialog.
  assert.equal(p.isDialogSnapshot(p.parseSnapshot({ elements: [{ d: 0, role: 'dialog', name: 'Ouvrir' }] })), true)
  assert.equal(p.isDialogSnapshot(p.parseSnapshot({ elements: [...notepadElements('s1'), { d: 2, role: 'dialog', name: 'x' }] })), true, 'behind wrapper elements too')
  assert.equal(p.isDialogSnapshot(p.parseSnapshot({ elements: notepadElements('s1') })), false)
})

test('elements are found by name with a ref, enabled first, never guessed', () => {
  const s1 = p.parseSnapshot({ snapshot: 's1', elements: [...notepadElements('s1'), { d: 1, role: 'button', name: 'Edit', ref: '@s1:e9', actions: ['Click'], states: ['disabled'] }] })
  const views = [{ window: win('w-1', 'notepad.exe', 'Untitled - Notepad'), snap: s1 }]
  const edit = p.findElement(views, 'edit')
  assert.equal(edit.ok, true, 'the disabled button gives way to the enabled menu')
  assert.equal(edit.found.el.ref, '@s1:e14')
  assert.equal(p.findElement(views, 'text').found.el.name, 'Text Editor')
  assert.match(p.findElement(views, 'Ln 1').reason, /no element called/, 'plain text has no ref')
  const two = [...views, { window: win('w-3', 'notepad.exe', 'Notepad'), snap: p.parseSnapshot({ snapshot: 's2', elements: notepadElements('s2') }) }]
  assert.match(p.findElement(two, 'File').reason, /more than one element matches "File"/)
  assert.equal(p.findElement(views, 'File', 'menuitem').ok, true)
  // The same menu item in an open menu (a smaller window of the same program) and in the main
  // window's tree: the open menu's copy is the one on screen.
  const item = (snap, e) => ({ d: 1, role: 'menuitem', name: 'Save as', ref: `@${snap}:${e}`, actions: ['Click'] })
  const menu = [
    { window: win('w-1', 'notepad.exe', 'Untitled - Notepad', 400_000), snap: p.parseSnapshot({ snapshot: 's5', elements: [...notepadElements('s5'), item('s5', 'e40')] }) },
    { window: win('w-7', 'notepad.exe', '', 60_000), snap: p.parseSnapshot({ snapshot: 's6', elements: [{ d: 0, role: 'menu', name: 'File', ref: '@s6:e1' }, item('s6', 'e4')] }) },
  ]
  assert.equal(p.findElement(menu, 'Save as').found.el.ref, '@s6:e4')
  assert.equal(p.isMenuSnapshot(menu[1].snap), true)
  assert.equal(p.isMenuSnapshot(menu[0].snap), false, 'a window with a text field is not a menu')
  // Two windows the same size: still ambiguous.
  const even = [menu[0], { ...menu[1], window: win('w-7', 'notepad.exe', '', 400_000) }]
  assert.match(p.findElement(even, 'Save as').reason, /more than one/)
  // Menu items that only open a dialog; never Save itself, and never a button.
  const mi = (name, role = 'menuitem') => ({ role, name, actions: [], states: [], depth: 0 })
  for (const n of ['Save as', 'Save As...', 'Open…', '&Print...', 'Speichern unter', 'Enregistrer sous…', '另存为(A)...', 'Find']) assert.ok(p.opensADialog(mi(n)), n)
  for (const n of ['Save', 'Speichern', 'Exit', 'Delete']) assert.equal(p.opensADialog(mi(n)), false, n)
  assert.equal(p.opensADialog(mi('Save as', 'button')), false)
})

test('a click becomes the element\'s own headless action', () => {
  const el = (actions, states = []) => ({ role: 'x', name: 'n', actions, states, depth: 0 })
  assert.equal(p.clickTool(el(['Click'])), 'desktop_click')
  assert.equal(p.clickTool(el(['Expand', 'Collapse'], ['collapsed'])), 'desktop_expand')
  assert.equal(p.clickTool(el(['Expand', 'Collapse'], ['expanded'])), 'desktop_collapse')
  assert.equal(p.clickTool(el(['Toggle'])), 'desktop_toggle')
})

test('cards inside a session: dialogs, password fields, risky names', () => {
  const f = (name, role = 'button', states = [], id = 'w-1') => ({ el: { role, name, actions: [], states, depth: 0 }, window: win(id, 'notepad.exe', 'T'), snap: { elements: [] } })
  const none = new Set()
  assert.equal(p.actionCardReason('click', f('Edit', 'menuitem'), none), undefined)
  assert.match(p.actionCardReason('click', f('Save'), none), /can save/)
  assert.match(p.actionCardReason('click', f('Don\'t Save'), none), /can save/)
  assert.match(p.actionCardReason('click', f('Delete'), none), /delete/)
  assert.match(p.actionCardReason('click', f('Close'), none), /can save/)
  assert.equal(p.actionCardReason('click', f('Format', 'menuitem'), none), undefined)
  for (const n of ['Paste', 'Paste Special', 'Clear', 'Select Folder']) assert.ok(p.actionCardReason('click', f(n, 'menuitem'), none), n)
  // The same words on a German, French, Spanish, Russian, Chinese or Japanese Windows, with access-key marks.
  for (const n of ['Einfügen', '&Speichern', 'Öffnen', 'Schließen', 'Nicht speichern', 'Coller', 'Enregistrer sous…', 'Fermer', 'Pegar', 'Guardar', 'Вставить', 'Сохранить', '粘贴(&P)', '保存(S)', '貼り付け', '是', '是(Y)', '예(Y)', '예(&Y)', '确定（O）']) {
    assert.ok(p.actionCardReason('click', f(n, 'menuitem'), none), n)
  }
  for (const n of ['Format', 'Bearbeiten', 'Ansicht', 'Édition', 'Zoom', 'Ln 1, Col 1', '是否']) assert.equal(p.actionCardReason('click', f(n, 'menuitem'), none), undefined, n)
  assert.match(p.actionCardReason('type', f('PIN', 'textfield', ['protected']), none), /password/)
  assert.match(p.actionCardReason('click', f('Cancel', 'button', [], 'w-3'), new Set(['w-3'])), /dialog/)

  // In an open menu popup, items that only open a dialog go without a card (the dialog cards); Save still cards.
  const menu = { elements: [{ role: 'menuitem', name: 'Save', ref: '@s1:e1', actions: [], states: [], depth: 0 }, { role: 'menuitem', name: 'Save as', ref: '@s1:e2', actions: [], states: [], depth: 0 }] }
  const inMenu = n => ({ ...f(n, 'menuitem'), snap: menu })
  for (const n of ['Save as', 'Öffnen', 'Enregistrer sous…']) assert.equal(p.actionCardReason('click', inMenu(n), none), undefined, n)
  assert.match(p.actionCardReason('click', inMenu('Save'), none), /can save/)
})

test('the view names elements, hides password values, and counts other windows', () => {
  const snap = p.parseSnapshot({ snapshot: 's1', complete: false, elements: [...notepadElements('s1', 'Hello'), { d: 0, role: 'textfield', name: 'Pass', ref: '@s1:e30', value: 'hunter2', states: ['protected'] }] })
  const text = p.describeWindow(win('w-1', 'notepad.exe', 'Untitled - Notepad'), snap, 'Notepad', false, true)
  assert.doesNotMatch(p.describeWindow(win('w-1', 'notepad.exe', 'U'), snap, 'Notepad', false, false), /Hello/, 'no values without a session')
  assert.match(text, /^Window: Untitled - Notepad \(Notepad\)/)
  assert.match(text, /textfield "Text Editor" value: "Hello"/)
  assert.match(text, /statictext "Ln 1, Col 1" \(text\)/)
  assert.doesNotMatch(text, /hunter2/)
  assert.match(text, /\[password\]/)
  assert.match(text, /more elements than were read/)
  const others = p.describeOthers([win('w-1', 'notepad.exe', 'list.txt - Notepad'), win('w-2', 'outlook.exe', 'Inbox - secret')], apps, 3)
  assert.match(others, /list\.txt - Notepad \(Notepad\)/)
  assert.match(others, /4 other windows Dan may not use/)
  assert.doesNotMatch(others, /secret/)
})

test('the hidden list matches the PC\'s (app/dan-desk)', async () => {
  const { readFile } = await import('node:fs/promises')
  const rust = await readFile(new URL('../../../app/dan-desk/src/lib.rs', import.meta.url), 'utf8')
  const block = /pub const HIDDEN_PROCESSES: &\[&str\] = &\[([\s\S]*?)\];/.exec(rust)[1]
  const names = [...block.matchAll(/"([^"]+)"/g)].map(m => m[1])
  assert.deepEqual(names, [...p.PC_HIDDEN_PROCESSES])
  const tools = /pub const TOOLS: &\[\(&str, &\[&str\]\)\] = &\[([\s\S]*?)\n\];/.exec(rust)[1]
  const gate = await readFile(new URL('../../gate/src/frames.rs', import.meta.url), 'utf8')
  const gateTools = [.../pub const PC_TOOLS: &\[&str\] = &\[([\s\S]*?)\];/.exec(gate)[1].matchAll(/"([^"]+)"/g)].map(m => m[1])
  assert.deepEqual([...tools.matchAll(/\("([a-z_]+)"/g)].map(m => m[1]), gateTools, 'the gate and the PC allow the same tools')
  assert.ok(!gateTools.includes('desktop_close_app') && !gateTools.includes('desktop_double_click'))
  // The PC's app table is this file's KNOWN_PC_APPS: same launch names, same processes.
  const table = /pub const APPS: &\[\(&str, &\[&str\]\)\] = &\[([\s\S]*?)\n\];/.exec(rust)[1]
  const pcTable = [...table.matchAll(/\("([a-z]+)", &\[([^\]]*)\]\)/g)].map(m => [m[1], [...m[2].matchAll(/"([^"]+)"/g)].map(x => x[1])])
  assert.deepEqual(pcTable, p.KNOWN_PC_APPS.map(a => [a.launch, a.processes]))
  // Both walls read dialog titles from the same list.
  const titles = /const DIALOG_TITLES: &\[&str\] = &\[([\s\S]*?)\n\];/.exec(rust)[1]
  assert.deepEqual([...titles.matchAll(/"([^"]+)"/g)].map(m => m[1]), [...p.DIALOG_TITLE_TERMS])
  const labels = /const FILE_NAME_LABELS: &\[&str\] = &\[([\s\S]*?)\n\];/.exec(rust)[1]
  assert.deepEqual([...labels.matchAll(/"([^"]+)"/g)].map(m => m[1]), [...p.FILE_NAME_LABELS])
})

test('file name boxes and bare file names (the PC checks the same)', () => {
  const el = (role, name) => ({ role, name, actions: [], states: [], depth: 0 })
  for (const [role, name] of [['combobox', 'File name:'], ['edit', 'File &name:'], ['Edit', 'Dateiname:'], ['combo box', 'Nom du fichier :'], ['textfield', '文件名(&N):'], ['edit', 'ファイル名(N):'], ['combobox', '파일 이름(N):'], ['edit', 'Имя файла:']]) {
    assert.ok(p.isFileNameBox(el(role, name)), `${role} ${name}`)
  }
  for (const [role, name] of [['text', 'File name:'], ['button', 'File name'], ['edit', 'Find what:'], ['edit', 'File names list'], ['edit', 'Text Editor']]) {
    assert.equal(p.isFileNameBox(el(role, name)), false, `${role} ${name}`)
  }
  for (const ok of ['note.txt', 'Notepad save test, 15 December 2026.txt', 'a..b.txt', 'résumé.txt']) assert.equal(p.fileNameProblem(ok), undefined, ok)
  for (const bad of ['', ' x.txt', 'x.txt ', 'x.', '.hidden', 'C:\\x.txt', '..\\x', 'a/b', 'd:x', '*.txt', 'a?.txt', 'con.txt', 'LPT1', 'x'.repeat(201)]) assert.ok(p.fileNameProblem(bad), bad)
})

test('pc.control and pc.result frames', async () => {
  const { parseClientFrame } = await import('../src/protocol.ts')
  const on = { v: 1, type: 'pc.control', on: true, version: '1.4.1' }
  assert.deepEqual(parseClientFrame(JSON.stringify(on)), on)
  assert.throws(() => parseClientFrame(JSON.stringify({ ...on, version: '<x>' })))
  assert.deepEqual(parseClientFrame(JSON.stringify({ ...on, url: 'http://x' })), on, 'old fields are dropped')
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'pc.control', on: false, reason: 'switched off' })), { v: 1, type: 'pc.control', on: false, reason: 'switched off' })
  const res = { v: 1, type: 'pc.result', requestId: 'r1', ok: true, text: '{"ok":true}' }
  assert.deepEqual(parseClientFrame(JSON.stringify(res)), res)
  assert.throws(() => parseClientFrame(JSON.stringify({ ...res, text: 5 })))
  assert.throws(() => parseClientFrame(JSON.stringify({ ...res, ok: 'yes' })))
})

test('typing: fields only, the dialog in front, the innermost of nested boxes; side-by-side stays a tie', () => {
  const el = (role, name, depth, ref, actions = []) => ({ role, name, depth, ref, actions, states: [] })
  const w = (id, title, area = 100) => ({ id, process: 'notepad.exe', title, area })
  const dlg = { elements: [el('text', 'File name:', 0, '@s:e1'), el('combobox', 'File name:', 0, '@s:e2', ['SetValue']), el('edit', 'File name:', 1, '@s:e3', ['SetValue']), el('button', 'Save', 0, '@s:e4', ['Click'])] }
  const main = { elements: [el('edit', 'File name:', 0, '@m:e1', ['SetValue'])] }
  const views = [{ window: w('w-1', 'Untitled - Notepad', 400), snap: main }, { window: w('w-3', 'Save as'), snap: dlg }]
  const r = p.findElement(views, 'File name:', undefined, 'type', new Set(['w-3']))
  assert.equal(r.ok, true, r.reason)
  assert.equal(r.found.el.ref, '@s:e3')
  // Without the dialog set, the main window's copy keeps it a tie.
  assert.equal(p.findElement(views, 'File name:', undefined, 'type', new Set()).ok, false)
  // A click is not narrowed this way.
  assert.equal(p.findElement([views[1]], 'File name:', undefined, 'click', new Set(['w-3'])).ok, false)
  // A sibling after the combo box at the same depth breaks the nesting: a tie.
  const flat = { elements: [el('combobox', 'File name:', 0, '@f:e1', ['SetValue']), el('edit', 'Other', 1, '@f:e2'), el('edit', 'File name:', 0, '@f:e3', ['SetValue'])] }
  assert.equal(p.findElement([{ window: w('w-3', 'Save as'), snap: flat }], 'File name:', undefined, 'type', new Set(['w-3'])).ok, false)
  assert.ok(p.isEditable(el('combobox', 'x', 0)) && p.isEditable(el('pane', 'x', 0, undefined, ['TypeText'])) && !p.isEditable(el('text', 'x', 0)))
})
