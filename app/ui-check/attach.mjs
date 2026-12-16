// Checks files in the message box (attach.js, docs/uploads.md) on the phone page and the PC orb
// (normal and full view), in a headless Chromium with a Tauri stand-in that records the commands
// the page sends and answers upload_file with an id.
// Run from the repo root: node app/ui-check/attach.mjs [screenshot-dir]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

const shots = process.argv[2];
const browser = await chromium.launch();
const C1 = 'c-20261216-aaaa1111';

/** A real PNG of w x h pixels (a blue gradient), so the page can draw and shrink it. */
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < h; y++) { const row = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) { row[1 + x * 3] = 30; row[2 + x * 3] = (x * 255 / w) | 0; row[3 + x * 3] = 200 + ((y * 55 / h) | 0); } rows.push(row); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

async function page(file, viewport, scheme, mode = 'normal') {
  const p = await browser.newPage({ viewport, colorScheme: scheme });
  const errors = [];
  p.on('pageerror', (e) => { if (!/convertFileSrc/.test(String(e))) errors.push(String(e)); });
  await p.addInitScript((mode) => {
    const listeners = {};
    const calls = (window.__calls = []);
    let n = 0;
    const state = { mode, sideTray: null, alwaysOnTop: true, closeAction: null, userName: 'Manj', replyExtra: 0, windows: [],
      chat: { dock: 'right', sideSize: 420, bottomSize: 300, state: 'open' } };
    window.__emit = (name, payload) => (listeners[name] || []).forEach((f) => f({ payload }));
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          calls.push({ cmd, args: cmd === 'upload_file' ? { name: args.name, mime: args.mime, bytes: Math.round(args.data.length * 3 / 4) } : args });
          if (cmd === 'upload_file') return `up-${String(++n).padStart(32, '0')}`;
          if (cmd === 'say') return 'req-1';
          return cmd === 'orb_state' ? { ...state } : null;
        },
        convertFileSrc: (s) => s,
      },
      event: { listen: async (name, f) => { (listeners[name] ||= []).push(f); return () => {}; } },
      window: { getCurrentWindow: () => new Proxy({}, { get: () => async () => {} }) },
    };
  }, mode);
  await p.goto(pathToFileURL(path.resolve(`app/ui/${file}`)).href);
  await p.waitForTimeout(300);
  await p.evaluate(() => { localStorage.removeItem('dan.chat.v1'); window.__emit('jarvis-status', 'online'); const s = document.getElementById('setup'); if (s) s.hidden = true; });
  const calls = (cmd) => p.evaluate((cmd) => window.__calls.filter((c) => c.cmd === cmd).map((c) => c.args), cmd);
  const emit = (frame) => p.evaluate((f) => window.__emit('jarvis-frame', f), frame);
  return { p, errors, calls, emit };
}

const up = (i) => `up-${String(i).padStart(32, '0')}`;
const files = (form) => [
  { name: 'receipt.png', mimeType: 'image/png', buffer: png(3000, 2000) },
  { name: 'offer letter.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') },
  { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes\nbring the bill\n') },
].map((f) => ({ ...f, form }));

for (const [file, viewport, label, mode, form, input] of [
  ['phone.html', { width: 412, height: 892 }, 'phone', 'normal', '#chat-box', '#chat-input'],
  ['orb.html', { width: 420, height: 640 }, 'pc-normal', 'normal', '#box', '#input'],
  ['orb.html', { width: 1280, height: 800 }, 'pc-full', 'max', '#chat-box', '#chat-input'],
]) {
  for (const scheme of ['dark', 'light']) {
    const { p, errors, calls, emit } = await page(file, viewport, scheme, mode);
    await emit({ v: 1, type: 'history', reset: true, pending: [], latestSeq: 2, conversationId: C1, lines: [
      { seq: 1, id: 'r0:me', who: 'me', text: 'What does this bill say?', at: Date.now() - 120_000, device: 'pc', files: [{ id: up(90), name: 'electricity march.pdf', kind: 'pdf' }] },
      { seq: 2, id: 'r0:dan', who: 'dan', text: 'It is ₹2,340, due on the 20th.', at: Date.now() - 110_000, device: 'pc' },
    ] });
    await p.waitForTimeout(100);
    assert.equal(await p.locator('#log .att-sent .att-chip').count(), 1, `${label}: a history line shows its file`);
    assert.match(await p.textContent('#log .att-sent'), /electricity march\.pdf/);

    const clip = p.locator(`${form} .att-clip`);
    assert.ok(await clip.isVisible(), `${label}: paperclip shows`);
    await p.setInputFiles(`${form} input[type=file]`, files());
    await p.waitForTimeout(600);
    const tray = p.locator(`${form}`).locator('xpath=preceding-sibling::div[contains(@class,"att-tray")][1]');
    assert.equal(await tray.locator('.att-chip').count(), 3, `${label}: three chips`);
    assert.equal(await tray.locator('.att-chip[data-state="sending"]').count(), 3, `${label}: all sending`);
    assert.equal(await tray.locator('.att-chip img').count(), 1, `${label}: the picture has a thumb`);
    const sent = await calls('upload_file');
    assert.equal(sent.length, 3);
    assert.deepEqual(sent.map((s) => s.name), ['receipt.jpg', 'offer letter.pdf', 'notes.md'], `${label}: the big photo was made a JPEG`);
    assert.equal(sent[0].mime, 'image/jpeg');
    assert.ok(sent[0].bytes < png(3000, 2000).length, `${label}: shrunk`);
    if (shots && scheme === 'dark') await p.screenshot({ path: `${shots}/${label}-sending.png` });

    // The server kept two; the third failed.
    await emit({ v: 1, type: 'upload.done', uploadId: up(1), ok: true, kind: 'image', docId: '0123456789abcdef' });
    await emit({ v: 1, type: 'upload.done', uploadId: up(2), ok: true, kind: 'pdf' });
    await emit({ v: 1, type: 'upload.done', uploadId: up(3), ok: false, error: 'The file could not be kept.' });
    await p.waitForTimeout(50);
    assert.equal(await tray.locator('.att-chip[data-state="ok"]').count(), 2);
    assert.equal(await tray.locator('.att-chip[data-state="failed"]').count(), 1);
    if (shots) await p.screenshot({ path: `${shots}/${label}-${scheme}-ready.png` });

    await p.fill(input, 'What is in these?');
    await p.press(input, 'Enter');
    await p.waitForTimeout(150);
    const says = await calls('say');
    assert.equal(says.length, 1, `${label}: one message`);
    assert.equal(says[0].text, 'What is in these?');
    assert.deepEqual(says[0].files, [up(1), up(2)], `${label}: only the files that arrived`);
    const mine = p.locator('#log li.msg.me').last();
    assert.equal(await mine.locator('.att-chip').count(), 2, `${label}: the message shows its files`);
    assert.equal(await mine.locator('.att-chip img').count(), 1, `${label}: with the photo's thumb`);
    assert.equal(await tray.locator('.att-chip').count(), 1, `${label}: the failed one stays in the box`);
    await tray.locator('.att-chip .att-x').click();
    assert.equal(await tray.isVisible(), false, `${label}: box empty again`);
    await emit({ v: 1, type: 'turn.start', requestId: 'req-1' });
    await emit({ v: 1, type: 'text', requestId: 'req-1', delta: 'A receipt for ₹1,250 from Nilgiris, and an offer letter with a 90-day notice period.' });
    await emit({ v: 1, type: 'turn.end', requestId: 'req-1', status: 'completed', timings: { received: 0, firstText: 1, total: 2 } });
    await p.waitForTimeout(100);
    if (shots) await p.screenshot({ path: `${shots}/${label}-${scheme}-sent.png` });

    // A picture alone, with no words, is a message too.
    await p.setInputFiles(`${form} input[type=file]`, [{ name: 'shot.png', mimeType: 'image/png', buffer: png(40, 30) }]);
    await p.waitForTimeout(300);
    await emit({ v: 1, type: 'upload.done', uploadId: up(4), ok: true, kind: 'image' });
    await p.locator(`${form} button[type=submit]`).click();
    await p.waitForTimeout(150);
    const says2 = await calls('say');
    assert.equal(says2.length, 2, `${label}: a wordless message with a picture goes`);
    assert.deepEqual(says2[1].files, [up(4)]);
    assert.equal((await calls('upload_file')).at(-1).name, 'shot.png', `${label}: a small picture is sent as it is`);

    // The chips survive a reload (kept in this device's copy of the chat).
    const kept = await p.evaluate(() => JSON.parse(localStorage.getItem('dan.chat.v1') || '{}').messages?.filter((m) => m.files).length);
    assert.ok(kept >= 2, `${label}: files kept in the local chat`);
    assert.deepEqual(errors, [], `${label}: no page errors`);
    await p.close();
  }
}
await browser.close();
console.log('attach ui-check: ok');
