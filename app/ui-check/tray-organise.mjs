// Checks the tray's organising and search (tray.js): earlier conversations filed by date, month
// and year, quick chats folded, reminder/Alfred series, months the server only counted fetched on
// open, the quiet-gap choice, the search box (debounced, Esc, Enter, Ctrl+K), search results
// (artefacts, conversations, lines said in chat) and the Artefacts tab.
// Run from the repo root: node app/ui-check/tray-organise.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const shots = process.argv[2];
const browser = await chromium.launch();
const NOW = Date.now();
const DAY = 86_400_000;
const midnight = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const today = midnight(NOW);
const year = new Date(NOW).getFullYear();
// A day in an earlier month of this year (or, in January, December of last year is "last year").
const thisYearMonth = new Date(NOW).getMonth() >= 2 ? new Date(year, 0, 15, 12).getTime() : null;
const mk = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const C0 = 'c-now-0000';

const conv = (id, title, updated, count, extra = {}) => ({ id, title, created: updated - 60_000, updated, count, ...extra });
const earlier = [
  conv('c-t1', 'Flood summary', today + 3_600_000, 2),
  conv('c-y1', 'Hernia paper', today - DAY + 3_600_000, 3),
  conv('c-w1', 'Morning room tiles', today - 3 * DAY, 1),
  conv('c-r1', 'Reminder: call the council', today - 2 * DAY, 0, { source: 'reminder' }),
  conv('c-r2', 'Reminder: pay the rent', today - 4 * DAY, 0, { source: 'reminder' }),
  conv('c-a1', 'Alfred: disk_info job', today - 5 * DAY, 1, { source: 'alfred' }),
  ...(thisYearMonth ? [conv('c-m1', 'Grant draft', thisYearMonth, 2), conv('c-m2', 'Quick hello', thisYearMonth - 3_600_000, 0)] : []),
  conv('c-ly1', 'Last year talk', new Date(year - 1, 5, 10, 12).getTime(), 1),
];
const lastYear = `${year - 1}-03`;
const trayFrame = (extra = {}) => ({
  v: 1, type: 'tray', conversation: { id: C0, title: 'Today', created: NOW - 60_000 }, artifacts: [],
  conversations: earlier, older: [{ month: lastYear, count: 7 }], gapHours: 3, ...extra,
});

async function page(file, viewport, mode = 'max') {
  const p = await browser.newPage({ viewport, colorScheme: 'dark' });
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
  const emit = (frame) => p.evaluate((f) => window.__emit('jarvis-frame', f), frame);
  const folds = () => p.$$eval('.tray-body .fold', (fs) => fs.map((f) => `${f.querySelector('.l').textContent}:${f.querySelector('.c').textContent}`));
  const convs = () => p.$$eval('.tray-body .conv-row:not(.line-hit) .ti', (e) => e.map((x) => x.textContent));
  return { p, errors, actions, emit, folds, convs };
}

// ── The date folds, series and gap, on the phone ─────────────────────────
{
  const { p, errors, actions, emit, folds, convs } = await page('phone.html', { width: 412, height: 892 });
  await emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 0, conversationId: C0, lines: [] });
  await emit(trayFrame());
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  const want = ['🔁 Reminders:2', "🔁 Alfred's jobs:1", 'Today:1', 'Yesterday:1', 'This week:1'];
  if (thisYearMonth) want.push(`${new Date(thisYearMonth).toLocaleString('en-GB', { month: 'long' })}:2`);
  want.push(`${year - 1}:8`);
  const got = await folds();
  assert.deepEqual(got.slice(0, 2).sort(), want.slice(0, 2).sort(), 'phone: one series row per source');
  assert.deepEqual(got.slice(2), want.slice(2), 'phone: date folds newest first, earlier years as one fold');
  assert.deepEqual(await convs(), ['Flood summary', 'Hernia paper', 'Morning room tiles'], 'phone: Today, Yesterday and This week start open; series and months start shut');
  if (shots) await p.screenshot({ path: `${shots}/organise-phone-folds.png` });

  // A series opens to its conversations.
  await p.click('.fold[data-fold="s:reminder"]');
  assert.deepEqual((await convs()).slice(0, 2), ['Reminder: call the council', 'Reminder: pay the rent'], 'phone: series opens');
  await p.click('.fold[data-fold="s:reminder"]');

  // This year's month: what was made first, quick chats in their own fold.
  if (thisYearMonth) {
    const key = `m:${mk(thisYearMonth)}`;
    await p.click(`.fold[data-fold="${key}"]`);
    assert.ok((await convs()).includes('Grant draft'), 'phone: month opens');
    assert.ok(!(await convs()).includes('Quick hello'), 'phone: quick chats are folded');
    await p.click(`.fold[data-fold="q:${mk(thisYearMonth)}"]`);
    assert.ok((await convs()).includes('Quick hello'), 'phone: quick chats open');
    if (shots) await p.screenshot({ path: `${shots}/organise-phone-month.png` });
    await p.click(`.fold[data-fold="${key}"]`);
  }

  // Last year: a year fold with months inside; a month the server only counted is fetched.
  await p.click(`.fold[data-fold="y:${year - 1}"]`);
  const yf = await folds();
  assert.ok(yf.some((f) => f.startsWith('June:1')) && yf.some((f) => f.startsWith('March:7')), `phone: year holds its months (${yf})`);
  await p.click(`.fold[data-fold="m:${lastYear}"]`);
  assert.deepEqual((await actions()).at(-1), { action: 'month', month: lastYear }, 'phone: a counted month is fetched on open');
  assert.ok(await p.locator('.fold-wait').isVisible(), 'phone: loading while it comes');
  await emit({ v: 1, type: 'tray.month', month: lastYear, conversations: [conv('c-old1', 'Old talk', new Date(year - 1, 2, 3, 12).getTime(), 2), conv('c-old2', 'Old hi', new Date(year - 1, 2, 2, 12).getTime(), 0)] });
  assert.ok((await convs()).includes('Old talk'), 'phone: fetched month shows its rows');
  if (shots) await p.screenshot({ path: `${shots}/organise-phone-year.png` });
  await p.click('.conv-row >> text=Old talk');
  assert.deepEqual((await actions()).at(-1), { action: 'open', conversationId: 'c-old1' }, 'phone: an old conversation reopens');

  // The quiet gap: shows the server's choice, sends a new one.
  await p.click('#tray-btn');
  await p.waitForTimeout(260);
  assert.equal(await p.$eval('.gap-sel', (s) => s.value), '3', 'phone: gap shows 3 h');
  await p.selectOption('.gap-sel', '6');
  assert.deepEqual((await actions()).at(-1), { action: 'gap', hours: 6 }, 'phone: gap change sent');
  await emit(trayFrame({ gapHours: 6 }));
  assert.equal(await p.$eval('.gap-sel', (s) => s.value), '6', 'phone: gap follows the server');
  assert.deepEqual(errors, [], 'phone: no page errors');
  await p.close();
}

// ── Search and the Artefacts tab, on the PC full view ────────────────────
{
  const { p, errors, actions, emit, convs } = await page('orb.html', { width: 1280, height: 800 });
  await emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 0, conversationId: C0, lines: [] });
  await emit(trayFrame());
  await p.waitForTimeout(300);
  assert.ok(await p.locator('.tray.dock').isVisible(), 'pc: docked');
  assert.ok(await p.locator('.tray-search .k').isVisible(), 'pc: Ctrl K hint');

  // Ctrl+K focuses the search box.
  await p.click('#log', { force: true }).catch(() => {});
  await p.keyboard.press('Control+k');
  await p.waitForTimeout(100);
  assert.ok(await p.evaluate(() => document.activeElement?.classList.contains('q')), 'pc: Ctrl+K focuses search');

  // Typing waits a moment, then asks once.
  const before = (await actions()).length;
  await p.keyboard.type('hernia');
  await p.waitForTimeout(80);
  assert.equal((await actions()).length, before, 'pc: no request while typing');
  assert.match(await p.textContent('.tray-body'), /Searching…/);
  await p.waitForTimeout(300);
  const sent = (await actions()).slice(before);
  assert.deepEqual(sent, [{ action: 'search', query: 'hernia' }], 'pc: one search after the pause');

  await emit({ v: 1, type: 'tray.found', query: 'hernia', counts: { document: 3, picture: 1 },
    artifacts: [
      { artifactId: 'art-1', title: 'Hernia case report', type: 'markdown', kind: 'document', version: 3, updated: NOW - DAY, conversationId: 'c-y1', conversationTitle: 'Hernia paper' },
      { artifactId: 'art-2', title: 'Figure 2', type: 'svg', kind: 'picture', version: 1, updated: NOW - 2 * DAY, conversationId: 'c-y1', conversationTitle: 'Hernia paper', snippet: '…the donor hernia at three months…' },
    ],
    conversations: [{ id: 'c-y1', title: 'Hernia paper', updated: NOW - DAY, count: 3 }],
    lines: [{ conversationId: 'c-y1', conversationTitle: 'Hernia paper', lineId: 'r4:me', who: 'me', at: NOW - DAY, snippet: 'Right lobe, open, hernia at three months.' }],
  });
  await p.waitForTimeout(50);
  const secs = await p.$$eval('.res-sec', (s) => s.map((x) => x.textContent));
  assert.deepEqual(secs, ['Artefacts2', 'Conversations1', 'Said in chat1'], 'pc: three result sections');
  assert.deepEqual(await p.$$eval('mark.hit', (m) => [...new Set(m.map((x) => x.textContent.toLowerCase()))]), ['hernia'], 'pc: matches marked');
  assert.match(await p.textContent('.art-row.found[data-id="art-2"] .snip'), /donor hernia/, 'pc: content hit shows its words');
  if (shots) await p.screenshot({ path: `${shots}/organise-pc-search.png` });

  // A kind chip narrows the search at once.
  await p.click('.chip >> text=Pictures');
  assert.deepEqual((await actions()).at(-1), { action: 'search', query: 'hernia', kind: 'picture' }, 'pc: kind chip searches again');
  await p.click('.chip >> text=Everything');
  assert.deepEqual((await actions()).at(-1), { action: 'search', query: 'hernia' }, 'pc: Everything clears the kind');
  await emit({ v: 1, type: 'tray.found', query: 'hernia', counts: {}, artifacts: [
    { artifactId: 'art-1', title: 'Hernia case report', type: 'markdown', kind: 'document', version: 3, updated: NOW - DAY },
  ], conversations: [], lines: [{ conversationId: 'c-y1', conversationTitle: 'Hernia paper', lineId: 'r4:me', who: 'me', at: NOW - DAY, snippet: 'hernia at three months' }] });

  // An artefact found opens it; a line said in chat reopens its conversation.
  await p.click('.art-row.found[data-id="art-1"]');
  assert.deepEqual((await actions()).at(-1), { action: 'show', artifactId: 'art-1' }, 'pc: found artefact opens');
  await p.click('.line-hit');
  assert.deepEqual((await actions()).at(-1), { action: 'open', conversationId: 'c-y1' }, 'pc: line reopens its conversation');
  // Its chat arrives: the line is scrolled to and lit.
  await emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 2, conversationId: 'c-y1', lines: [
    { seq: 1, id: 'r4:me', who: 'me', text: 'Right lobe, open, hernia at three months.', at: NOW - DAY, device: 'x' },
    { seq: 2, id: 'r4:dan', who: 'dan', text: 'Noted, sir.', at: NOW - DAY + 1000, device: 'x' },
  ] });
  await p.waitForTimeout(700);
  assert.ok(await p.locator('.msg.art-flash').count() >= 1, 'pc: the found line lights up');

  // Nothing found says so; Esc clears; the conversation list comes back.
  await p.fill('.tray-search .q', 'zebra');
  await p.press('.tray-search .q', 'Enter');
  await emit({ v: 1, type: 'tray.found', query: 'zebra', counts: {}, artifacts: [], conversations: [], lines: [] });
  assert.match(await p.textContent('.tray-body'), /Nothing matches “zebra”/);
  await p.press('.tray-search .q', 'Escape');
  await p.waitForTimeout(50);
  assert.equal(await p.inputValue('.tray-search .q'), '', 'pc: Esc clears');
  assert.ok((await convs()).includes('Flood summary'), 'pc: conversations back after clearing');

  // The Artefacts tab: every kind with counts, newest first, a kind narrows it.
  await p.click('.tray-tabs .tab >> text=Artefacts');
  assert.deepEqual((await actions()).at(-1), { action: 'search', query: '' }, 'pc: Artefacts tab asks for the newest');
  await emit({ v: 1, type: 'tray.found', query: '', counts: { document: 3, picture: 1, app: 2 }, artifacts: [
    { artifactId: 'art-9', title: 'Flood dashboard', type: 'react', kind: 'app', version: 2, updated: NOW - 1000, conversationTitle: 'Flood summary' },
    { artifactId: 'art-1', title: 'Hernia case report', type: 'markdown', kind: 'document', version: 3, updated: NOW - DAY },
  ], conversations: [], lines: [] });
  await p.waitForTimeout(50);
  const kinds = await p.$$eval('.kind', (k) => k.map((x) => `${x.querySelector('.nm').textContent}:${x.querySelector('.ct').textContent}`));
  assert.ok(kinds.includes('Documents:3') && kinds.includes('Apps:2'), `pc: kind grid counts (${kinds})`);
  assert.deepEqual(await p.$$eval('.art-row.found .ti', (e) => e.map((x) => x.textContent)), ['Flood dashboard', 'Hernia case report'], 'pc: newest first');
  if (shots) await p.screenshot({ path: `${shots}/organise-pc-artefacts.png` });
  await p.click('.kind >> text=Apps');
  assert.deepEqual((await actions()).at(-1), { action: 'search', query: '', kind: 'app' }, 'pc: a kind narrows the tab');
  await p.click('.tray-tabs .tab >> text=Conversations');
  assert.ok((await convs()).includes('Flood summary'), 'pc: back to conversations');
  assert.deepEqual(errors, [], 'pc: no page errors');
  await p.close();
}

await browser.close();
console.log('tray-organise: ok');
