// Checks the orb page's "Alfred asks" cards in a headless Chromium with a Tauri stand-in:
// the X closes a card without answering, the Waiting tab brings it back, long text scrolls.
// Run from the repo root: node app/ui-check/orb-waiting.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const page_url = pathToFileURL(path.resolve('app/ui/orb.html')).href;
const shots = process.argv[2];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.addInitScript(() => {
  const listeners = {};
  const state = { mode: 'max', alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [],
    chat: { dock: 'right', sideSize: 380, bottomSize: 300, state: 'open' } };
  window.__emit = (name, payload) => (listeners[name] || []).forEach((f) => f({ payload }));
  window.__TAURI__ = {
    core: { invoke: async (cmd) => (cmd === 'orb_state' ? { ...state } : null) },
    event: { listen: async (name, f) => { (listeners[name] ||= []).push(f); return () => {}; } },
    window: { getCurrentWindow: () => new Proxy({}, { get: () => async () => {} }) },
  };
});
await page.goto(page_url);
await page.waitForTimeout(300);
await page.evaluate(() => localStorage.clear());
const long = { kind: 'alfred', id: 'j13', text: 'Alfred asks (j13, sport feeds): ' + 'The morning-live check failed only on external 503s. '.repeat(30) + 'How do you want to proceed?' };
const short = { kind: 'alfred', id: 'j7', text: 'Alfred asks (j7, add a to-do tool): SQLite or a JSON file?' };
const history = (pending) => page.evaluate((pending) => window.__emit('jarvis-frame', { type: 'history', lines: [], latestSeq: 0, reset: false, pending }), pending);

await history([long, short]);
assert.equal(await page.locator('#waiting .wait').count(), 2);
assert.ok(await page.$eval('#waiting .wait-text', (el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto'), 'long text scrolls');
assert.equal(await page.isVisible('#waiting-btn'), false);
if (shots) await page.screenshot({ path: `${shots}/orb-waiting-cards.png` });

await page.locator('#waiting .wait-close').first().click();
assert.equal(await page.locator('#waiting .wait').count(), 1, 'closed one');
assert.equal(await page.textContent('#waiting-btn'), 'Waiting 1');
await history([long, short]);
assert.equal(await page.locator('#waiting .wait').count(), 1, 'stays closed after a resync');
if (shots) await page.screenshot({ path: `${shots}/orb-waiting-tab.png` });

await page.click('#waiting-btn');
assert.equal(await page.locator('#waiting .wait').count(), 2, 'Waiting tab brings it back');
assert.equal(await page.isVisible('#waiting-btn'), false);

await page.locator('#waiting .wait-reply').last().click();
assert.match(await page.inputValue('#chat-input'), /^About Alfred's j7: /);

assert.deepEqual(errors, []);
await browser.close();
console.log('orb waiting cards: ok');
