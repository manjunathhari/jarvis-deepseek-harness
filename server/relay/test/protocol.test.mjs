// Unit tests for the device line: Dan is told which device each request comes from.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceLine, parseClientFrame, parseScreen } from '../src/protocol.ts'

test('a say frame keeps a valid screen and drops a bad one', () => {
  const ok = parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r1', text: 'hi', screen: { width: 412, height: 915, orientation: 'portrait' } }))
  assert.deepEqual(ok.screen, { width: 412, height: 915, orientation: 'portrait' })
  const bad = parseClientFrame(JSON.stringify({ v: 1, type: 'say', requestId: 'r2', text: 'hi', screen: { width: -1, height: 'x' } }))
  assert.equal(bad.screen, undefined)
})

test('orientation is worked out from the size when missing or odd', () => {
  assert.equal(parseScreen({ width: 915, height: 412 })?.orientation, 'landscape')
  assert.equal(parseScreen({ width: 412, height: 915, orientation: 'sideways' })?.orientation, 'portrait')
  assert.equal(parseScreen({ width: 412.5, height: 915 }), undefined)
})

test('the device line names the device and, when known, the screen', () => {
  assert.equal(deviceLine(false), '[device: pc]')
  assert.equal(deviceLine(true, { width: 412, height: 915, orientation: 'portrait' }), '[device: phone, portrait 412x915]')
})
