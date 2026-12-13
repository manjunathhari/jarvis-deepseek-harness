// Unit tests for network_info: the tool registers, formats a live line, names a failure reason,
// degrades to plain "not available" clauses, caps addresses at three, and stays under 200 chars.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeNetwork, registerNetworkInfoTool } from '../src/network-info.ts'

const fixed = {
  hostname: 'my-host',
  addresses: ['eth0 10.0.0.2', 'wlan0 10.0.0.3'],
  internet: { reachable: true },
}

const nothing = {
  hostname: null,
  addresses: [],
  internet: { reachable: null },
}

test('registers network_info and reads back one line with the real figures', async () => {
  let def
  registerNetworkInfoTool({ tools: { register: d => { def = d } } }, { read: () => fixed })
  assert.equal(def.name, 'network_info')
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Hostname my-host · Addresses eth0 10.0.0.2, wlan0 10.0.0.3 · Internet reachable')
})

test('an unreachable internet names its reason', async () => {
  let def
  registerNetworkInfoTool({ tools: { register: d => { def = d } } }, {
    read: () => ({ hostname: 'my-host', addresses: ['eth0 10.0.0.2'], internet: { reachable: false, reason: 'no DNS' } }),
  })
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Hostname my-host · Addresses eth0 10.0.0.2 · Internet not reachable (no DNS)')
})

test('missing figures become plain "not available" clauses without throwing', async () => {
  let def
  registerNetworkInfoTool({ tools: { register: d => { def = d } } }, { read: () => nothing })
  const out = await def.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.message, 'Hostname not available · Addresses not available · Reachability unknown')
})

test('describeNetwork caps addresses at three', () => {
  const text = describeNetwork({
    hostname: 'my-host',
    addresses: ['eth0 10.0.0.1', 'eth1 10.0.0.2', 'eth2 10.0.0.3', 'eth3 10.0.0.4'],
    internet: { reachable: true },
  })
  assert.match(text, /Addresses eth0 10\.0\.0\.1, eth1 10\.0\.0\.2, eth2 10\.0\.0\.3/)
  assert.ok(!text.includes('eth3'), `expected eth3 to be dropped, got ${text}`)
})

test('describeNetwork stays under 200 characters', () => {
  const text = describeNetwork(fixed)
  assert.ok(text.length < 200, `expected under 200 chars, got ${text.length}`)
  assert.equal(text, 'Hostname my-host · Addresses eth0 10.0.0.2, wlan0 10.0.0.3 · Internet reachable')
})
