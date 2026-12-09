// Unit tests for Dan's browser rules: addresses, approvals, snapshot parsing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as p from '../src/browse-policy.ts'
import { pickMessage } from '../src/mcp.ts'

test('public sites open, scheme added when missing', () => {
  assert.deepEqual(p.checkUrl('bbc.co.uk/news'), { ok: true, url: 'https://bbc.co.uk/news' })
  assert.equal(p.checkUrl('http://example.com').ok, true)
  assert.equal(p.checkUrl('8.8.8.8').ok, true)
})

test('local, private, tailnet and odd addresses are refused', () => {
  for (const bad of [
    'http://localhost:3080', 'http://127.0.0.1:8791', 'http://10.0.0.5', 'http://172.18.0.2:8790', 'http://192.168.1.1',
    'http://100.127.107.115', 'https://jarvis-brain.tail60283a.ts.net/', 'http://169.254.169.254/latest/meta-data',
    'http://browser:8931/mcp', 'http://tailscale', 'http://[::1]/', 'http://2130706433/', 'http://0x7f000001/',
    'file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,hi', 'http://user:pw@example.com',
    'http://printer.local', 'http://db.internal', 'http://0.0.0.0:3080', '',
  ]) assert.equal(p.checkUrl(bad).ok, false, bad)
})

const snap = `- banner [ref=e8]:
  - link "Sign in" [ref=e22] [cursor=pointer]:
    - /url: /login
  - searchbox "Search Wikipedia" [ref=e30]
  - textbox "Email address" [ref=e31]
  - textbox "Password" [ref=e32]
  - button "Add to cart" [ref=e40]
  - link "Comments (12)" [ref=e41]
  - link "Next page" [ref=e42]
  - button [ref=e43]
  - button "Say \\"hi\\"" [ref=e44]`

test('finds elements by ref', () => {
  assert.deepEqual(p.findElement(snap, 'e30'), { ref: 'e30', role: 'searchbox', name: 'Search Wikipedia' })
  assert.deepEqual(p.findElement(snap, 'e44'), { ref: 'e44', role: 'button', name: 'Say "hi"' })
  assert.equal(p.findElement(snap, 'e3'), undefined)
  assert.equal(p.findElement(snap, 'e2]'), undefined)
})

test('risky clicks need a yes, plain links do not', () => {
  const at = 'https://shop.example.com/x'
  assert.equal(p.clickGate(p.findElement(snap, 'e42'), 'next page link', at).needsApproval, false)
  assert.equal(p.clickGate(p.findElement(snap, 'e41'), 'comments link', at).needsApproval, false)
  assert.equal(p.clickGate(p.findElement(snap, 'e40'), 'add to cart', at).needsApproval, true)
  assert.equal(p.clickGate(p.findElement(snap, 'e22'), 'sign in', at).needsApproval, true)
  assert.equal(p.clickGate(p.findElement(snap, 'e43'), '', at).needsApproval, true)
  const unknown = p.clickGate(undefined, 'Buy now', at)
  assert.equal(unknown.needsApproval, true)
  assert.match(unknown.reason, /shop\.example\.com/)
  // The page's own words decide, not only how Dan describes the element.
  assert.equal(p.clickGate(p.findElement(snap, 'e40'), 'a harmless link', at).needsApproval, true)
})

test('typing is free only in search boxes; secrets are hidden on the card', () => {
  const at = 'https://en.wikipedia.org/'
  assert.equal(p.typeGate(p.findElement(snap, 'e30'), 'search', 'otters', true, at).needsApproval, false)
  const email = p.typeGate(p.findElement(snap, 'e31'), 'email', 'me@example.com', false, at)
  assert.equal(email.needsApproval, true)
  assert.match(email.reason, /me@example\.com/)
  const pw = p.typeGate(p.findElement(snap, 'e32'), 'password', 'hunter22', true, at)
  assert.equal(pw.needsApproval, true)
  assert.doesNotMatch(pw.reason, /hunter22/)
  assert.match(pw.reason, /hidden.*press Enter/)
  // A "search" description cannot unlock a field the page calls Password.
  assert.equal(p.typeGate(p.findElement(snap, 'e32'), 'search box', 'x', false, at).needsApproval, true)
  assert.equal(p.typeGate(undefined, 'search', 'x', false, at).needsApproval, true)
})

test('reads page facts and drops wrapper lines from snapshots', () => {
  const text = '### Page\n- Page URL: https://a.example/\n- Page Title: A page\n### Snapshot\n```yaml\n- generic [ref=e1]:\n  - heading "Hi" [level=1] [ref=e2]\n  - generic [ref=e3]:\n    - link "Go" [ref=e4]\n```\n'
  assert.deepEqual(p.pageFacts(text), { url: 'https://a.example/', title: 'A page' })
  assert.equal(p.snapshotBody(text), '  - heading "Hi" [level=1] [ref=e2]\n    - link "Go" [ref=e4]')
  assert.deepEqual(p.trimSnapshot('a\nb\nc\nd', 4), { text: 'a\nb', truncated: true })
})

test('MCP answers are read from JSON and SSE bodies', () => {
  assert.deepEqual(pickMessage('event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"ok":1}}\n\n', 'text/event-stream', 3), { jsonrpc: '2.0', id: 3, result: { ok: 1 } })
  assert.equal(pickMessage('data: {"id":2}\n\n', 'text/event-stream', 3), undefined)
  assert.deepEqual(pickMessage('{"jsonrpc":"2.0","id":1,"error":{"message":"x"}}', 'application/json', 1)?.error, { message: 'x' })
})

// ── browse_fill and browse_scroll (the moves taken from Dan's live-browser plugin) ──

const form = `- textbox "Search flights" [ref=e1]
  - textbox "Full name" [ref=e2]
  - checkbox "I agree to the terms" [ref=e3]
  - checkbox "Window seat" [ref=e4]
  - combobox "Class" [ref=e5]
  - textbox "Card number" [ref=e6]`

test('a form with only search boxes and harmless ticks fills without asking', () => {
  assert.deepEqual(p.fillGate(form, [
    { ref: 'e1', element: 'Search flights', kind: 'textbox', value: 'BLR to MYS' },
    { ref: 'e4', element: 'Window seat', kind: 'checkbox', value: 'true' },
    { ref: 'e5', element: 'Class', kind: 'combobox', value: 'Economy' },
  ], 'https://example.com/'), { needsApproval: false })
})

test('a form with a name, an "I agree" tick or a card number asks once, card hidden', () => {
  const g = p.fillGate(form, [
    { ref: 'e2', element: 'Full name', kind: 'textbox', value: 'Dan' },
    { ref: 'e3', element: 'Terms', kind: 'checkbox', value: 'true' },
    { ref: 'e6', element: 'Card number', kind: 'textbox', value: '4111111111111111' },
  ], 'https://shop.example.com/checkout')
  assert.equal(g.needsApproval, true)
  assert.match(g.reason, /fill 3 fields on shop\.example\.com/)
  assert.match(g.reason, /"Dan"/)
  assert.match(g.reason, /I agree/)
  assert.doesNotMatch(g.reason, /4111/)
  assert.match(g.reason, /hidden/)
})

test('a field not on the last page read always asks', () => {
  assert.equal(p.fillGate(form, [{ ref: 'e99', element: 'Search', kind: 'textbox', value: 'x' }], 'https://a.com').needsApproval, true)
  assert.equal(p.fillGate(form, [{ ref: 'e99', element: 'Box', kind: 'checkbox', value: 'true' }], 'https://a.com').needsApproval, true)
})

test('the scroll script carries only clamped numbers, never model text', () => {
  assert.match(p.scrollScript(undefined, undefined, undefined), /scrollBy\(0, 600\)/)
  assert.match(p.scrollScript(undefined, 10, -300), /scrollBy\(10, -300\)/)
  assert.match(p.scrollScript(undefined, 1e9, -1e9), /scrollBy\(20000, -20000\)/)
  assert.match(p.scrollScript(undefined, NaN, '1); alert(1'), /scrollBy\(0, 600\)/)
  assert.match(p.scrollScript('top'), /scrollTo\(0, 0\)/)
  assert.match(p.scrollScript('bottom'), /scrollHeight\)/)
})
