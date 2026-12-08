// Checks the orb page's reply grip in a headless Chromium with a Tauri stand-in.
// The stand-in plays Rust's part: orb_reply_size resizes the viewport the way the real
// window grows (300 x 440+extra), slowly, so the one-call-at-a-time rule is exercised.
// Run from the repo root: node app/ui-check/orb-reply-grip.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const page_url = pathToFileURL(path.resolve('app/ui/orb.html')).href;
const shots = process.argv[2];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 300, height: 440 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.exposeFunction('__resize', (h) => page.setViewportSize({ width: 300, height: 440 + h }));
await page.addInitScript(() => {
  const calls = (window.__calls = []);
  let inFlight = 0;
  window.__maxInFlight = 0;
  const listeners = {};
  const state = { mode: 'normal', alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [],
    chat: { dock: 'right', sideSize: 380, bottomSize: 300, state: 'open' } };
  window.__emit = (name, payload) => (listeners[name] || []).forEach((f) => f({ payload }));
  window.__state = state;
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'orb_state') return { ...state };
        if (cmd === 'orb_reply_size') {
          inFlight++; window.__maxInFlight = Math.max(window.__maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          state.replyExtra = Math.max(0, Math.min(600, Math.round(args.height)));
          await window.__resize(state.replyExtra);
          inFlight--;
          if (args.done) window.__emit('orb-state', { ...state });
          return null;
        }
        return null;
      },
    },
    event: { listen: async (name, f) => { (listeners[name] ||= []).push(f); return () => {}; } },
    window: { getCurrentWindow: () => new Proxy({}, { get: () => async () => {} }) },
  };
});
await page.goto(page_url);
await page.waitForTimeout(300);
await page.evaluate(() => {
  document.getElementById('app').className = document.getElementById('app').className.replace(/mode-\w+/g, '') + ' mode-normal';
  document.getElementById('reply').textContent = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of a long answer from Dan.`).join('\n');
});

const grip = page.locator('#reply-grip');
assert.ok(await grip.isVisible(), 'grip shows in the normal view');
const maxH = () => page.$eval('#reply', (e) => parseFloat(getComputedStyle(e).maxHeight));
assert.equal(await maxH(), 72);
if (shots) await page.screenshot({ path: `${shots}/grip-0.png` });

// Drag 200 px down in small steps, the way a hand does.
const box = await grip.boundingBox();
const x = box.x + box.width / 2;
let y = box.y + box.height / 2;
await page.mouse.move(x, y);
await page.mouse.down();
for (let i = 0; i < 20; i++) { y += 10; await page.mouse.move(x, y); await page.waitForTimeout(8); }
await page.mouse.up();
await page.waitForTimeout(400);

const sizeCalls = await page.evaluate(() => window.__calls.filter((c) => c.cmd === 'orb_reply_size').map((c) => c.args));
assert.equal(await maxH(), 272, 'reply max-height follows the drag');
assert.equal(await page.evaluate(() => window.__maxInFlight), 1, 'never more than one resize on its way');
assert.ok(sizeCalls.length < 20, `calls are coalesced (${sizeCalls.length})`);
assert.deepEqual(sizeCalls.at(-1), { height: 200, done: true }, 'the last call saves the final height');
assert.equal(sizeCalls.filter((c) => c.done).length, 1, 'saved once, on release');
assert.equal(page.viewportSize().height, 640, 'window grew by the same amount');
const gripBox = await grip.boundingBox();
const boxTop = (await page.locator('#box').boundingBox()).y;
assert.ok(gripBox.y + gripBox.height <= boxTop, 'grip sits above the message box');
assert.ok(Math.abs(gripBox.y - (box.y + 200)) <= 2, `grip followed the pointer (${box.y} -> ${gripBox.y})`);
if (shots) await page.screenshot({ path: `${shots}/grip-200.png` });

// A late echo from Rust while dragging must not pull the grip back.
await page.mouse.move(x, gripBox.y + 6);
await page.mouse.down();
await page.mouse.move(x, gripBox.y + 56);
await page.evaluate(() => window.__emit('orb-state', { ...window.__state, replyExtra: 0 }));
assert.equal(await maxH(), 322, 'stale state ignored mid-drag');
await page.mouse.up();
await page.waitForTimeout(400);

// Double click: back to the shipped size.
const g2 = await grip.boundingBox();
await page.mouse.dblclick(g2.x + g2.width / 2, g2.y + g2.height / 2);
await page.waitForTimeout(400);
assert.equal(await maxH(), 72, 'double click resets');
assert.equal(page.viewportSize().height, 440);

// Saved value comes back on start-up (orb-state from Rust).
await page.evaluate(() => window.__emit('orb-state', { ...window.__state, replyExtra: 150 }));
assert.equal(await maxH(), 222, 'saved height applied from state');

// Other views: no grip.
for (const m of ['mini', 'max']) {
  await page.evaluate((m) => { const a = document.getElementById('app'); a.className = a.className.replace(/mode-\w+/g, '') + ` mode-${m}`; }, m);
  assert.ok(!(await grip.isVisible()), `no grip in ${m}`);
}
// The maximized chat's edge shows its handle.
await page.setViewportSize({ width: 1200, height: 800 });
const handle = await page.evaluate(() => {
  const s = document.querySelector('.chat .splitter');
  if (!s) return null;
  const st = getComputedStyle(s, '::after');
  return { content: st.content, w: st.width, h: st.height };
});
assert.ok(handle && handle.content === '""', `splitter handle drawn (${JSON.stringify(handle)})`);
if (shots) await page.screenshot({ path: `${shots}/max-splitter.png` });

assert.deepEqual(errors, [], 'no page errors');
await browser.close();
console.log('orb reply grip: all checks passed');
