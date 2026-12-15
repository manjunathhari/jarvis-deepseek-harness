// Dan's hands on the PC (pc-control.ts) against a fake PC: sessions, cards, refs, audit.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PcHands } from '../src/pc-control.ts'
import { pcApps } from '../src/pc-policy.ts'
import { fakePc, notepadElements } from './pc-fixture.mjs'

function rig(opts = {}) {
  const pc = fakePc(opts)
  const audit = []
  const reports = []
  const asked = []
  const clock = { t: 1_000_000 }
  let answer = 'allowed-once'
  const hands = new PcHands({ apps: pcApps('Notepad,Calculator'), audit: l => audit.push(l), report: e => reports.push(e), now: () => clock.t })
  const ask = async (reason) => { asked.push(reason); return answer }
  hands.attach(pc.link, opts.version ?? '1.4.1')
  return { hands, pc, calls: pc.state.calls, audit, reports, asked, clock, ask, setAnswer: a => { answer = a } }
}

const session = async (r, apps = ['Notepad']) => assert.equal((await r.hands.start(apps, 'write a note', 5, r.ask)).ok, true)

test('off until the PC turns it on', async () => {
  const hands = new PcHands({ apps: pcApps(''), audit() {}, report() {}, now: () => 0 })
  assert.match((await hands.look()).message, /PC control is off/)
  assert.match((await hands.click('Edit', undefined, async () => 'allowed-once')).message, /PC control is off/)
})

test('look shows only allowed apps; other titles are never named', async () => {
  const r = rig()
  const out = await r.hands.look()
  assert.equal(out.ok, true)
  assert.match(out.message, /Window: Untitled - Notepad \(Notepad\)/)
  assert.match(out.message, /textfield "Text Editor"/)
  assert.match(out.message, /menuitem "File" \[collapsed\]/)
  assert.doesNotMatch(out.message, /private mail|Outlook/i)
  assert.match(out.message, /3 other windows Dan may not use/)
  assert.match(out.message, /No session/)
  assert.ok(!r.calls.some(c => c.tool === 'desktop_snapshot' && c.args.window_id === 'w-2'), 'never reads a window Dan may not use')
})

test('a session needs one card naming apps and purpose; unknown apps are refused', async () => {
  const r = rig()
  assert.match((await r.hands.start(['Outlook'], 'mail', 5, r.ask)).message, /not on the list/)
  assert.equal(r.asked.length, 0)
  r.setAnswer('rejected')
  assert.match((await r.hands.start(['notepad'], 'note', 5, r.ask)).message, /Not approved/)
  r.setAnswer('allowed-once')
  await session(r)
  assert.match(r.asked.at(-1), /Dan wants to use Notepad on this PC for 5 minutes: write a note\./)
  assert.equal(r.audit.filter(a => a.tool === 'session').length, 2)
})

test('no clicking or typing without a session, and sessions run out', async () => {
  const r = rig()
  assert.match((await r.hands.type('Text Editor', 'hi', false, r.ask)).message, /No session/)
  await session(r)
  r.clock.t += 6 * 60_000
  assert.match((await r.hands.click('Edit', undefined, r.ask)).message, /No session/)
  assert.ok(r.audit.some(a => a.outcome === 'expired'))
})

test('typing inserts at the cursor, or replaces; the audit has no text', async () => {
  const r = rig()
  await session(r)
  const out = await r.hands.type('Text Editor', 'hello from Dan', false, r.ask)
  assert.equal(out.ok, true, out.message)
  const t = r.calls.find(c => c.tool === 'desktop_type')
  assert.match(t.args.ref_id, /^@s\d+:e1$/)
  assert.equal(t.args.text, 'hello from Dan')
  await r.hands.type('Text Editor', 'all new', true, r.ask)
  assert.equal(r.calls.find(c => c.tool === 'desktop_set_value').args.value, 'all new')
  const line = r.audit.find(a => a.tool === 'pc_type')
  assert.equal(line.textLen, 14)
  assert.ok(!JSON.stringify(r.audit).includes('hello from Dan'))
  assert.equal(r.asked.length, 1, 'only the session card')
})

test('a menu expands headless; Close asks first and is re-read after the card', async () => {
  const r = rig()
  await session(r)
  assert.equal((await r.hands.click('Edit', undefined, r.ask)).ok, true)
  assert.equal(r.calls.filter(c => c.tool === 'desktop_expand').length, 1)
  const before = r.calls.length
  assert.equal((await r.hands.click('Close', undefined, r.ask)).ok, true)
  assert.match(r.asked.at(-1), /click button "Close" in Untitled - Notepad .*can save, send, delete or open/)
  const click = r.calls.slice(before).find(c => c.tool === 'desktop_click')
  const snaps = r.calls.slice(before).filter(c => c.tool === 'desktop_snapshot').map(c => c.args.window_id)
  assert.ok(snaps.length >= 2, 'read again after the card')
  assert.match(click.args.ref_id, /^@s\d+:e12$/)
  r.setAnswer('rejected')
  assert.match((await r.hands.click('Close', undefined, r.ask)).message, /Not approved/)
  assert.equal(r.audit.at(-1).outcome, 'refused')
})

test('anything in a dialog asks first, and the dialog is shown first', async () => {
  const r = rig({
    windows: [
      { id: 'w-1', app: 'notepad.exe', title: '*Untitled - Notepad', width: 768, height: 519 },
      { id: 'w-3', app: 'notepad.exe', title: 'Notepad', width: 366, height: 141 },
    ],
    elements: { 'w-3': s => [{ d: 0, role: 'button', name: 'Don\'t Save', ref: `@${s}:e2`, actions: ['Click'] }, { d: 0, role: 'button', name: 'Cancel', ref: `@${s}:e3`, actions: ['Click'] }] },
  })
  await session(r)
  const look = await r.hands.look()
  assert.ok(look.message.indexOf('Dialog: Notepad') < look.message.indexOf('Window: *Untitled'))
  await r.hands.click('Cancel', undefined, r.ask)
  assert.match(r.asked.at(-1), /in the "Notepad" dialog/)
})

test('ambiguous names are refused with choices, never guessed', async () => {
  const r = rig({ elements: { 'w-1': s => [...notepadElements(s), { d: 1, role: 'button', name: 'Edit', ref: `@${s}:e40`, actions: ['Click'] }] } })
  await session(r)
  const out = await r.hands.click('Edit', undefined, r.ask)
  assert.equal(out.ok, false)
  assert.match(out.message, /more than one element matches "Edit"/)
  assert.ok((await r.hands.click('Edit', 'button', r.ask)).ok)
  assert.match((await r.hands.click('Nothing here', undefined, r.ask)).message, /no element called/)
})

test('open launches by the known name, uses an open window as is, and refuses odd processes', async () => {
  const r = rig({ windows: [] })
  await session(r, ['Notepad', 'Calculator'])
  const out = await r.hands.open('Calculator')
  assert.equal(out.ok, true, out.message)
  assert.equal(r.calls.find(c => c.tool === 'desktop_launch').args.app, 'calc')
  const again = await r.hands.open('Calculator')
  assert.match(again.message, /Already open/)
  assert.equal(r.calls.filter(c => c.tool === 'desktop_launch').length, 1)
  assert.match((await r.hands.open('Outlook')).message, /not in this session/)
})

test('a refusal on the PC and an offline PC come back as plain answers', async () => {
  const r = rig({ fail: { desktop_type: { code: 'POLICY_DENIED', message: 'Target is not actionable', retry: 'safe' } } })
  await session(r)
  const out = await r.hands.type('Text Editor', 'x', false, r.ask)
  assert.equal(out.ok, false)
  assert.match(out.message, /policy denied/)
  assert.doesNotMatch(out.message, /Target is not actionable/, 'the PC\'s prose is never passed on')
  assert.match(r.audit.at(-1).outcome, /POLICY_DENIED/)
  const off = rig({ fail: { desktop_list_windows: 'the PC is offline' } })
  assert.match((await off.hands.look()).message, /the PC is offline/)
  assert.equal(off.reports.at(-1).kind, 'pc-unreachable')
})

test('a version other than the pin is reported; detach and Esc end the session', async () => {
  const r = rig({ version: '1.5.0' })
  assert.equal(r.reports[0].kind, 'pc-version')
  await session(r)
  r.hands.endSession('reply stopped')
  assert.match((await r.hands.click('Edit', undefined, r.ask)).message, /No session/)
  await session(r)
  r.hands.detach('the PC disconnected')
  assert.match((await r.hands.look()).message, /PC control is off/)
  assert.match(r.hands.done().message, /No session/)
})

test('without a session pc_look shows names only, never text in fields, and every look is audited', async () => {
  const r = rig({ elements: { 'w-1': s => notepadElements(s, 'my private draft') } })
  const out = await r.hands.look()
  assert.doesNotMatch(out.message, /my private draft/)
  assert.match(out.message, /shown only inside a session/)
  await session(r)
  assert.match((await r.hands.look()).message, /value: "my private draft"/)
  assert.deepEqual(r.audit.filter(a => a.tool === 'pc_look').map(a => a.session), [false, true])
})

test('Paste always asks first (the clipboard can hold anything)', async () => {
  const r = rig({ elements: { 'w-1': s => [...notepadElements(s), { d: 1, role: 'menuitem', name: 'Paste', ref: `@${s}:e30`, actions: ['Click'] }] } })
  await session(r)
  await r.hands.click('Paste', undefined, r.ask)
  assert.equal(r.asked.length, 2)
  assert.match(r.asked.at(-1), /"Paste"/)
})

test('a typing card names the field and length, never the text', async () => {
  const r = rig({
    windows: [{ id: 'w-1', app: 'notepad.exe', title: 'Save As', width: 600, height: 400 }],
  })
  await session(r)
  await r.hands.type('Text Editor', 'secret words here', false, r.ask)
  const card = r.asked.find(a => /type/.test(a))
  assert.ok(card, 'a card in the dialog')
  assert.match(card, /type 17 characters into textfield "Text Editor"/)
  assert.doesNotMatch(card, /secret/)
  assert.ok(!JSON.stringify(r.audit).includes('secret'))
  assert.ok(!r.audit.some(a => 'textSha' in a), 'no hash of the text either')
})

test('after a card, a different element by a near name is refused, never retargeted', async () => {
  // The card is for "Save all"; after it, only "Save" is there.
  const r = rig({ elements: { 'w-1': (s, nth) => [{ d: 0, role: 'button', name: nth === 1 ? 'Save all' : 'Save', ref: `@${s}:e5`, actions: ['Click'] }] } })
  await session(r)
  const out = await r.hands.click('Save', undefined, r.ask)
  assert.equal(out.ok, false)
  assert.match(r.asked.at(-1), /"Save all"/)
  assert.match(out.message, /Nothing was clicked/)
  assert.ok(!r.calls.some(c => c.tool === 'desktop_click'))
  assert.equal(r.audit.at(-1).outcome, 'moved')
})

test('a localized Save As and a picker drawn inside the window are dialogs', async () => {
  const r = rig({
    windows: [{ id: 'w-1', app: 'notepad.exe', title: 'Speichern unter', width: 900, height: 700 }, { id: 'w-5', app: 'notepad.exe', title: 'x', width: 300, height: 200 }],
    elements: { 'w-1': s => [{ d: 0, role: 'button', name: 'Abbrechen', ref: `@${s}:e2`, actions: ['Click'] }] },
  })
  await session(r)
  await r.hands.click('Abbrechen', undefined, r.ask)
  assert.match(r.asked.at(-1), /"Speichern unter" dialog/)
  const r2 = rig({
    windows: [{ id: 'w-1', app: 'notepad.exe', title: 'Untitled - Notepad', width: 900, height: 700 }],
    elements: { 'w-1': s => [{ d: 0, role: 'dialog', name: 'Ouvrir' }, { d: 1, role: 'button', name: 'Annuler', ref: `@${s}:e3`, actions: ['Click'] }] },
  })
  await session(r2)
  await r2.hands.click('Annuler', undefined, r2.ask)
  assert.match(r2.asked.at(-1), /dialog/)
})

test('a failed answer is a failure even with text attached', async () => {
  const r = rig()
  r.pc.link.call = async () => ({ ok: false, error: 'refused on the PC: no', text: JSON.stringify({ ok: true, windows: [] }) })
  const out = await r.hands.look()
  assert.equal(out.ok, false)
  assert.match(out.message, /refused on the PC/)
})

test('a stopped reply sends nothing more to the PC, and nothing is done after a card it outlived', async () => {
  const r = rig()
  await session(r)
  const ac = new AbortController()
  ac.abort()
  const before = r.calls.length
  const out = await r.hands.click('Edit', undefined, r.ask, ac.signal)
  assert.equal(out.ok, false)
  assert.equal(r.calls.length, before, 'not one pc.call after the stop')
  // Stopped while the card is up: the click never happens.
  const ac2 = new AbortController()
  const stopAsk = async (reason) => { r.asked.push(reason); r.hands.endSession('reply stopped'); ac2.abort(); return 'allowed-once' }
  await session(r)
  const out2 = await r.hands.click('Close', undefined, stopAsk, ac2.signal)
  assert.equal(out2.ok, false)
  assert.ok(!r.calls.some(c => c.tool === 'desktop_click'))
})

test('a reply stopped while the session card is up opens no session', async () => {
  const r = rig()
  const ac = new AbortController()
  const stopAsk = async (reason) => { r.asked.push(reason); ac.abort(); return 'allowed-once' }
  const out = await r.hands.start(['Notepad'], 'write a note', 5, stopAsk, ac.signal)
  assert.equal(out.ok, false)
  assert.equal(r.hands.sessionApps, undefined, 'no session')
  // Switched off while the card is up: none either.
  const offAsk = async () => { r.hands.detach('off'); return 'allowed-once' }
  assert.equal((await r.hands.start(['Notepad'], 'write a note', 5, offAsk)).ok, false)
  assert.equal(r.hands.sessionApps, undefined)
})

test('a session for one app never names another app\'s windows', async () => {
  const r = rig({ windows: [
    { id: 'w-1', app: 'notepad.exe', title: 'Untitled - Notepad', width: 768, height: 519 },
    { id: 'w-6', app: 'mspaint.exe', title: 'secret-plan.png - Paint', width: 900, height: 700 },
  ] })
  r.hands = new PcHands({ apps: pcApps('Notepad,Paint'), audit: l => r.audit.push(l), report() {}, now: () => r.clock.t })
  r.hands.attach(r.pc.link, '1.4.1')
  await session(r)
  const out = await r.hands.look()
  assert.doesNotMatch(out.message, /secret-plan/)
  assert.doesNotMatch((await r.hands.look('Notepad')).message, /secret-plan/)
})

test('a dialog the PC kept back is named, so Dan asks the user to answer it', async () => {
  const r = rig()
  r.pc.state.dialogs = { 'notepad.exe': 1 }
  await session(r)
  assert.match((await r.hands.look()).message, /A dialog is open .* ask the user to answer it/)
  // Counted per app: a dialog in Paint is not this Notepad task's.
  r.pc.state.dialogs = { 'mspaint.exe': 2 }
  assert.doesNotMatch((await r.hands.look()).message, /dialog/i)
  const r2 = rig({ fail: { desktop_snapshot: { code: 'DIALOG' } } })
  await session(r2)
  assert.match((await r2.hands.click('Edit', undefined, r2.ask)).message, /never lets Dan use dialogs/)
})

test('Windows 11 Notepad\'s open File menu: Dan clicks Save as in the menu, with no card (the Save As box asks)', async () => {
  const menuItem = (snap, name, e) => ({ d: 1, role: 'menuitem', name, ref: `@${snap}:${e}`, actions: ['Click'] })
  // The main window's tree keeps the menu's items too; the open menu is a small window of its own.
  const main = snap => [...notepadElements(snap), menuItem(snap, 'Save as', 'e40'), menuItem(snap, 'Save', 'e41')]
  const menu = snap => [{ d: 0, role: 'menu', name: 'File', ref: `@${snap}:e1` }, menuItem(snap, 'New tab', 'e2'), menuItem(snap, 'Save', 'e3'), menuItem(snap, 'Save as', 'e4'), menuItem(snap, 'Exit', 'e5')]
  const r = rig({
    windows: [
      { id: 'w-1', app: 'notepad.exe', title: '*Untitled - Notepad', focused: false, width: 768, height: 519 },
      { id: 'w-7', app: 'notepad.exe', title: '', focused: false, width: 220, height: 300 },
    ],
    elements: { 'w-1': main, 'w-7': menu },
  })
  await session(r)
  const asked = r.asked.length
  const out = await r.hands.click('Save as', undefined, r.ask)
  assert.equal(out.ok, true, out.message)
  assert.equal(r.asked.length, asked, 'no card: the Save As box that opens asks before every step')
  const click = r.calls.filter(c => c.tool === 'desktop_click').at(-1)
  assert.match(click.args.ref_id, /:e4$/, 'the copy in the open menu')
  // "Save" itself writes the file at once, so it still asks first.
  await r.hands.click('Save', undefined, r.ask)
  assert.equal(r.asked.length, asked + 1)
  assert.match(r.asked.at(-1), /can save/)
})

test('a Save As file name is a bare name, set whole, and the card says it goes in the Dan folder', async () => {
  const r = rig({
    windows: [{ id: 'w-1', app: 'notepad.exe', title: '*Untitled - Notepad', width: 768, height: 519 }, { id: 'w-3', app: 'notepad.exe', title: 'Save as', width: 900, height: 600 }],
    elements: { 'w-3': s => [{ d: 0, role: 'combobox', name: 'File name:', ref: `@${s}:e5`, actions: ['SetValue'], value: '*.txt' }, { d: 0, role: 'button', name: 'Save', ref: `@${s}:e9`, actions: ['Click'] }] },
  })
  await session(r)
  const before = r.calls.length
  for (const bad of ['C:\\Users\\M\\Desktop\\note.txt', '..\\note.txt', 'sub/note.txt', '*.txt', '']) {
    const out = await r.hands.type('File name', bad, false, r.ask)
    assert.equal(out.ok, false, bad)
    assert.match(out.message, /Dan folder|file name/)
  }
  assert.equal(r.calls.slice(before).filter(c => c.tool === 'desktop_set_value' || c.tool === 'desktop_type').length, 0, 'nothing sent for a path')
  const out = await r.hands.type('File name', 'note.txt', false, r.ask)
  assert.equal(out.ok, true, out.message)
  assert.match(out.message, /Dan folder/)
  assert.match(r.asked.at(-1), /set the file name in Save as \(8 characters; it goes in the Dan folder\)/)
  assert.ok(!r.asked.at(-1).includes('note.txt'), 'the card never shows the name')
  const set = r.calls.filter(c => c.tool === 'desktop_set_value').at(-1)
  assert.equal(set.args.value, 'note.txt', 'the relay sends the bare name; the PC puts the Dan folder in front')
  assert.ok(!r.audit.some(l => JSON.stringify(l).includes('note.txt')), 'the audit has no name')
})

test('four "File name:" controls in a Save As box: Dan types into the edit inside the combo box', async () => {
  const dialogEls = s => [
    { d: 0, role: 'text', name: 'File name:', ref: `@${s}:e3`, actions: [] },
    { d: 0, role: 'combobox', name: 'File name:', ref: `@${s}:e4`, actions: ['Expand', 'SetValue'], value: '*.txt' },
    { d: 1, role: 'edit', name: 'File name:', ref: `@${s}:e5`, actions: ['SetValue', 'TypeText'], value: '*.txt' },
    { d: 0, role: 'button', name: 'File name:', ref: `@${s}:e6`, actions: ['Click'] },
    { d: 0, role: 'button', name: 'Save', ref: `@${s}:e9`, actions: ['Click'] },
  ]
  const r = rig({
    windows: [{ id: 'w-1', app: 'notepad.exe', title: '*Untitled - Notepad', width: 768, height: 519 }, { id: 'w-3', app: 'notepad.exe', title: 'Save as', width: 900, height: 600 }],
    elements: { 'w-3': dialogEls },
  })
  await session(r)
  const out = await r.hands.type('File name:', 'note.txt', false, r.ask)
  assert.equal(out.ok, true, out.message)
  const set = r.calls.filter(c => c.tool === 'desktop_set_value').at(-1)
  assert.match(set.args.ref_id, /:e5$/, 'the edit inside the combo box')
  // Two separate boxes by one name, side by side, stay a tie: Dan is asked to be exact.
  const r2 = rig({
    windows: [{ id: 'w-3', app: 'notepad.exe', title: 'Save as', width: 900, height: 600 }],
    elements: { 'w-3': s => [{ d: 1, role: 'edit', name: 'Name', ref: `@${s}:e1`, actions: ['SetValue'] }, { d: 1, role: 'edit', name: 'Name', ref: `@${s}:e2`, actions: ['SetValue'] }] },
  })
  await session(r2)
  const tie = await r2.hands.type('Name', 'x', false, r2.ask)
  assert.equal(tie.ok, false)
  assert.match(tie.message, /more than one/)
})
