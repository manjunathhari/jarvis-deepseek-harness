// Unit tests for voice_listen: sleep and wake held by the device, reported to the relay for health.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ListenBook, describeRecord, parseListenReport, registerVoiceListenTool, runVoiceListen, sleepMinutes, VOICE_LISTEN_RULES } from '../src/voice-listen.ts'
import { parseClientFrame } from '../src/protocol.ts'
import { buildChecks, runChecks } from '../src/health.ts'
import { MANIFEST, lookup } from '../src/sightglass-capabilities.ts'

const T = Date.UTC(2026, 11, 14, 13, 50, 0)   // 19:20 in India

function host({ answer, connected = true, phone = true } = {}) {
  const book = new ListenBook('Asia/Kolkata')
  const asked = []
  return {
    asked,
    book,
    target: (device) => !connected ? undefined : {
      name: phone ? 'phone' : 'mypc', phone,
      ask: async (action, minutes) => { asked.push({ device, action, minutes }); return answer?.(action, minutes) },
    },
  }
}

test('health wording: asleep since 19:20, plainly; listening; voice off; link down', () => {
  const b = new ListenBook('Asia/Kolkata')
  assert.equal(b.line(), undefined)
  b.take('phone', true, { asleep: true, voice: 'on', since: T, by: 'phrase' }, T)
  assert.equal(b.line(), 'phone: asleep since 19:20, until woken (when Manj said so)')
  b.take('phone', true, { asleep: true, voice: 'on', since: T, until: T + 600_000, by: 'dan' }, T)
  assert.equal(b.line(), 'phone: asleep since 19:20, until 19:30 (by Dan)')
  b.take('mypc', false, { asleep: false, voice: 'on', since: T, by: 'start' }, T)
  assert.equal(b.line(), 'phone: asleep since 19:20, until 19:30 (by Dan); mypc: listening')
  b.offline('phone')
  assert.match(b.line(), /^phone: asleep since 19:20, until 19:30 \(by Dan\) \(its link is down now; this is what it last said\)/)
  assert.equal(describeRecord({ device: 'phone', phone: true, asleep: false, voice: 'off', at: T, online: true }, 'Asia/Kolkata'), 'phone: voice off (not listening at all)')
  assert.equal(describeRecord({ device: 'phone', phone: true, asleep: false, voice: 'on', since: T, by: 'button', at: T, online: true }, 'Asia/Kolkata'), 'phone: listening since 19:20')
})

test('voice.state frames: checked strictly', () => {
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'voice.state', asleep: true, voice: 'on', since: T, by: 'phrase' })), { v: 1, type: 'voice.state', asleep: true, voice: 'on', since: T, by: 'phrase' })
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'voice.state', asleep: false, voice: 'off', requestId: 'vl-1' })), { v: 1, type: 'voice.state', asleep: false, voice: 'off', requestId: 'vl-1' })
  for (const bad of [
    { asleep: 'yes', voice: 'on' }, { asleep: true }, { asleep: true, voice: 'loud' }, { asleep: true, voice: 'on', by: 'tv' },
    { asleep: true, voice: 'on', since: -5 }, { asleep: true, voice: 'on', audio: 'AAAA' }, { asleep: true, voice: 'on', requestId: '../x' },
  ]) assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'voice.state', ...bad })), JSON.stringify(bad))
  assert.throws(() => parseListenReport({ asleep: true, voice: 'on', until: 'later' }))
})

test('status reads what the devices said; nothing said yet is said plainly', async () => {
  const h = host()
  assert.match((await runVoiceListen(h, { action: 'status' })).message, /No device has reported/)
  h.book.take('phone', true, { asleep: true, voice: 'on', since: T, by: 'phrase' }, T)
  const out = await runVoiceListen(h, { action: 'status' })
  assert.equal(out.ok, true)
  assert.equal(out.message, 'phone: asleep since 19:20, until woken (when Manj said so)')
  assert.match((await runVoiceListen(h, { action: 'status', device: 'pc' })).message, /The pc has not reported/)
  assert.equal(h.asked.length, 0, 'status never asks the device')
})

test('sleep and wake ask the device and report its answer; Dan says one short line', async () => {
  const h = host({ answer: (action, minutes) => action === 'sleep'
    ? { asleep: true, voice: 'on', since: T, ...(minutes ? { until: T + minutes * 60_000 } : {}), by: 'dan' }
    : { asleep: false, voice: 'on', since: T + 1000, by: 'dan' } })
  let out = await runVoiceListen(h, { action: 'sleep', minutes: 10 })
  assert.deepEqual(h.asked.at(-1), { device: undefined, action: 'sleep', minutes: 10 })
  assert.equal(out.ok, true)
  assert.match(out.message, /^phone: asleep since 19:20, until 19:30 \(by Dan\)\. Now reply with one short line only\.$/)
  assert.equal(h.book.get('phone').asleep, true, 'kept for health')
  out = await runVoiceListen(h, { action: 'wake', device: 'phone' })
  assert.equal(out.ok, true)
  assert.match(out.message, /^phone: listening since 19:20/)
  assert.deepEqual(h.asked.at(-1), { device: 'phone', action: 'wake', minutes: undefined })
})

test('refusals: bad minutes, nothing connected, no answer, voice off, a device that did not sleep', async () => {
  for (const minutes of [0, 721, 'ten', NaN]) assert.equal((await runVoiceListen(host(), { action: 'sleep', minutes })).ok, false, String(minutes))
  assert.equal(sleepMinutes(9.6), 10)
  assert.equal(sleepMinutes(undefined), undefined)
  assert.equal((await runVoiceListen(host(), { action: 'nap' })).ok, false)
  assert.match((await runVoiceListen(host({ connected: false }), { action: 'sleep' })).message, /No device is connected/)
  assert.match((await runVoiceListen(host({ answer: () => undefined }), { action: 'sleep' })).message, /did not answer in time.*microphone button/)
  const off = await runVoiceListen(host({ answer: () => ({ asleep: false, voice: 'off' }) }), { action: 'sleep' })
  assert.equal(off.ok, true)
  assert.match(off.message, /Voice is switched off on the phone/)
  assert.equal((await runVoiceListen(host({ answer: () => ({ asleep: false, voice: 'on' }) }), { action: 'sleep' })).ok, false)
  assert.equal((await runVoiceListen(host({ answer: () => ({ asleep: true, voice: 'on', since: T }) }), { action: 'wake' })).ok, false)
})

test('registered as voice_listen; in the voice group with voice_turns; the rules name it', () => {
  let def
  registerVoiceListenTool({ tools: { register: d => { def = d } } }, host())
  assert.equal(def.name, 'voice_listen')
  assert.deepEqual(MANIFEST.groups.voice, ['voice_turns', 'voice_listen'])
  // Listed once, in the voice group only. (A fixed total of every tool broke each time another
  // tool was added: process_info, #191.)
  const all = Object.values(MANIFEST.groups).flat()
  assert.equal(all.filter(t => t === 'voice_listen').length, 1)
  assert.equal(all.filter(t => t === 'voice_turns').length, 1)
  assert.equal(lookup('voice.sleep')[0].evidence, 'tool:voice_listen')
  assert.equal(lookup('voice.wake_phrase')[0].evidence, 'tool:voice_listen')
  assert.match(VOICE_LISTEN_RULES, /voice_listen/)
  assert.match(VOICE_LISTEN_RULES, /ONE short line/)
})

test('the health check voice.listening: plain words, never a failure', async () => {
  const book = new ListenBook('Asia/Kolkata')
  const deps = { voice: { probe: async () => ({ up: false, error: 'x' }), listening: () => book.line() } }
  const pick = async () => (await runChecks(buildChecks(deps), { scope: 'voice' })).find(c => c.id === 'voice.listening')
  let r = await pick()
  assert.equal(r.status, 'skipped')
  book.take('phone', true, { asleep: true, voice: 'on', since: T, by: 'phrase' }, T)
  r = await pick()
  assert.equal(r.status, 'ok')
  assert.equal(r.detail, 'phone: asleep since 19:20, until woken (when Manj said so)')
})
