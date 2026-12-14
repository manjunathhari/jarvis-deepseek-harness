// Checks Dan's kept notes (relay notes.ts) in the apps: a note in the tray gets a chip under the
// reply that made it, on the phone and the PC orb, and tapping the chip or the tray row asks the
// server to show it on this device; the PC note window has a Copy all button.
// Run from the repo root: node app/ui-check/notes.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const shots = process.argv[2];
const browser = await chromium.launch();
const T = Date.now();
const C1 = 'c-20261214-aaaa1111';
const NOTE = 'note-0123456789ab';
const tray = { v: 1, type: 'tray', conversation: { id: C1, title: 'Prompt for the admin chat', created: T - 600_000 }, conversations: [], artifacts: [
  { artifactId: NOTE, title: 'Admin chat prompt', type: 'note', kind: 'note', version: 1, versions: 1, created: T - 300_000, updated: T - 300_000, requestId: 'r0', request: 'write me the prompt' },
] };

async function stand(p, mode) {
  await p.addInitScript(({ mode, content }) => {
    const listeners = {};
    const calls = (window.__calls = []);
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied.push(t); } } });
    const state = { mode, sideTray: null, alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [],
      chat: { dock: 'right', sideSize: 420, bottomSize: 300, state: 'open' } };
    window.__emit = (n, payload) => (listeners[n] || []).forEach((f) => f({ payload }));
    window.__TAURI__ = {
      core: { invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'window_content') return { kind: 'note', title: 'Admin chat prompt', content };
        if (cmd === 'orb_side_tray') return 'left';
        return cmd === 'orb_state' ? { ...state } : null;
      }, convertFileSrc: (s) => s },
      event: { listen: async (n, f) => { (listeners[n] ||= []).push(f); return () => {}; } },
      window: { getCurrentWindow: () => new Proxy({}, { get: () => async () => {} }) },
    };
  }, { mode, content: 'Paste this into the admin chat:\n\nReview PR 188 (notes kept).' });
}

for (const [file, viewport, label, mode] of [['phone.html', { width: 412, height: 892 }, 'phone', 'max'], ['orb.html', { width: 1280, height: 860 }, 'pc', 'max']]) {
  const p = await browser.newPage({ viewport, colorScheme: 'dark' });
  const errors = [];
  p.on('pageerror', (e) => { if (!/convertFileSrc/.test(String(e))) errors.push(String(e)); });
  await stand(p, mode);
  await p.goto(pathToFileURL(path.resolve(`app/ui/${file}`)).href);
  await p.waitForTimeout(300);
  await p.evaluate(() => { localStorage.clear(); window.__emit('jarvis-status', 'online'); const s = document.getElementById('setup'); if (s) s.hidden = true; });
  // The phone wrote this; the PC shows the same lines (shared chat).
  await p.evaluate(({ T, C1 }) => window.__emit('jarvis-frame', { v: 1, type: 'history', reset: false, pending: [], latestSeq: 2, conversationId: C1,
    lines: [{ seq: 1, id: 'r0:me', who: 'me', text: 'write me the prompt', at: T - 320_000, device: 'phone' },
      { seq: 2, id: 'r0:dan', who: 'dan', text: 'It is in a note, sir.', at: T - 300_000, device: 'phone' }] }), { T, C1 });
  await p.evaluate((f) => window.__emit('jarvis-frame', f), tray);
  await p.waitForTimeout(200);
  const chip = p.locator(`.art-chip[data-id="${NOTE}"]`);
  assert.equal(await chip.count(), 1, `${label}: the note has a chip under the reply`);
  assert.match(await chip.textContent(), /📝Admin chat prompt/);
  if (shots) await p.screenshot({ path: `${shots}/${label}-note-chip.png` });
  await chip.click();
  await p.waitForTimeout(200);
  const asked = await p.evaluate(() => window.__calls.filter((c) => c.cmd === 'tray_action').map((c) => c.args));
  assert.deepEqual(asked.at(-1), { action: 'show', artifactId: NOTE }, `${label}: the chip asks the server to show it here`);
  assert.deepEqual(errors, [], `${label}: no page errors`);
  console.log(`PASS ${label}: note chip opens the kept note`);
  await p.close();
}

// The PC note window: Copy all copies the whole note.
{
  const p = await browser.newPage({ viewport: { width: 520, height: 360 }, colorScheme: 'dark' });
  const errors = [];
  p.on('pageerror', (e) => errors.push(String(e)));
  await stand(p, 'max');
  await p.goto(pathToFileURL(path.resolve('app/ui/note.html')).href);
  await p.waitForTimeout(300);
  assert.ok(await p.locator('#copy').isVisible(), 'the note window has a Copy button');
  if (shots) await p.screenshot({ path: `${shots}/pc-note-window.png` });
  await p.click('#copy');
  await p.waitForTimeout(100);
  assert.deepEqual(await p.evaluate(() => window.__copied), ['Paste this into the admin chat:\n\nReview PR 188 (notes kept).']);
  assert.equal(await p.getAttribute('#copy', 'title'), 'Copied');
  if (shots) await p.screenshot({ path: `${shots}/pc-note-copied.png` });
  assert.deepEqual(errors, []);
  console.log('PASS pc: the note window copies the whole note');
  await p.close();
}
await browser.close();
