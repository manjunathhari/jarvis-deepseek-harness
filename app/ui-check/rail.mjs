// Checks the quick-access rail (rail.js, docs/quick-rail.md) on the phone page and the PC orb's
// full view, in a headless Chromium with a Tauri stand-in that records the commands the page sends.
// Run from the repo root: node app/ui-check/rail.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const shots = process.argv[2];
const browser = await chromium.launch();
const BOARD = 'https://jarvis-brain.tail1234.ts.net/jarvis-sightglass/';
const railFrame = (over = {}) => ({ v: 1, type: 'rail', board: BOARD, errors: true, errorClasses: ['a1b2c3d4e5f6', '0123456789ab'], jeeves: { undecided: 3, brief: true }, ...over });
const C1 = 'c-20261212-aaaa1111';
const T = Date.now();

async function page(file, viewport, mode = 'max', ctx = null) {
  const context = ctx ?? await browser.newContext({ viewport, colorScheme: 'dark' });
  const p = await context.newPage();
  const errors = [];
  p.on('pageerror', (e) => { if (!/convertFileSrc/.test(String(e))) errors.push(String(e)); });
  await p.addInitScript((mode) => {
    const listeners = {};
    const calls = (window.__calls = []);
    window.__railEvents = [];
    document.addEventListener('dan-rail', (e) => window.__railEvents.push(e.detail.panel));
    const state = { mode, sideTray: null, alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [],
      chat: { dock: 'right', sideSize: 420, bottomSize: 300, state: 'open' } };
    window.__emit = (n, payload) => (listeners[n] || []).forEach((f) => f({ payload }));
    window.__TAURI__ = {
      core: { invoke: async (cmd, args) => { calls.push({ cmd, args }); if (cmd === 'rail_open' && window.__failRail) throw new Error("The Errors panel isn't being served right now."); if (cmd === 'orb_side_tray') return null; return cmd === 'orb_state' ? { ...state } : null; }, convertFileSrc: (s) => s },
      event: { listen: async (n, f) => { (listeners[n] ||= []).push(f); return () => {}; } },
      window: { getCurrentWindow: () => new Proxy({}, { get: () => async () => {} }) },
    };
  }, mode);
  await p.goto(pathToFileURL(path.resolve(`app/ui/${file}`)).href);
  await p.waitForTimeout(300);
  await p.evaluate(() => { window.__emit('jarvis-status', 'online'); const s = document.getElementById('setup'); if (s) s.hidden = true; });
  const calls = (cmd) => p.evaluate((cmd) => window.__calls.filter((c) => !cmd || c.cmd === cmd).map((c) => (cmd ? c.args : c.cmd)), cmd);
  const emit = (frame) => p.evaluate((f) => window.__emit('jarvis-frame', f), frame);
  const history = (lines) => emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 10, conversationId: C1,
    lines: lines.map(([who, text], i) => ({ seq: i + 1, id: `r${i >> 1}:${who}`, who, text, at: T - 60_000 * (lines.length - i), device: 'x' })) });
  const box = (sel) => p.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; });
  const shown = (sel) => p.$eval(sel, (e) => !e.hidden && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden');
  const btn = (id) => `.rail-btn[data-id="${id}"]`;
  const badge = (id) => p.$eval(`${btn(id)} .rail-badge`, (b) => (b.hidden ? null : b.textContent));
  const pressed = () => p.$$eval('.rail-btn', (bs) => bs.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.id));
  const visibleButtons = () => p.$$eval('.rail-btn', (bs) => bs.filter((b) => !b.hidden).map((b) => b.dataset.id));
  const after = async (fn) => { const n = (await p.evaluate(() => window.__calls.length)); await fn(); await p.waitForTimeout(60); return p.evaluate((n) => window.__calls.slice(n), n); };
  return { p, context, errors, calls, emit, history, box, shown, btn, badge, pressed, visibleButtons, after };
}

/** The rail sits under the header, above the composer, inside the right edge. */
async function noOverlap(t, label, topSel, bottomSel) {
  if (!(await t.shown('.rail'))) return 'hidden';
  const r = await t.box('.rail'), top = await t.box(topSel), bottom = await t.box(bottomSel);
  assert.ok(r.top >= top.bottom, `${label}: rail under the header (${r.top} >= ${top.bottom})`);
  assert.ok(r.bottom <= bottom.top, `${label}: rail above the composer (${r.bottom} <= ${bottom.top})`);
  return r;
}


/** The admin monitor (docs/admin-monitor.md): shield states, chip, job card, open answer. */
const adminJob = (over = {}) => ({ id: 'aj-mj3k-1', state: 'working', title: 'Wake test', wokenAt: Date.now() - 102_000, startedAt: Date.now() - 100_000, steps: 14, lastTool: 'documents_find', waiting: 0, ...over });
async function adminChecks(t, label, shots, opener) {
  const { p, emit, badge, btn, pressed, after, shown } = t;
  // Idle: grey shield, no chip; the card says there is no job yet.
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.state), 'idle', `${label}: idle shield`);
  assert.equal(await shown('.rail-chip'), false, `${label}: no chip while idle`);
  // Woken: blue, chip with the title, badge 1.
  await emit(railFrame({ admin: adminJob({ state: 'woken', startedAt: undefined, steps: 0, lastTool: undefined, wokenAt: Date.now() - 3_000 }) }));
  await p.waitForTimeout(60);
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.state), 'woken');
  assert.equal(await p.textContent('.rail-chip'), '⛨ Admin woken · Wake test', `${label}: woken chip`);
  assert.equal(await badge('admin'), '1');
  // Working: amber, live time and steps, +1 waiting.
  await emit(railFrame({ admin: adminJob({ waiting: 1 }) }));
  await p.waitForTimeout(60);
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.state), 'working');
  assert.match(await p.textContent('.rail-chip'), /^⛨ Admin working · 1:4\d · 14 steps · \+1 waiting$/, `${label}: working chip`);
  assert.equal(await badge('admin'), '1', `${label}: one waiting`);
  await opener(btn('admin'));
  await p.waitForTimeout(80);
  assert.deepEqual(await pressed(), ['admin']);
  const card = await p.textContent('.rail-sheet');
  assert.match(card, /Admin job/);
  assert.match(card, /Wake test · approved/);
  assert.match(card, /Woken · \d\d:\d\d:\d\d · by an approved request/);
  assert.match(card, /Working · 1:4\d · 14 steps · last: documents_find/);
  assert.match(card, /Answer · not yet/);
  assert.match(card, /1 more approved request waits/);
  assert.ok(!/Open answer/.test(card), `${label}: no answer to open yet`);
  if (shots) await p.screenshot({ path: `${shots}/${label}-admin-working.png` });
  let sent = await after(() => p.click('.rail-sheet [data-act="chat"]'));
  assert.deepEqual(sent, [{ cmd: 'open_admin', args: undefined }], `${label}: Open the admin chat opens the admin screen`);
  // Answered: green, ✓ until the card is opened, Open answer asks the server.
  await emit(railFrame({ admin: adminJob({ state: 'answered', endedAt: Date.now(), answer: '2026-12-15-wake-test.md' }) }));
  await p.waitForTimeout(60);
  const done = await p.textContent('.rail-sheet');
  assert.match(done, /Answer · 2026-12-15-wake-test.md/);
  assert.match(done, /Ran · 1:40 · 14 steps/);
  assert.equal(await p.textContent('.rail-chip'), '✓ Admin answered · 1:40');
  if (shots) await p.screenshot({ path: `${shots}/${label}-admin-answered.png` });
  sent = await after(() => p.click('.rail-sheet [data-act="answer"]'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin' } }], `${label}: Open answer asks the server`);
  sent = await after(() => p.click('.rail-sheet .rail-copy[data-act="request"]'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin', job: 'aj-mj3k-1', open: 'request' } }], `${label}: Open request asks the server for this job's request`);
  // Seen: the shield settles to grey with a green dot (no ✓).
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.state), 'settled', `${label}: seen, settled`);
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.last), 'answered');
  assert.equal(await badge('admin'), null);
  await p.click('.rail-sheet-x');
  await p.waitForTimeout(40);
  // Failed, not yet opened: red, ! on the button, chip until opened.
  await emit(railFrame({ admin: adminJob({ id: 'aj-mj3k-2', state: 'failed', endedAt: Date.now(), reason: 'the run ended in an error: directory does not exist' }) }));
  await p.waitForTimeout(60);
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.state), 'failed');
  assert.equal(await badge('admin'), '!');
  assert.equal(await p.textContent('.rail-chip'), '! Admin run failed');
  await p.click('.rail-chip');
  await p.waitForTimeout(80);
  assert.match(await p.textContent('.rail-sheet'), /Failed · the run ended in an error: directory does not exist/);
  if (shots) await p.screenshot({ path: `${shots}/${label}-admin-failed.png` });
  assert.equal(await badge('admin'), null, `${label}: opened, the ! goes`);
  assert.equal(await shown('.rail-chip'), false, `${label}: opened, the chip goes`);
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.last), 'failed', `${label}: settled with a red dot`);
  await p.click('.rail-sheet-x');
  await p.waitForTimeout(40);
  // Not opened, but 15 minutes on: settled too.
  await emit(railFrame({ admin: adminJob({ id: 'aj-mj3k-3', state: 'answered', wokenAt: Date.now() - 17 * 60_000, startedAt: Date.now() - 17 * 60_000, endedAt: Date.now() - 16 * 60_000, answer: 'old.md', kept: 23 }) }));
  await p.waitForTimeout(60);
  assert.equal(await p.$eval(btn('admin'), (b) => b.dataset.state), 'settled', `${label}: 15 minutes on, settled`);
  assert.equal(await badge('admin'), null, `${label}: no ✓ once settled`);
  if (shots) await p.screenshot({ path: `${shots}/${label}-admin-settled.png`, clip: await railClip(t) });
  // The Jobs tab: a tab, a search box, filters, the 6 newest by day; a row opens in place.
  await opener(btn('admin'));
  await p.waitForTimeout(80);
  assert.match(await p.textContent('.rail-sheet .rail-tabs'), /Now\s*Jobs · 23/);
  sent = await after(() => p.click('.rail-tab[data-tab="jobs"]'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin', list: true, limit: 6 } }], `${label}: the Jobs tab asks for the 6 newest`);
  await emit(jobsFrame(''));
  await p.waitForTimeout(60);
  const list = await p.textContent('.rail-jobs');
  assert.match(list, /Today/);
  assert.match(list, /Yesterday/);
  assert.match(list, /Review PR 212 \(phone apps phase 3\)/);
  assert.match(list, /Wake test 2.*failed: no run started/);
  assert.match(list, /Show all 23 jobs/);
  assert.equal(await p.$$eval('.rail-job', (r) => r.length), 6);
  await p.click('.rail-job[data-job="aj-k1-1"]');
  await p.waitForTimeout(40);
  sent = await after(() => p.click('.rail-job.open [data-act="answer"]'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin', job: 'aj-k1-1', open: 'answer' } }], `${label}: a kept job's answer`);
  sent = await after(() => p.click('.rail-job.open [data-act="request"]'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin', job: 'aj-k1-1', open: 'request' } }], `${label}: a kept job's request`);
  // A rail frame while the Jobs tab is open keeps the search box (no rebuild).
  await p.fill('.rail-search', 'disk');
  await p.waitForTimeout(350);
  assert.deepEqual((await t.calls('rail_open')).at(-1), { panel: 'admin', list: true, limit: 6, query: 'disk' }, `${label}: search asks the server`);
  await emit(railFrame({ admin: adminJob({ id: 'aj-mj3k-3', state: 'answered', endedAt: Date.now() - 16 * 60_000, answer: 'old.md', kept: 23 }) }));
  await emit(jobsFrame('disk'));
  await p.waitForTimeout(60);
  assert.equal(await p.$eval('.rail-search', (i) => i.value), 'disk');
  assert.match(await p.textContent('.rail-jobs'), /Server disk check/);
  assert.match(await p.textContent('.rail-jobs'), /1 of 23 jobs match "disk"/);
  if (shots) await p.screenshot({ path: `${shots}/${label}-admin-jobs-search.png` });
  await p.fill('.rail-search', '');
  await p.waitForTimeout(350);
  await emit(jobsFrame(''));
  await p.waitForTimeout(60);
  assert.equal(await p.$eval('.rail-job.open', (r) => r.dataset.job), 'aj-k1-1', `${label}: the open row stays open`);
  assert.equal(await shown('.rail-chip'), false, `${label}: no chip for a job that ended long ago`);
  if (shots) await p.screenshot({ path: `${shots}/${label}-admin-jobs.png` });
  sent = await after(() => p.click('.rail-filter[data-filter="failed"]'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin', list: true, limit: 6, filter: 'failed' } }], `${label}: a filter asks the server`);
  await p.click('.rail-filter[data-filter="all"]');
  await emit(jobsFrame(''));
  await p.waitForTimeout(60);
  sent = await after(() => p.click('.rail-more'));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'admin', list: true, limit: 200 } }], `${label}: Show all asks for all`);
  await p.click('.rail-sheet-x');
  await p.waitForTimeout(40);
}

/** A rectangle around the rail, for a small picture of the shield. */
async function railClip(t) {
  const r = await t.box('.rail');
  return { x: Math.max(0, r.left - 40), y: Math.max(0, r.top - 10), width: r.width + 50, height: r.height + 20 };
}

/** The server's answer to the Jobs tab: 23 kept jobs, the 6 newest (or the one about the disk). */
function jobsFrame(query) {
  const now = Date.now(), day = 86_400_000;
  const j = (n, title, ago, over = {}) => ({ id: `aj-k${n}-1`, state: 'answered', title, requests: [`2026-12-16-${n}.md`], wokenAt: now - ago - 400_000, startedAt: now - ago - 412_000 + 12_000, endedAt: now - ago, steps: 31 - n, lastTool: 'documents_find', answer: `answer-${n}.md`, ...over });
  const all = [
    j(1, 'Review PR 212 (phone apps phase 3)', 60_000),
    j(2, 'Server disk check', 2 * 3_600_000),
    j(3, 'Council prompt paths', day + 60_000),
    j(4, 'Schedule tasks read-only check', day + 3_600_000),
    j(5, 'Wake test 2', day + 2 * 3_600_000, { state: 'failed', answer: undefined, reason: 'no run started', steps: 0 }),
    j(6, 'Wake test', day + 3 * 3_600_000),
  ];
  const jobs = query ? all.filter((x) => /disk/i.test(x.title)) : all;
  return { v: 1, type: 'admin.jobs', query, total: 23, matched: query ? 1 : 23, jobs };
}

// ── the phone ──────────────────────────────────────────────────────────────
{
  const t = await page('phone.html', { width: 412, height: 915 });
  const { p, emit, calls, badge, btn, pressed, visibleButtons, after, shown, box } = t;
  await t.history([['me', 'Morning room, and where did the errors go?'], ['dan', 'Both are a tap away now, sir: the buttons on the right.']]);
  await emit(railFrame());
  await p.waitForTimeout(80);

  // Order, names (the visible label is the icon alone), no placeholder slots.
  assert.deepEqual(await p.$$eval('.rail-btn', (bs) => bs.map((b) => [b.dataset.id, b.getAttribute('aria-label').replace(/ \(.*\)$/, ''), b.textContent.replace(/\d+/g, '').trim()])),
    [['morning', 'Morning Room', ''], ['jeeves', 'Jeeves', ''], ['board', 'Board', ''], ['errors', 'Errors', ''], ['admin', 'Admin', '']], 'phone: five buttons in order, icons only');
  const sizes = await p.$$eval('.rail-btn', (bs) => bs.map((b) => [b.offsetWidth, b.offsetHeight]));
  assert.ok(sizes.every(([w, h]) => w >= 44 && w <= 48 && h >= 44 && h <= 48), `phone: 44-48 px targets ${JSON.stringify(sizes)}`);
  const ys = await p.$$eval('.rail-btn', (bs) => bs.map((b) => b.getBoundingClientRect()));
  assert.equal(Math.round(ys[1].top - ys[0].bottom), 8, 'phone: 8 px apart');
  const r = await box('.rail');
  assert.equal(Math.round(412 - r.right), 6, 'phone: 6 px in from the edge');
  assert.equal(await p.$eval(btn('board'), (b) => getComputedStyle(b).backgroundColor), 'rgb(16, 21, 29)', 'phone: rail colour');

  // Badges: Jeeves counts undecided ideas; Errors starts from what is already in the book.
  assert.equal(await badge('jeeves'), '3');
  assert.equal(await badge('errors'), null, 'phone: no badge for classes already there when first seen');
  assert.equal(await badge('morning'), null);
  assert.equal(await badge('board'), null);
  await emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));
  assert.equal(await badge('errors'), '1', 'phone: one new error class');
  await emit(railFrame({ jeeves: { undecided: 0, brief: true }, errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));
  assert.equal(await badge('jeeves'), null, 'phone: no badge at zero');
  await emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));
  await noOverlap(t, 'phone 412x915', '#conv-title', '#chat-box');
  if (shots) await p.screenshot({ path: `${shots}/phone-rail.png` });

  // Morning Room: asks the server to open the room, nothing else; the card comes up, the button
  // is selected and stays the only one visible; tapping it goes back to the chat.
  let sent = await after(() => p.click(btn('morning')));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'morning' } }], 'phone: Morning Room opens the room only');
  await p.evaluate(() => window.__emit('phone-note', { windowId: 'w-room0001', op: 'open', title: 'Morning Room', content: 'Morning Room', kind: 'note' }));
  await emit({ v: 1, type: 'rail.opened', panel: 'morning', ok: true, windowId: 'w-room0001' });
  await p.waitForTimeout(80);
  assert.ok(await shown('#note-sheet'), 'phone: the room is full screen');
  assert.deepEqual(await pressed(), ['morning']);
  assert.deepEqual(await visibleButtons(), ['morning'], 'phone: only the active button over a panel');
  if (shots) await p.screenshot({ path: `${shots}/phone-morning-open.png` });
  await p.click(btn('morning'));
  await p.waitForTimeout(60);
  assert.equal(await shown('#note-sheet'), false, 'phone: back to the chat');
  assert.deepEqual(await pressed(), [], 'phone: the highlight goes with the panel');
  assert.deepEqual(await visibleButtons(), ['morning', 'jeeves', 'board', 'errors', 'admin']);

  // Swiping back (‹ Chat) also lets go of the button.
  await p.click(btn('morning'));
  await emit({ v: 1, type: 'rail.opened', panel: 'morning', ok: true, windowId: 'w-room0001' });
  await p.waitForTimeout(60);
  assert.deepEqual(await pressed(), ['morning']);
  await p.click('#note-hide');
  await p.waitForTimeout(60);
  assert.deepEqual(await pressed(), [], 'phone: ‹ Chat clears the highlight');

  // Jeeves: the brief card, with a line saying how many ideas wait.
  sent = await after(() => p.click(btn('jeeves')));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'jeeves' } }], 'phone: Jeeves opens the brief only');
  await p.evaluate(() => window.__emit('phone-note', { windowId: 'w-brief001', op: 'open', title: "Jeeves's brief 2026-12-12", content: '# Brief', kind: 'note' }));
  await emit({ v: 1, type: 'rail.opened', panel: 'jeeves', ok: true, windowId: 'w-brief001' });
  await p.waitForTimeout(80);
  assert.ok(await shown('.rail-note'));
  assert.equal(await p.textContent('.rail-note'), '3 ideas wait on your yes or no.');
  assert.deepEqual(await pressed(), ['jeeves']);
  if (shots) await p.screenshot({ path: `${shots}/phone-jeeves-open.png` });
  await p.click('#note-close');
  await p.waitForTimeout(60);
  assert.deepEqual(await pressed(), [], 'phone: closing the card clears the highlight');
  assert.equal(await shown('.rail-note'), false);
  // The room card is still open behind it: only a window, no active button, so no rail over it.
  assert.deepEqual(await t.visibleButtons(), []);
  assert.equal(await shown('.rail'), false, 'phone: no rail over a window it did not open');
  await p.click('#note-hide');
  await p.waitForTimeout(60);

  // No brief yet: a plain line, nothing pretends to open.
  await p.click(btn('jeeves'));
  await emit({ v: 1, type: 'rail.opened', panel: 'jeeves', ok: false, message: 'Jeeves has not written a brief yet.' });
  await p.waitForTimeout(60);
  assert.match(await p.textContent('#toast'), /not written a brief yet\. 3 ideas wait/);
  assert.deepEqual(await pressed(), []);

  // Board: the address and a copy action; nothing sent anywhere, and no claim about the board's state.
  sent = await after(() => p.click(btn('board')));
  assert.deepEqual(sent, [], 'phone: Board sends nothing and opens nothing');
  assert.ok(await shown('.rail-sheet'));
  assert.equal(await p.textContent('.rail-address'), BOARD);
  assert.ok(await shown('.rail-copy'));
  const sheetText = await p.textContent('.rail-sheet');
  assert.doesNotMatch(sheetText, /board is (now )?(open|closed|running|live)|is open|is closed|opened|closed/i, 'phone: never claims the board is open or closed');
  assert.match(sheetText, /Only you can open the board/);
  assert.equal(await p.locator('.rail-sheet a, .rail-sheet [href]').count(), 0, 'phone: no link that opens it');
  assert.deepEqual(await pressed(), ['board']);
  if (shots) await p.screenshot({ path: `${shots}/phone-board.png` });
  await p.click('.rail-copy');
  await p.waitForTimeout(80);
  assert.match(await p.textContent('#toast'), /Address copied/);
  await p.click(btn('board'));
  assert.equal(await shown('.rail-sheet'), false);
  assert.deepEqual(await pressed(), []);
  // No address yet: says so, still no claim.
  await emit(railFrame({ board: undefined, errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));
  await p.click(btn('board'));
  assert.match(await p.textContent('.rail-sheet'), /No address to copy right now\./);
  assert.equal(await p.locator('.rail-copy').count(), 0);
  await p.click('.rail-sheet-x');
  await emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));

  // Errors: the app opens the panel from the address it holds; the badge is now seen.
  sent = await after(() => p.click(btn('errors')));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'errors' } }], 'phone: Errors opens the panel only');
  assert.equal(await badge('errors'), null, 'phone: opening the panel clears its badge');
  assert.deepEqual(await pressed(), ['errors']);
  await p.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
  await p.waitForTimeout(40);
  assert.deepEqual(await pressed(), [], 'phone: back from the browser, the highlight goes');
  assert.deepEqual(await p.evaluate(() => window.__railEvents), ['morning', 'morning', 'jeeves', 'jeeves', 'board', 'board', 'errors'], 'phone: the rail reports what it opened');

  // The tray drawer: the rail steps aside; it never overlaps the drawer.
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  assert.equal(await shown('.rail'), false, 'phone: no rail over the open tray');
  await p.click('.tray-backdrop').catch(() => p.keyboard.press('Escape'));
  await p.waitForTimeout(260);
  assert.ok(await shown('.rail'), 'phone: back when the tray closes');

  // Settings hides it; the setting turns it off on this phone only and survives a restart.
  await p.click('#gear');
  await p.waitForTimeout(80);
  assert.equal(await shown('.rail'), false, 'phone: hidden under Settings');
  assert.equal(await p.isChecked('#rail-shown'), true, 'phone: on by default');
  sent = await after(() => p.uncheck('#rail-shown'));
  assert.deepEqual(sent.filter((c) => c.cmd !== 'report_error'), [], 'phone: the setting stays on this device (nothing sent)');
  assert.equal(await p.evaluate(() => localStorage.getItem('dan.rail')), 'off');
  await p.reload();
  await p.waitForTimeout(300);
  await p.evaluate(() => { window.__emit('jarvis-status', 'online'); document.getElementById('setup').hidden = true; });
  await emit(railFrame());
  assert.equal(await shown('.rail'), false, 'phone: still off after a restart');
  assert.equal(await p.isChecked('#rail-shown'), false);
  assert.ok(!(await p.evaluate(() => document.getElementById('app').classList.contains('rail-on'))));
  await p.evaluate(() => { const c = document.getElementById('rail-shown'); c.checked = true; c.dispatchEvent(new Event('change')); });
  assert.ok(await shown('.rail'), 'phone: back on');
  await adminChecks(t, 'phone', shots, (sel) => p.click(sel));
  // A long press on the shield goes straight to the Jobs tab.
  {
    const b = t.btn('admin');
    await p.dispatchEvent(b, 'pointerdown');
    await p.waitForTimeout(520);
    await p.dispatchEvent(b, 'pointerup');
    await p.click(b);
    await p.waitForTimeout(60);
    assert.equal(await p.$eval('.rail-tab.on', (x) => x.dataset.tab), 'jobs', 'phone: long press opens Jobs');
    assert.equal(await t.shown('.rail-search'), true);
    await p.click('.rail-sheet-x');
    await p.waitForTimeout(40);
  }
  assert.deepEqual(t.errors, [], 'phone: no page errors');
  await t.context.close();
}

// ── small phones, the keyboard ──────────────────────────────────────────────
for (const [w, h] of [[360, 640], [412, 915]]) {
  const t = await page('phone.html', { width: w, height: h });
  await t.history([['me', 'Hello'], ['dan', 'Good morning, sir.']]);
  await t.emit(railFrame());
  await t.p.waitForTimeout(60);
  const r = await noOverlap(t, `phone ${w}x${h}`, '#conv-title', '#chat-box');
  assert.notEqual(r, 'hidden', `phone ${w}x${h}: shown`);
  if (shots && w === 360) await t.p.screenshot({ path: `${shots}/phone-360x640.png` });
  // The keyboard takes the bottom of the screen (the page resizes to what is left).
  await t.p.focus('#chat-input');
  await t.p.setViewportSize({ width: w, height: Math.round(h * 0.55) });
  await t.p.waitForTimeout(120);
  const k = await noOverlap(t, `phone ${w}x${h} keyboard`, '#conv-title', '#chat-box');
  if (k !== 'hidden') {
    const scroll = await t.p.$eval('.rail', (n) => n.scrollHeight > n.clientHeight);
    console.log(`phone ${w}x${h} with keyboard: rail ${Math.round(k.height)} px${scroll ? ', scrolls' : ''}`);
  } else console.log(`phone ${w}x${h} with keyboard: rail hidden (no room)`);
  if (shots && w === 360) await t.p.screenshot({ path: `${shots}/phone-360-keyboard.png` });
  assert.deepEqual(t.errors, []);
  await t.context.close();
}

// ── the Errors badge: seen only once the panel opens, never from an empty list, private mode ──
{
  const t = await page('phone.html', { width: 412, height: 915 });
  const { p, emit, badge, btn } = t;
  // A tap before any rail frame: nothing is stored, so classes are not all "new" afterwards.
  await p.evaluate(() => window.danRail.close(true));
  await p.evaluate(() => { document.querySelector('.rail').hidden = false; for (const b of document.querySelectorAll('.rail-btn')) b.hidden = false; });
  await p.click(btn('errors'), { force: true });
  await p.waitForTimeout(60);
  assert.equal(await p.evaluate(() => localStorage.getItem('dan.rail.errorsSeen')), null, 'errors: nothing marked before the first frame');
  await p.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
  assert.deepEqual(await t.pressed(), []);
  await emit(railFrame());
  assert.equal(await badge('errors'), null, 'errors: the first frame is the baseline');
  await emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));
  assert.equal(await badge('errors'), '1');
  // The panel does not open (no address, a refused address): the badge stays.
  await p.evaluate(() => { window.__failRail = true; });
  await p.click(btn('errors'));
  await p.waitForTimeout(80);
  assert.equal(await badge('errors'), '1', 'errors: a refused open leaves the badge');
  assert.match(await p.textContent('#toast'), /isn't being served/);
  assert.deepEqual(await t.pressed(), []);
  await p.evaluate(() => { window.__failRail = false; });
  await p.click(btn('errors'));
  await p.waitForTimeout(80);
  assert.equal(await badge('errors'), null, 'errors: opened, now seen');
  // The list in hand was up to 20 s old: a class the panel already showed arrives in the next frame.
  await emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab', 'bbbbbbbbbbbb'] }));
  assert.equal(await badge('errors'), null, 'errors: the first list after opening counts as seen');
  await emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab', 'bbbbbbbbbbbb', 'cccccccccccc'] }));
  assert.equal(await badge('errors'), '1', 'errors: a class after that is new again');
  await t.context.close();

  // Private mode: storage refuses writes; the badges still work for the session.
  const u = await page('phone.html', { width: 412, height: 915 });
  await u.p.evaluate(() => { localStorage.clear(); Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); }; });
  await u.p.reload();
  await u.p.waitForTimeout(300);
  await u.p.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); }; window.__emit('jarvis-status', 'online'); document.getElementById('setup').hidden = true; });
  await u.emit(railFrame());
  assert.equal(await u.badge('errors'), null);
  await u.emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6', '0123456789ab'] }));
  assert.equal(await u.badge('errors'), '1', 'private mode: a new class still shows');
  assert.deepEqual(u.errors, []);
  await u.context.close();

  // Storage holds an older list and then refuses writes: the session's own value wins.
  const v = await page('phone.html', { width: 412, height: 915 });
  await v.p.evaluate(() => { localStorage.setItem('dan.rail.errorsSeen', '[]'); });
  await v.p.reload();
  await v.p.waitForTimeout(300);
  await v.p.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); }; window.__emit('jarvis-status', 'online'); document.getElementById('setup').hidden = true; });
  await v.emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6'] }));
  assert.equal(await v.badge('errors'), '2', 'stale storage: both classes new');
  await v.p.click(v.btn('errors'));
  await v.p.waitForTimeout(80);
  assert.equal(await v.badge('errors'), null, 'stale storage: opened, seen');
  await v.emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6'] }));
  await v.emit(railFrame({ errorClasses: ['ffffffffffff', 'a1b2c3d4e5f6'] }));
  assert.equal(await v.badge('errors'), null, 'stale storage: the older stored list does not win');
  assert.deepEqual(v.errors, []);
  await v.context.close();
}

// ── the PC's full view ──────────────────────────────────────────────────────
{
  const t = await page('orb.html', { width: 1280, height: 800 }, 'max');
  const { p, emit, badge, btn, pressed, after, shown, box } = t;
  await t.history([['me', 'Morning room, and where did the errors go?'], ['dan', 'Both are a tap away now, sir: the buttons on the right.']]);
  await emit(railFrame());
  await p.waitForTimeout(200);
  assert.ok(await shown('.rail'), 'pc: the strip shows in the full view');
  const r = await noOverlap(t, 'pc', '#chat-head', '#chat-box');
  const chat = await box('#chat');
  assert.ok(r.right <= chat.right && r.left >= chat.left, 'pc: inside the chat column');
  assert.equal(Math.round(chat.right - r.right), 6, 'pc: 6 px in from the column edge');
  const drawer = await p.$('.tray:not([hidden])');
  if (drawer) { const d = await drawer.boundingBox(); assert.ok(r.right <= d.x + 0.5, 'pc: not over the docked tray'); }
  assert.deepEqual(await p.$$eval('.rail-btn', (bs) => bs.map((b) => b.dataset.id)), ['morning', 'jeeves', 'board', 'errors', 'admin']);
  assert.equal(await p.$eval(btn('jeeves'), (b) => b.title), 'Jeeves', 'pc: hover shows the name');
  assert.equal(await badge('jeeves'), '3');
  // Morning Room: selected while its window is open; a click again brings it forward.
  let sent = await after(() => p.click(btn('morning')));
  assert.deepEqual(sent, [{ cmd: 'rail_open', args: { panel: 'morning' } }]);
  await p.evaluate(() => window.__emit('orb-windows', [{ windowId: 'w-room0001', title: 'Morning Room' }]));
  sent = await after(() => emit({ v: 1, type: 'rail.opened', panel: 'morning', ok: true, windowId: 'w-room0001' }));
  assert.deepEqual(sent, [{ cmd: 'orb_focus_window', args: { windowId: 'w-room0001' } }]);
  assert.deepEqual(await pressed(), ['morning']);
  await p.waitForTimeout(200); // the colour fades in over 120 ms
  const sel = await p.$eval(btn('morning'), (b) => [getComputedStyle(b).backgroundColor, getComputedStyle(b).borderColor]);
  assert.deepEqual(sel, ['rgba(217, 161, 91, 0.17)', 'rgb(217, 161, 91)'], 'pc: accent at 17 per cent, solid accent border');
  if (shots) await p.screenshot({ path: `${shots}/pc-rail-morning.png` });
  sent = await after(() => p.click(btn('morning')));
  assert.deepEqual(sent, [{ cmd: 'orb_focus_window', args: { windowId: 'w-room0001' } }], 'pc: a second click brings it forward');
  await p.evaluate(() => window.__emit('orb-windows', []));
  await p.waitForTimeout(40);
  assert.deepEqual(await pressed(), [], 'pc: the window closed, the highlight goes');
  // Board on the PC too: address and copy, nothing sent.
  sent = await after(() => p.click(btn('board')));
  assert.deepEqual(sent, []);
  assert.equal(await p.textContent('.rail-address'), BOARD);
  if (shots) await p.screenshot({ path: `${shots}/pc-rail-board.png` });
  await p.keyboard.press('Escape');
  assert.deepEqual(await pressed(), []);
  assert.ok(await p.evaluate(() => document.getElementById('app').classList.contains('mode-max')), 'pc: Esc closed the sheet only, the full view stays');
  await adminChecks(t, 'pc', shots, (sel) => p.click(sel));
  // A double click on the shield goes straight to the Jobs tab (and does not close the sheet).
  await p.dblclick(t.btn('admin'));
  await p.waitForTimeout(60);
  assert.equal(await t.shown('.rail-sheet'), true, 'pc: double click keeps the sheet open');
  assert.equal(await p.$eval('.rail-tab.on', (x) => x.dataset.tab), 'jobs', 'pc: double click opens Jobs');
  await p.click('.rail-sheet-x');
  await p.waitForTimeout(40);
  // The normal view has no chat column: no strip.
  await p.evaluate(() => window.__emit('orb-state', { mode: 'normal', sideTray: null, alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [], chat: { dock: 'right', sideSize: 420, bottomSize: 300, state: 'open' } }));
  await p.waitForTimeout(500);
  assert.equal(await shown('.rail'), false, 'pc: no strip in the normal view');
  assert.deepEqual(t.errors, [], 'pc: no page errors');
  await t.context.close();
}

await browser.close();
console.log('rail: ok');
