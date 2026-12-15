// Checks the tray's Phase 2 (tray.js): topic chips filter the list, a topic badge on each row,
// the current conversation's topic button, the conversation menu (right-click / long-press / ⋯:
// pin, rename, topic, archive), the Pinned fold on top, the Archive fold at the bottom (asked for
// on open), the topic editor (rename in place, remove, add) and starring an artefact.
// Run from the repo root: node app/ui-check/tray-topics.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const shots = process.argv[2];
const browser = await chromium.launch();
const NOW = Date.now();
const DAY = 86_400_000;
const today = (() => { const d = new Date(NOW); d.setHours(0, 0, 0, 0); return d.getTime(); })();
const C0 = 'c-now-0000';
const TOPICS = ['Work', 'Health', 'Projects', 'Home', 'Research', 'People'];

const conv = (id, title, updated, count, extra = {}) => ({ id, title, created: updated - 60_000, updated, count, ...extra });
const earlier = [
  conv('c-t1', 'Flood summary', today + 3_600_000, 2, { topic: 'Research' }),
  conv('c-t2', 'Clinic rota', today + 1_800_000, 1, { topic: 'Work' }),
  conv('c-y1', 'Blood pressure trend', today - DAY + 3_600_000, 0, { topic: 'Health' }),
  conv('c-w1', 'Garden beds', today - 3 * DAY, 1),
];
const pinned = [conv('c-p1', 'Hernia registry', today - 20 * DAY, 4, { topic: 'Projects', pinned: true })];
const archived = [
  conv('c-x1', 'Old car insurance', today - 120 * DAY, 1, { topic: 'Home', archived: true }),
  conv('c-x2', 'Conference travel', today - 100 * DAY, 0, { topic: 'Work', archived: true }),
];
const art = (id, title, extra = {}) => ({ artifactId: id, title, type: 'markdown', kind: 'document', version: 1, versions: 1, created: NOW - 5000, updated: NOW - 5000, ...extra });
const trayFrame = (extra = {}) => ({
  v: 1, type: 'tray', conversation: { id: C0, title: 'Today', created: NOW - 60_000 }, artifacts: [art('art-a1', 'Ward list', { starred: true }), art('art-a2', 'Shift notes')],
  conversations: earlier, older: [], gapHours: 3, topic: 'Work', topics: TOPICS, pinned, archivedCount: archived.length, ...extra,
});

async function page(file, viewport, mode = 'max') {
  const p = await browser.newPage({ viewport, colorScheme: 'dark', hasTouch: file === 'phone.html' });
  const errors = [];
  p.on('pageerror', (e) => { if (!/convertFileSrc/.test(String(e))) errors.push(String(e)); });
  await p.addInitScript((mode) => {
    const listeners = {};
    const calls = (window.__calls = []);
    const state = { mode, sideTray: null, alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [],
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
  const actions = () => p.evaluate(() => window.__calls.filter((c) => c.cmd === 'tray_action').map((c) => c.args));
  const lastAction = async () => (await actions()).at(-1);
  const emit = (frame) => p.evaluate((f) => window.__emit('jarvis-frame', f), frame);
  const folds = () => p.$$eval('.tray-body .fold', (fs) => fs.map((f) => `${f.querySelector('.l').textContent}:${f.querySelector('.c').textContent}`));
  const convs = () => p.$$eval('.tray-body .conv-row .ti', (e) => e.map((x) => x.textContent));
  return { p, errors, actions, lastAction, emit, folds, convs };
}

// ── The phone: chips, badges, pinned, archive, long-press menu, topic editor ─
{
  const { p, errors, lastAction, emit, folds, convs } = await page('phone.html', { width: 412, height: 892 });
  await emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 0, conversationId: C0, lines: [] });
  await emit(trayFrame());
  await p.click('#tray-btn');
  await p.waitForTimeout(260);

  assert.equal(await p.textContent('.cur-topic'), 'Work', 'phone: the current conversation shows its topic');
  assert.deepEqual(await p.$$eval('.chips.topics .chip', (c) => c.map((x) => x.textContent)), ['All', ...TOPICS, '✎'], 'phone: topic chips');
  const f = await folds();
  assert.equal(f[0], '📌 Pinned:1', 'phone: Pinned heads the list');
  assert.equal(f.at(-1), '🗄 Archive:2', 'phone: Archive at the bottom');
  assert.deepEqual(await convs(), ['Hernia registry', 'Flood summary', 'Clinic rota', 'Blood pressure trend', 'Garden beds'], 'phone: pinned first, then by date; archived hidden');
  assert.equal(await p.textContent('.conv-row[data-conv="c-t1"] .topic'), 'Research', 'phone: a topic badge on the row');
  assert.equal(await p.$$eval('.art-row .star', (s) => s.length), 1, 'phone: the starred artefact is marked');
  if (shots) await p.screenshot({ path: `${shots}/topics-phone-list.png` });

  // A topic chip filters the list (pinned and earlier alike).
  await p.click('.chips.topics .chip[data-topic="Work"]');
  assert.deepEqual(await convs(), ['Clinic rota'], 'phone: Work only');
  await p.click('.chips.topics .chip[data-topic="Projects"]');
  assert.deepEqual(await convs(), ['Hernia registry'], 'phone: Projects only (the pinned one)');
  await p.click('.chips.topics .chip[data-topic=""]');
  assert.equal((await convs()).length, 5, 'phone: All again');

  // The Archive opens on tap and asks the server for its rows.
  await p.click('.fold[data-fold="archive"]');
  assert.deepEqual(await lastAction(), { action: 'archived' }, 'phone: opening the Archive asks for it');
  await emit({ v: 1, type: 'tray.archived', conversations: archived });
  assert.ok((await convs()).includes('Old car insurance'), 'phone: archived rows shown');
  assert.match(await p.textContent('.conv-row[data-conv="c-x1"] .sub'), /archived/, 'phone: marked archived');
  if (shots) await p.screenshot({ path: `${shots}/topics-phone-archive.png` });

  // Long-press a conversation: the menu (pin, rename, topic, archive).
  const row = p.locator('.conv-row[data-conv="c-y1"]');
  const box = await row.boundingBox();
  await p.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: x, clientY: y }));
  }, { x: box.x + 40, y: box.y + box.height / 2 });
  await p.waitForTimeout(560);
  assert.ok(await p.locator('.conv-menu').isVisible(), 'phone: long-press opens the conversation menu');
  assert.equal(await p.textContent('.conv-menu .menu-topics .chip.on'), 'Health', 'phone: its topic is marked');
  if (shots) await p.screenshot({ path: `${shots}/topics-phone-menu.png` });
  await p.click('.conv-menu .menu-topics .chip[data-topic="Home"]');
  assert.deepEqual(await lastAction(), { action: 'topic', conversationId: 'c-y1', topic: 'Home' }, 'phone: retag');
  assert.equal(await p.locator('.conv-menu').count(), 0, 'phone: the menu closes');

  // Pin and archive from the menu (right-click works too).
  await p.click('.conv-row[data-conv="c-w1"]', { button: 'right' });
  await p.click('.conv-menu .pin');
  assert.deepEqual(await lastAction(), { action: 'pin', conversationId: 'c-w1' }, 'phone: pin');
  await p.click('.conv-row[data-conv="c-w1"]', { button: 'right' });
  await p.click('.conv-menu .arch');
  assert.deepEqual(await lastAction(), { action: 'archive', conversationId: 'c-w1' }, 'phone: archive');
  await p.click('.conv-row[data-conv="c-x1"]', { button: 'right' });
  assert.equal(await p.textContent('.conv-menu .arch'), 'Take out of the Archive', 'phone: an archived one can come back');
  await p.click('.conv-menu .arch');
  assert.deepEqual(await lastAction(), { action: 'unarchive', conversationId: 'c-x1' }, 'phone: unarchive');

  // Rename in the row.
  await p.click('.conv-row[data-conv="c-t2"]', { button: 'right' });
  await p.click('.conv-menu .ren');
  await p.fill('.conv-row[data-conv="c-t2"] .conv-rename', 'Clinic rota, January');
  await p.press('.conv-row[data-conv="c-t2"] .conv-rename', 'Enter');
  assert.deepEqual(await lastAction(), { action: 'rename', conversationId: 'c-t2', title: 'Clinic rota, January' }, 'phone: rename');

  // The current conversation's topic button opens its menu (no archive there).
  await p.click('.cur-topic');
  assert.ok(await p.locator('.conv-menu').isVisible(), 'phone: topic menu for this conversation');
  assert.equal(await p.locator('.conv-menu .arch').count(), 0, 'phone: the open conversation is not archived from here');
  await p.click('.conv-menu .menu-topics .chip[data-topic=""]');
  assert.deepEqual(await lastAction(), { action: 'topic', conversationId: C0, topic: '' }, 'phone: clear this topic');

  // The topic editor: rename in place, remove, add, each saved at once.
  await p.click('.chips.topics .chip.edit');
  assert.equal(await p.locator('.te-row').count(), TOPICS.length, 'phone: one line per topic');
  if (shots) await p.screenshot({ path: `${shots}/topics-phone-editor.png` });
  const first = p.locator('.te-name').first();
  await first.fill('Clinic');
  await first.press('Enter');
  assert.deepEqual(await lastAction(), { action: 'topics', topics: ['Clinic', ...TOPICS.slice(1)] }, 'phone: rename a topic in place');
  await emit(trayFrame({ topics: ['Clinic', ...TOPICS.slice(1)] }));
  await p.click('.te-row:nth-child(3) .te-rm');
  assert.deepEqual(await lastAction(), { action: 'topics', topics: ['Clinic', 'Projects', 'Home', 'Research', 'People'] }, 'phone: remove one');
  await p.fill('.te-add', 'Family');
  await p.press('.te-add', 'Enter');
  assert.deepEqual(await lastAction(), { action: 'topics', topics: ['Clinic', ...TOPICS.slice(1), 'Family'] }, 'phone: add one');
  await p.fill('.te-add', 'clinic');
  await p.press('.te-add', 'Enter');
  assert.equal((await lastAction()).topics.length, 7, 'phone: a duplicate is not sent');
  await p.click('.te-done');
  assert.equal(await p.locator('.topic-edit').count(), 0, 'phone: editor closes');

  // Star an artefact from its menu.
  await p.click('.art-row[data-id="art-a2"]', { button: 'right' });
  await p.click('.row-menu button:has-text("Star")');
  assert.deepEqual(await lastAction(), { action: 'star', artifactId: 'art-a2' }, 'phone: star');
  await p.click('.art-row[data-id="art-a1"]', { button: 'right' });
  await p.click('.row-menu button:has-text("Unstar")');
  assert.deepEqual(await lastAction(), { action: 'unstar', artifactId: 'art-a1' }, 'phone: unstar');

  assert.deepEqual(errors, [], 'phone: no page errors');
  await p.close();
}

// ── The PC full view: ⋯ on hover, the starred artefact first in the Artefacts tab ──
{
  const { p, errors, lastAction, emit, convs } = await page('orb.html', { width: 1280, height: 800 });
  await emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 0, conversationId: C0, lines: [] });
  await emit(trayFrame());
  await p.waitForTimeout(300);
  assert.ok(await p.locator('.tray.dock').isVisible(), 'pc: docked');
  assert.equal((await convs())[0], 'Hernia registry', 'pc: pinned first');
  await p.hover('.conv-row[data-conv="c-t1"]');
  await p.click('.conv-row[data-conv="c-t1"] .more');
  assert.ok(await p.locator('.conv-menu').isVisible(), 'pc: ⋯ opens the menu');
  assert.equal((await lastAction())?.action, 'get', 'pc: ⋯ does not open the conversation');
  if (shots) await p.screenshot({ path: `${shots}/topics-pc-menu.png` });
  await p.click('.conv-menu .pin');
  assert.deepEqual(await lastAction(), { action: 'pin', conversationId: 'c-t1' }, 'pc: pin');

  await p.click('.tray-tabs .tab[data-tab="art"]');
  await emit({ v: 1, type: 'tray.found', query: '', counts: { document: 2 }, artifacts: [
    { artifactId: 'art-a1', title: 'Ward list', type: 'markdown', kind: 'document', version: 1, updated: NOW - 9000, starred: true, conversationId: C0, conversationTitle: 'Today' },
    { artifactId: 'art-a2', title: 'Shift notes', type: 'markdown', kind: 'document', version: 1, updated: NOW - 5000, conversationId: C0, conversationTitle: 'Today' },
  ], conversations: [], lines: [] });
  assert.equal(await p.textContent('.art-row.found .star'), '★', 'pc: starred artefact marked in the Artefacts tab');
  await p.click('.art-row.found[data-id="art-a2"]', { button: 'right' });
  await p.click('.row-menu button:has-text("Star")');
  assert.deepEqual(await lastAction(), { action: 'star', artifactId: 'art-a2' }, 'pc: star from the Artefacts tab');
  if (shots) await p.screenshot({ path: `${shots}/topics-pc-artefacts.png` });

  assert.deepEqual(errors, [], 'pc: no page errors');
  await p.close();
}

await browser.close();
console.log('tray-topics: ok');
