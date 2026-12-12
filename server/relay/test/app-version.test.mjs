// J-15: "your PC app needs updating", from the app's own client.hello (app-version.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appStatus, missingKinds, tooOld } from '../src/app-version.ts'

const KINDS = ['note', 'web', 'artifact', 'morning', 'work']
const PC_ONLY = ['work']
const pc = hello => ({ device: 'pc', phone: false, ...(hello ? { hello } : {}) })
const phone = hello => ({ device: 'phone', phone: true, ...(hello ? { hello } : {}) })
const NEW = { build: '324', commit: 'abcdef1234', windowKinds: KINDS }

test('a silent app is older than the hello and needs updating; a full one is ok', () => {
  assert.equal(appStatus(pc(), KINDS, PC_ONLY).status, 'warn')
  assert.match(appStatus(pc(), KINDS, PC_ONLY).detail, /the PC app does not report its build: it is older than 10 Dec \(or its hello was not accepted\), so it probably needs updating/)
  assert.deepEqual(appStatus(pc(NEW), KINDS, PC_ONLY), { status: 'ok', detail: 'build 324 (abcdef1), shows every window kind the server sends it' })
  assert.equal(appStatus(undefined, KINDS, PC_ONLY).status, 'skipped')
})

test('missing window kinds: named for the PC, PC-only kinds never counted against the phone', () => {
  const old = { ...NEW, build: '300', windowKinds: ['note', 'web', 'artifact', 'morning'] }
  assert.deepEqual(missingKinds(pc(old), KINDS, PC_ONLY), ['work'])
  assert.match(appStatus(pc(old), KINDS, PC_ONLY).detail, /cannot show work windows/)
  assert.deepEqual(missingKinds(phone(old), KINDS, PC_ONLY), [])
  assert.equal(appStatus(phone(old), KINDS, PC_ONLY).status, 'ok')
})

test('tooOld: only a silent app is too old for older features; a kind it lacks is named', () => {
  assert.match(tooOld(pc()), /older than 10 Dec \(or its hello was not accepted\), so the user should probably update it/)
  assert.equal(tooOld(pc(NEW)), undefined)
  assert.equal(tooOld(undefined), undefined)
  assert.match(tooOld(pc({ ...NEW, windowKinds: ['note'] }), 'morning'), /cannot show morning windows/)
  assert.equal(tooOld(pc(NEW), 'morning'), undefined)
})
