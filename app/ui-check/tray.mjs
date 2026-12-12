// Checks the artefact tray (tray.js) on the phone page and the PC orb (docked in the full view,
// pulled out beside the orb in the normal view), in a
// headless Chromium with a Tauri stand-in that records the commands the page sends.
// Run from the repo root: node app/ui-check/tray.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const shots = process.argv[2];
const browser = await chromium.launch();
const T = Date.now();
const C1 = 'c-20261211-aaaa1111', C2 = 'c-20261210-bbbb2222', C3 = 'c-20261211-cccc3333';

const trayFrame = (conv, artifacts, conversations) => ({ v: 1, type: 'tray', conversation: conv, artifacts, conversations });
const art = (id, title, kind, version, extra = {}) => ({
  artifactId: id, title, type: kind === 'document' ? 'markdown' : kind === 'picture' ? 'svg' : kind === 'diagram' ? 'mermaid' : 'react',
  kind, version, versions: version, created: T - 3_600_000 + Number(id.slice(-1) || 0) * 60_000, updated: T, ...extra,
});
const hernia = trayFrame({ id: C1, title: 'Hernia case report', created: T - 7_200_000 }, [
  art('art-a1', 'Case timeline', 'diagram', 2),
  art('art-a2', 'Case report draft', 'document', 3),
  art('art-a3', 'Journal shortlist', 'document', 1, { parentId: 'art-a2' }),
  art('art-a4', 'Donor hernia figure', 'picture', 1),
  art('art-a5', 'First figure sketch', 'app', 1, { deletedAt: T - 600_000 }),
], [
  { id: C2, title: 'Morning room tiles', created: T - 90_000_000, updated: T - 86_000_000, count: 1 },
]);

async function page(file, viewport, scheme, mode = 'max') {
  const p = await browser.newPage({ viewport, colorScheme: scheme });
  const errors = [];
  p.on('pageerror', (e) => { if (!/convertFileSrc/.test(String(e))) errors.push(String(e)); });
  await p.addInitScript((mode) => {
    const listeners = {};
    const calls = (window.__calls = []);
    const state = { mode, sideTray: null, alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0,
      windows: [{ windowId: 'w-open1', title: 'Case timeline', artifactId: 'art-a1' }],
      chat: { dock: 'right', sideSize: 420, bottomSize: 300, state: 'open' } };
    window.__emit = (n, payload) => (listeners[n] || []).forEach((f) => f({ payload }));
    window.__TAURI__ = {
      core: { invoke: async (cmd, args) => { calls.push({ cmd, args }); if (cmd === 'orb_side_tray') { state.sideTray = args.open ? 'left' : null; return state.sideTray; } return cmd === 'orb_state' ? { ...state } : null; }, convertFileSrc: (s) => s },
      event: { listen: async (n, f) => { (listeners[n] ||= []).push(f); return () => {}; } },
      window: { getCurrentWindow: () => new Proxy({}, { get: () => async () => {} }) },
    };
  }, mode);
  await p.goto(pathToFileURL(path.resolve(`app/ui/${file}`)).href);
  await p.waitForTimeout(300);
  await p.evaluate(() => { localStorage.clear(); window.__emit('jarvis-status', 'online'); const s = document.getElementById('setup'); if (s) s.hidden = true; });
  const calls = (cmd) => p.evaluate((cmd) => window.__calls.filter((c) => c.cmd === cmd).map((c) => c.args), cmd);
  const emit = (frame) => p.evaluate((f) => window.__emit('jarvis-frame', f), frame);
  const history = (conversationId, lines, reset = false) => emit({ v: 1, type: 'history', reset, pending: [], latestSeq: 10, conversationId,
    lines: lines.map(([who, text], i) => ({ seq: i + 1, id: `r${i >> 1}:${who}`, who, text, at: T - 60_000 * (lines.length - i), device: 'x' })) });
  return { p, errors, calls, emit, history };
}

for (const [file, viewport, label] of [['phone.html', { width: 412, height: 892 }, 'phone']]) {
  const { p, errors, calls, emit, history } = await page(file, viewport, 'dark');
  await history(C1, [['me', 'We have consent. Right lobe, open, hernia at three months.'], ['dan', 'Then I have enough, sir.']]);
  await emit(hernia);
  await p.waitForTimeout(100);
  assert.equal(await p.textContent('#conv-title b'), 'Hernia case report', `${label}: title shows`);
  assert.equal(await p.textContent('#tray-count'), '4', `${label}: badge counts live artefacts`);
  assert.equal(await p.locator('.tray').isVisible(), false, `${label}: closed at first`);
  if (shots) await p.screenshot({ path: `${shots}/${label}-chat.png` });

  // Open: this conversation's artefacts, child nested, deleted folded, earlier conversations, one New button.
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  assert.ok(await p.locator('.tray').isVisible(), `${label}: opens`);
  const rows = await p.$$eval('.tray .art-row', (rs) => rs.map((r) => [r.querySelector('.ti').textContent, r.classList.contains('child'), r.querySelector('.ver')?.textContent ?? null]));
  assert.deepEqual(rows, [['Case timeline', false, 'v2'], ['Case report draft', false, 'v3'], ['Journal shortlist', true, 'v1'], ['Donor hernia figure', false, 'v1']], `${label}: rows`);
  assert.match(await p.textContent('.deleted-toggle'), /Deleted by you \(1\)/);
  assert.deepEqual(await p.$$eval('.conv-row .ti', (e) => e.map((x) => x.textContent)), ['Morning room tiles']);
  assert.equal(await p.locator('.new-conv').count(), 1);
  if (shots) await p.screenshot({ path: `${shots}/${label}-tray.png` });

  // Deleted: shown on request, with Restore.
  await p.click('.deleted-toggle');
  assert.equal(await p.locator('.art-row.gone').count(), 1);
  await p.click('.art-row.gone .restore');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'restore', artifactId: 'art-a5' });
  if (shots) await p.screenshot({ path: `${shots}/${label}-deleted.png` });

  // Delete from the row's menu (right-click on the PC; long-press on the phone does the same).
  await p.click('.art-row[data-id="art-a4"]', { button: 'right' });
  assert.ok(await p.locator('.row-menu').isVisible());
  if (shots) await p.screenshot({ path: `${shots}/${label}-menu.png` });
  await p.click('.row-menu .del');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'delete', artifactId: 'art-a4' });

  // Tap an artefact: the tray closes and the server is asked to show it on this device.
  await p.click('.art-row[data-id="art-a1"]');
  await p.waitForTimeout(260);
  assert.equal(await p.locator('.tray').isVisible(), false, `${label}: closes on open`);
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'show', artifactId: 'art-a1' });

  // Rename by tapping the title.
  await p.click('#conv-title');
  await p.fill('#conv-title input', 'Donor hernia paper');
  await p.press('#conv-title input', 'Enter');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'rename', conversationId: C1, title: 'Donor hernia paper' });

  // New conversation: no question; the server answers with an empty tray in a new conversation.
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  await p.click('.new-conv');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'new' });
  await emit(trayFrame({ id: C3, title: 'New conversation', created: T }, [], [
    { id: C1, title: 'Donor hernia paper', created: T - 7_200_000, updated: T - 60_000, count: 4 },
    { id: C2, title: 'Morning room tiles', created: T - 90_000_000, updated: T - 86_000_000, count: 1 },
  ]));
  await p.waitForTimeout(100);
  assert.equal(await p.locator('#log li, #log .msg').count(), 0, `${label}: the chat is cleared`);
  assert.deepEqual((await calls('chat_history')).at(-1), { conversationId: C3 }, `${label}: asks for the new conversation`);
  assert.equal(await p.locator('#tray-count').isVisible(), false);
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  assert.match(await p.textContent('.empty-tray'), /Nothing made in this conversation yet/);
  if (shots) await p.screenshot({ path: `${shots}/${label}-new.png` });

  // Reopen the earlier one: its lines and tray come back.
  await p.click('.conv-row >> nth=0');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'open', conversationId: C1 });
  await emit(hernia);
  await history(C1, [['me', 'We have consent. Right lobe, open, hernia at three months.'], ['dan', 'Then I have enough, sir.']], true);
  await p.waitForTimeout(100);
  assert.equal(await p.locator('#log .msg').count(), 2, `${label}: messages back`);

  // Twenty artefacts: drawn at once, the list scrolls.
  const many = trayFrame({ id: C1, title: 'Big one', created: T }, Array.from({ length: 20 }, (_, i) => art(`art-m${String(i).padStart(2, '0')}`, `Artefact ${i + 1}`, 'document', 1 + (i % 4))), []);
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  const ms = await p.evaluate((f) => { const t0 = performance.now(); window.__emit('jarvis-frame', f); return performance.now() - t0; }, many);
  assert.equal(await p.locator('.tray .art-row').count(), 20);
  assert.ok(ms < 1000, `${label}: 20 drawn in ${ms.toFixed(1)} ms`);
  assert.ok(await p.$eval('.tray-body', (b) => b.scrollHeight > b.clientHeight && getComputedStyle(b).overflowY === 'auto'), `${label}: scrolls`);
  console.log(`${label}: 20 artefacts drawn in ${ms.toFixed(1)} ms`);

  // Backdrop tap and Esc close it.
  await p.keyboard.press('Escape');
  await p.waitForTimeout(260);
  assert.equal(await p.locator('.tray').isVisible(), false);
  assert.deepEqual(errors, [], `${label}: no page errors`);
  await p.close();
}


// The PC, full view: docked at the right edge, open; folding leaves a rail; it never covers the chat.
{
  const label = 'pc';
  const { p, errors, calls, emit, history } = await page('orb.html', { width: 1280, height: 800 }, 'dark');
  await history(C1, [['me', 'We have consent. Right lobe, open, hernia at three months.'], ['dan', 'Then I have enough, sir.']]);
  await emit(hernia);
  await p.waitForTimeout(300);
  assert.equal(await p.textContent('#conv-title b'), 'Hernia case report', 'pc: title shows');
  assert.ok(await p.locator('.tray.dock').isVisible(), 'pc: docked and open in the full view');
  assert.equal(await p.locator('.tray-backdrop').isVisible(), false, 'pc: no backdrop when docked');
  const t = await p.locator('.tray').boundingBox();
  const b = await p.locator('#body').boundingBox();
  assert.ok(Math.abs(t.x + t.width - 1280) < 2, 'pc: at the right edge');
  assert.ok(b.x + b.width <= t.x + 1, 'pc: the orb and chat sit beside it, not under it');
  const rows = await p.$$eval('.tray .art-row', (rs) => rs.map((r) => [r.querySelector('.ti').textContent, r.classList.contains('child')]));
  assert.deepEqual(rows, [['Case timeline', false], ['Case report draft', false], ['Journal shortlist', true], ['Donor hernia figure', false]]);
  if (shots) await p.screenshot({ path: `${shots}/pc-docked.png` });

  // Opening an artefact leaves the docked tray open.
  await p.click('.art-row[data-id="art-a1"]');
  await p.waitForTimeout(100);
  assert.ok(await p.locator('.tray').isVisible(), 'pc: stays open after opening an artefact');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'show', artifactId: 'art-a1' });
  assert.deepEqual((await calls('orb_focus_window')).at(-1), { windowId: 'w-open1' }, 'pc: an open window comes forward');

  // Delete from the right-click menu; restore from "Deleted by you".
  await p.click('.art-row[data-id="art-a4"]', { button: 'right' });
  await p.click('.row-menu .del');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'delete', artifactId: 'art-a4' });
  await p.click('.deleted-toggle');
  await p.click('.art-row.gone .restore');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'restore', artifactId: 'art-a5' });

  // Rename by clicking the chat's title.
  await p.click('#conv-title');
  await p.fill('#conv-title input', 'Donor hernia paper');
  await p.press('#conv-title input', 'Enter');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'rename', conversationId: C1, title: 'Donor hernia paper' });

  // Fold: a rail with the count; the chat takes the room; remembered.
  await p.click('.tray-head .x');
  await p.waitForTimeout(260);
  assert.equal(await p.locator('.tray').isVisible(), false, 'pc: folded');
  assert.ok(await p.locator('.tray-rail').isVisible(), 'pc: rail shows');
  assert.equal(await p.textContent('.tray-rail .badge'), '4');
  assert.equal(await p.evaluate(() => localStorage.getItem('dan.trayDock')), 'folded');
  const b2 = await p.locator('#body').boundingBox();
  assert.ok(b2.x + b2.width > 1220, 'pc: the chat widens when folded');
  if (shots) await p.screenshot({ path: `${shots}/pc-folded.png` });
  await p.keyboard.press('Control+b');
  await p.waitForTimeout(260);
  assert.ok(await p.locator('.tray').isVisible(), 'pc: Ctrl+B opens it again');
  assert.equal(await p.evaluate(() => localStorage.getItem('dan.trayDock')), 'open');

  // New conversation: the tray stays open and empties.
  await p.click('.new-conv');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'new' });
  await emit(trayFrame({ id: C3, title: 'New conversation', created: T }, [], [
    { id: C1, title: 'Donor hernia paper', created: T - 7_200_000, updated: T - 60_000, count: 4 },
  ]));
  await p.waitForTimeout(100);
  assert.equal(await p.locator('#log .msg').count(), 0, 'pc: the chat is cleared');
  assert.deepEqual((await calls('chat_history')).at(-1), { conversationId: C3 });
  assert.match(await p.textContent('.empty-tray'), /Nothing made in this conversation yet/);
  await p.click('.conv-row >> nth=0');
  assert.deepEqual((await calls('tray_action')).at(-1), { action: 'open', conversationId: C1 });

  // Twenty artefacts: drawn at once, the list scrolls.
  const many = trayFrame({ id: C1, title: 'Big one', created: T }, Array.from({ length: 20 }, (_, i) => art(`art-m${String(i).padStart(2, '0')}`, `Artefact ${i + 1}`, 'document', 1 + (i % 4))), []);
  const ms = await p.evaluate((f) => { const t0 = performance.now(); window.__emit('jarvis-frame', f); return performance.now() - t0; }, many);
  assert.equal(await p.locator('.tray .art-row').count(), 20);
  assert.ok(ms < 1000);
  assert.ok(await p.$eval('.tray-body', (b) => b.scrollHeight > b.clientHeight && getComputedStyle(b).overflowY === 'auto'), 'pc: scrolls');
  console.log(`pc: 20 artefacts drawn in ${ms.toFixed(1)} ms`);
  assert.deepEqual(errors, [], 'pc: no page errors');
  await p.close();
}

// The PC, normal view: the button under the gear pulls the tray out beside the orb.
{
  const { p, errors, calls, emit } = await page('orb.html', { width: 300, height: 440 }, 'dark', 'normal');
  await emit(hernia);
  await p.waitForTimeout(200);
  assert.ok(await p.locator('#orb-tray-btn').isVisible(), 'normal: tray button');
  assert.equal(await p.textContent('#orb-tray-count'), '4');
  assert.equal(await p.locator('.tray').isVisible(), false);
  if (shots) await p.screenshot({ path: `${shots}/pc-normal.png` });
  await p.click('#orb-tray-btn');
  await p.setViewportSize({ width: 640, height: 440 }); // what Rust does: 340 px wider, to the left
  await p.waitForTimeout(300);
  assert.deepEqual((await calls('orb_side_tray'))[0], { open: true }, 'normal: asks Rust to widen the window');
  assert.ok(await p.locator('.tray.side').isVisible(), 'normal: pulled out');
  const t = await p.locator('.tray').boundingBox();
  const orb = await p.locator('#orb').boundingBox();
  assert.ok(t.x < 1 && t.width === 340, 'normal: on the left');
  assert.ok(Math.abs(orb.x - (340 + 75)) < 2, 'normal: the orb keeps its place in the old 300 px');
  if (shots) await p.screenshot({ path: `${shots}/pc-normal-open.png` });
  await p.click('.art-row[data-id="art-a2"]');
  assert.ok(await p.locator('.tray').isVisible(), 'normal: stays out after opening an artefact');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);
  assert.equal(await p.locator('.tray').isVisible(), false, 'normal: Esc pushes it back');
  assert.deepEqual((await calls('orb_side_tray')).at(-1), { open: false }, 'normal: and the window narrows');
  assert.deepEqual(errors, [], 'normal: no page errors');
  await p.close();
}

// The phone: swipe in from the left edge opens it; the light theme keeps the navy drawer.
{
  const { p, emit } = await page('phone.html', { width: 412, height: 892 }, 'light');
  await emit(hernia);
  const cdp = await p.context().newCDPSession(p);
  const touch = async (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  await touch('touchStart', 6, 400); await touch('touchMove', 60, 402); await touch('touchMove', 120, 404); await touch('touchEnd');
  await p.waitForTimeout(260);
  assert.ok(await p.locator('.tray').isVisible(), 'phone: edge swipe opens');
  if (shots) await p.screenshot({ path: `${shots}/phone-light.png` });
  await p.click('.tray-backdrop', { position: { x: 400, y: 400 } });
  await p.waitForTimeout(260);
  assert.equal(await p.locator('.tray').isVisible(), false, 'phone: backdrop closes');
  await p.close();
}

// Which request made each artefact: chips under Dan's reply, a "from" line in the tray that
// scrolls the chat back (phone: the tray closes; PC normal view: the full view opens first).
const linked = trayFrame({ id: C1, title: 'Hernia case report', created: T - 7_200_000 }, [
  art('art-a1', 'Case timeline', 'diagram', 2, { requestId: 'r0', request: 'We have consent. Right lobe, open, hernia at three months.', updatedBy: ['r1'] }),
  art('art-a2', 'Case report draft', 'document', 1, { requestId: 'r1', request: 'Write it up.' }),
  art('art-a3', 'Gone one', 'document', 1, { requestId: 'r1', deletedAt: T }),
  art('art-a4', 'Helper figure', 'picture', 1),
], []);
const chat2 = [['me', 'We have consent. Right lobe, open, hernia at three months.'], ['dan', 'Then I have enough, sir.'], ['me', 'Write it up.'], ['dan', 'Drafted, sir.']];
for (const [file, viewport, label, mode] of [['phone.html', { width: 412, height: 892 }, 'phone', 'max'], ['orb.html', { width: 300, height: 440 }, 'pc-normal', 'normal']]) {
  const { p, errors, calls, emit, history } = await page(file, viewport, 'dark', mode);
  await history(C1, chat2);
  await emit(linked);
  await p.waitForTimeout(150);
  const chips = await p.$$eval('.msg', (ls) => ls.map((li) => [...li.querySelectorAll('.art-chip')].map((c) => `${c.querySelector('.ti').textContent}:${c.querySelector('.st').textContent}`)));
  assert.deepEqual(chips, [[], ['Case timeline:made'], [], ['Case timeline:updated', 'Case report draft:made']], `${label}: a chip per artefact under the reply that made or changed it; deleted and helper ones have none`);
  await p.evaluate(() => window.danTray.decorate());
  assert.equal(await p.locator('.art-chip').count(), 3, `${label}: decorating again adds no duplicates`);
  if (mode === 'max') {
    await p.click('.art-chip[data-id="art-a2"]');
    assert.ok((await calls('tray_action')).some((a) => a.action === 'show' && a.artifactId === 'art-a2'), `${label}: a chip opens its artefact`);
    await p.click('#tray-btn');
  } else {
    await p.click('#orb-tray-btn');
  }
  await p.waitForTimeout(300);
  const froms = await p.$$eval('.tray .art-row', (rs) => rs.map((r) => r.querySelector('.from .q')?.textContent ?? null));
  assert.deepEqual(froms, ['“We have consent. Right lobe, open, hernia at three months.”', '“Write it up.”', null], `${label}: from lines quote the request`);
  await p.click('.art-row[data-id="art-a2"] .from');
  await p.waitForTimeout(400);
  if (mode === 'max') assert.equal(await p.locator('.tray').isVisible(), false, `${label}: jumping closes the drawer`);
  else assert.ok((await calls('orb_set_mode')).some((a) => a.mode === 'max'), `${label}: jumping opens the full view, where the chat is`);
  const lit = await p.$$eval('.msg.art-flash', (ls) => ls.map((li) => li.querySelector('.bubble').textContent));
  assert.deepEqual(lit, ['Write it up.', 'Drafted, sir.'], `${label}: the request and its reply light up`);
  assert.deepEqual(errors, [], `${label}: no page errors`);
  await p.close();
}

// Action chips: what Dan did besides artefacts (a page read, a file saved), live and from history.
for (const [file, viewport, label, mode] of [['phone.html', { width: 412, height: 892 }, 'phone', 'max'], ['orb.html', { width: 1280, height: 800 }, 'pc', 'max']]) {
  const { p, errors, emit } = await page(file, viewport, 'dark', mode);
  const lines = [['me', 'Read the BBC on the floods and save me a summary.'], ['dan', 'Done, sir. The summary is in your Dan folder.'], ['me', 'Write it up.'], ['dan', 'Drafted, sir.']]
    .map(([who, text], i) => ({ seq: i + 1, id: `r${i >> 1}:${who}`, who, text, at: T - 60_000 * (4 - i), device: 'x' }));
  lines[1].actions = [{ kind: 'web', label: 'read bbc.co.uk' }, { kind: 'search', label: 'searched “Assam floods”' }, { kind: 'file', label: 'saved floods-summary.md' }];
  await emit({ v: 1, type: 'history', reset: false, pending: [], latestSeq: 4, conversationId: C1, lines });
  await emit(linked);
  // A reply still running gets its chips live.
  await emit({ v: 1, type: 'actions', requestId: 'r1', actions: [{ kind: 'note', label: 'note: Flood checklist' }, { kind: 'reminder', label: 'reminder: call the council' }] });
  await p.waitForTimeout(150);
  const chips = await p.$$eval('.msg', (ls) => ls.map((li) => [...li.querySelectorAll('.art-chip')].map((c) => `${c.classList.contains('act') ? 'did' : 'made'}:${c.querySelector('.ti').textContent}`)));
  assert.deepEqual(chips, [
    [], ['made:Case timeline', 'did:read bbc.co.uk', 'did:searched “Assam floods”', 'did:saved floods-summary.md'],
    [], ['made:Case timeline', 'made:Case report draft', 'did:note: Flood checklist', 'did:reminder: call the council'],
  ], `${label}: action chips follow the artefact chips under the reply that did them`);
  assert.equal(await p.locator('.art-chip.act').first().evaluate((c) => c.tagName), 'SPAN', `${label}: an action chip is not a button`);
  // Kept with the message: a redraw from this device's copy shows them again.
  const kept = await p.evaluate(() => JSON.stringify(localStorage));
  assert.match(kept, /saved floods-summary\.md/, `${label}: history chips kept on the device`);
  if (shots) await p.screenshot({ path: `${shots}/${label}-actions.png` });
  assert.deepEqual(errors, [], `${label}: no page errors`);
  await p.close();
}

await browser.close();
console.log('tray: ok');
