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
  assert.match((await hands.click('Edit', undefined, false, async () => 'allowed-once')).message, /PC control is off/)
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
  assert.match((await r.hands.click('Edit', undefined, false, r.ask)).message, /No session/)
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
  assert.equal((await r.hands.click('Edit', undefined, false, r.ask)).ok, true)
  assert.equal(r.calls.filter(c => c.tool === 'desktop_expand').length, 1)
  const before = r.calls.length
  assert.equal((await r.hands.click('Close', undefined, false, r.ask)).ok, true)
  assert.match(r.asked.at(-1), /click button "Close" in Untitled - Notepad .*can save, send, delete or open/)
  const click = r.calls.slice(before).find(c => c.tool === 'desktop_click')
  const snaps = r.calls.slice(before).filter(c => c.tool === 'desktop_snapshot').map(c => c.args.window_id)
  assert.ok(snaps.length >= 2, 'read again after the card')
  assert.match(click.args.ref_id, /^@s\d+:e12$/)
  r.setAnswer('rejected')
  assert.match((await r.hands.click('Close', undefined, false, r.ask)).message, /Not approved/)
  assert.equal(r.audit.at(-1).outcome, 'refused')
})

test('anything in a dialog asks first, and the dialog is shown first', async () => {
  const r = rig({
    windows: [
      { id: 'w-1', app: 'notepad.exe', title: '*Untitled - Notepad', bounds: { width: 768, height: 519 } },
      { id: 'w-3', app: 'notepad.exe', title: 'Notepad', bounds: { width: 366, height: 141 } },
    ],
    elements: { 'w-3': s => [{ d: 0, role: 'button', name: 'Don\'t Save', ref: `@${s}:e2`, actions: ['Click'] }, { d: 0, role: 'button', name: 'Cancel', ref: `@${s}:e3`, actions: ['Click'] }] },
  })
  await session(r)
  const look = await r.hands.look()
  assert.ok(look.message.indexOf('Dialog: Notepad') < look.message.indexOf('Window: *Untitled'))
  await r.hands.click('Cancel', undefined, false, r.ask)
  assert.match(r.asked.at(-1), /in the "Notepad" dialog/)
})

test('ambiguous names are refused with choices, never guessed', async () => {
  const r = rig({ elements: { 'w-1': s => [...notepadElements(s), { d: 1, role: 'button', name: 'Edit', ref: `@${s}:e40`, actions: ['Click'] }] } })
  await session(r)
  const out = await r.hands.click('Edit', undefined, false, r.ask)
  assert.equal(out.ok, false)
  assert.match(out.message, /more than one element matches "Edit"/)
  assert.ok((await r.hands.click('Edit', 'button', false, r.ask)).ok)
  assert.match((await r.hands.click('Nothing here', undefined, false, r.ask)).message, /no element called/)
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
  assert.match(out.message, /Target is not actionable/)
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
  assert.match((await r.hands.click('Edit', undefined, false, r.ask)).message, /No session/)
  await session(r)
  r.hands.detach('the PC disconnected')
  assert.match((await r.hands.look()).message, /PC control is off/)
  assert.match(r.hands.done().message, /No session/)
})
