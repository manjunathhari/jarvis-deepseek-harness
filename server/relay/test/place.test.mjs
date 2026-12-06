// Unit tests for turning a device's rounded position into a town, offline.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeWhere, placeFor, placesStatus, rounded } from '../src/place.ts'

test('the bundled place list loads', () => {
  assert.match(placesStatus(), /^\d{5} places$/)
})

test('city level names the big city, not the suburb', () => {
  // Whitefield, on the edge of Bengaluru.
  assert.equal(placeFor(12.97, 77.75, false)?.name, 'Bengaluru')
  assert.equal(describeWhere({ mode: 'city', lat: 51.5072, lon: -0.1276 }), 'London, GB (approx)')
})

test('precise keeps about 110 m and names the nearest place', () => {
  assert.deepEqual(rounded({ mode: 'precise', lat: 12.971234, lon: 77.594567 }), { lat: 12.971, lon: 77.595 })
  assert.match(describeWhere({ mode: 'precise', lat: 12.9716, lon: 77.5946 }), /^near [^\d(]+, IN$/)
})

test('city level sends only about 11 km of detail and copes with open sea', () => {
  assert.deepEqual(rounded({ mode: 'city', lat: 12.971234, lon: 77.594567 }), { lat: 13, lon: 77.6 })
  assert.equal(describeWhere({ mode: 'city', lat: 0, lon: -30 }), 'unknown')
})
