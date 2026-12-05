// Unit tests for the window tools' one-line confirmations (Node 24 runs the .ts directly).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as fmt from '../src/format.ts'

const w = { windowId: 'w-123', title: 'Notes', x: 1520, y: 0, width: 400, height: 300, state: 'normal', monitor: 1, focused: true, alwaysOnTop: false }

test('moved matches the agreed wording', () => {
  assert.equal(fmt.moved(w, 'top-right', 1), 'Moved w-123 to top-right (1520, 0, 400x300).')
  assert.equal(fmt.moved(w, undefined, 2), 'Moved w-123 to (1520, 0, 400x300) on monitor 1.')
})

test('resize, snap, state and focus lines', () => {
  assert.equal(fmt.resized(w, 'large'), 'Resized w-123 to large 400x300 at (1520, 0).')
  assert.equal(fmt.snapped(w, 'left'), 'Snapped w-123 to the left half (1520, 0, 400x300).')
  assert.equal(fmt.snapped(w, 'maximize', 2), 'Snapped w-123 to full screen on monitor 1.')
  assert.equal(fmt.stateChanged({ ...w, state: 'minimized' }), 'w-123 is now minimized.')
  assert.equal(fmt.focused(w, true), 'Brought w-123 to the front, always on top.')
})

test('list and screens lines', () => {
  assert.equal(fmt.windowLine(w, 2), 'w-123: "Notes" (1520, 0, 400x300) normal, monitor 1, focused')
  assert.equal(
    fmt.screenLine({ index: 0, name: 'DELL', primary: true, width: 3840, height: 2160, scalePercent: 150, workArea: { x: 0, y: 0, width: 2560, height: 1392 } }),
    'Monitor 0 (primary) "DELL": 3840x2160 at 150%, work area 2560x1392 logical px (offset 0, 0)',
  )
})

test('malformed PC data is ignored, not trusted', () => {
  assert.equal(fmt.asWindow({ window: 'x' }), undefined)
  assert.deepEqual(fmt.asWindows({ windows: [null, { windowId: 3 }, w] }), [w])
  assert.deepEqual(fmt.asScreens(undefined), [])
})
