/**
 * The Sightglass page (docs/sightglass.md, UI in the spec pack): a fixed HTML shell, the same quiet
 * dark look as the Errors panel. The server only ever sends it JSON; every platform line is written
 * with textContent, never innerHTML. No input field: the user talks to Dan in the normal app.
 */

export const SIGHTGLASS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sightglass · the board</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; background: #0b0f16; color: #c9d4e3; font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; display: flex; flex-direction: column; }
  header { padding: 10px 14px; border-bottom: 1px solid #1d2635; background: #0f1520; }
  .row1 { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 14px; margin: 0; color: #e8eef7; font-weight: 650; letter-spacing: .2px; }
  .state { margin-left: auto; display: flex; gap: 6px; align-items: center; color: #7f90a8; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #64748b; display: inline-block; }
  .dot.open { background: #34d399; } .dot.amber { background: #fbbf24; }
  .sid { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #7f90a8; }
  .row2 { color: #7f90a8; margin-top: 3px; font-variant-numeric: tabular-nums; }
  .warn { color: #fbbf24; }
  .chip-btn { background: none; border: 1px solid #243144; color: #cfe3ff; border-radius: 999px; padding: 0 8px; font: inherit; cursor: pointer; display: none; }
  main { flex: 1; display: flex; min-height: 0; }
  #transcript { flex: 1; overflow-y: auto; padding: 12px 14px 24px; }
  #aside { width: 360px; border-left: 1px solid #1d2635; background: #0f1520; overflow-y: auto; padding: 12px 14px; display: none; }
  ol { list-style: none; margin: 0; padding: 0; }
  li.ex { margin: 0 0 16px; }
  .line { display: flex; gap: 10px; align-items: baseline; }
  time { color: #7f90a8; font-family: ui-monospace, Consolas, monospace; font-size: 12px; min-width: 64px; }
  .who { font-weight: 650; font-size: 12px; }
  .who.dan { color: #8fb3e6; } .who.platform { color: #94a3b8; }
  .q, .a, pre { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; white-space: pre-wrap; word-break: break-word; margin: 2px 0 6px 74px; }
  .q { color: #dbe5f5; font-weight: 600; }
  .why { margin: 0 0 6px 74px; color: #7f90a8; font-size: 12px; }
  .a { color: #c9d4e3; }
  .st { font-size: 11px; font-weight: 700; padding: 0 7px; border-radius: 999px; }
  .st.ok { background: #0f3b2c; color: #34d399; } .st.unknown { background: #4a3410; color: #fbbf24; }
  .st.refused, .st.closed { background: #1e293b; color: #94a3b8; }
  .red { color: #7f90a8; font-size: 11px; }
  .note { color: #7f90a8; }
  .center { max-width: 560px; margin: 40px auto; text-align: left; }
  .banner { border: 1px solid #243144; background: #121a26; border-radius: 8px; padding: 8px 12px; margin: 0 0 14px; }
  .lost { background: #3a2a0b; color: #fbbf24; padding: 3px 14px; display: none; }
  #asking { color: #8fb3e6; margin-left: 74px; display: none; animation: shimmer 1.5s ease-in-out infinite; }
  @keyframes shimmer { 50% { opacity: .45; } }
  footer { display: flex; gap: 10px; align-items: center; padding: 9px 14px; border-top: 1px solid #1d2635; background: #0f1520; flex-wrap: wrap; }
  footer .ro { margin-left: auto; color: #7f90a8; }
  #now { border-bottom: 1px solid #1d2635; background: #0d131c; padding: 10px 14px 12px; display: none; max-height: 55%; overflow-y: auto; }
  #now .nowhead { display: flex; gap: 10px; align-items: baseline; margin-bottom: 8px; }
  #now .nowhead h2 { font-size: 13px; margin: 0; color: #e8eef7; font-weight: 650; }
  #now .nowhead .note { font-size: 12px; }
  #now .cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  #now .card { border: 1px solid #243144; border-radius: 8px; padding: 8px 10px; background: #0f1520; min-width: 0; }
  #now .card h3 { margin: 0 0 6px; font-size: 11.5px; letter-spacing: .4px; color: #94a3b8; display: flex; gap: 8px; align-items: center; }
  #now .count { font-size: 12px; font-weight: 700; padding: 0 8px; border-radius: 999px; background: #1e293b; color: #94a3b8; letter-spacing: 0; }
  #now .count.calm { background: #0f3b2c; color: #34d399; } #now .count.ask { background: #4a3410; color: #fbbf24; } #now .count.bad { background: #4a1414; color: #f87171; }
  #now ul { list-style: none; margin: 0; padding: 0; }
  #now li { font-family: ui-monospace, Consolas, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-word; padding: 3px 0; border-top: 1px solid #172131; }
  #now li:first-child { border-top: 0; }
  #now .nothing { color: #7f90a8; font-style: italic; }
  #now .nnote { color: #7f90a8; font-size: 11.5px; margin-top: 4px; }
  #now .foot { color: #7f90a8; font-size: 11.5px; margin-top: 8px; }
  @media (max-width: 760px) { #now .cards { grid-template-columns: 1fr; } #now { max-height: 60%; } }
  button { background: #16243a; color: #dbe9ff; border: 1px solid #2b3f5c; border-radius: 7px; padding: 5px 12px; font: inherit; cursor: pointer; }
  button:hover { background: #1b2d48; } button:disabled { opacity: .45; cursor: default; }
  button:focus-visible, .chip-btn:focus-visible { outline: 2px solid #8fb3e6; outline-offset: 2px; }
  .prop { border: 1px solid #243144; border-radius: 8px; padding: 10px; margin: 0 0 12px; }
  .prop h3 { margin: 0 0 4px; font-size: 13px; color: #e8eef7; }
  .prop .meta { color: #7f90a8; font-size: 12px; margin-bottom: 6px; }
  .prop pre { margin: 6px 0; background: #0b0f16; border: 1px solid #1d2635; border-radius: 6px; padding: 6px 8px; max-height: 300px; overflow: auto; white-space: pre; }
  .prop .acts { display: flex; gap: 6px; flex-wrap: wrap; }
  .prop textarea { width: 100%; background: #121a26; color: #cfe3ff; border: 1px solid #243144; border-radius: 6px; font: inherit; margin: 6px 0; }
  @media (max-width: 760px) {
    #aside { position: fixed; left: 0; right: 0; bottom: 0; width: auto; max-height: 70%; border-left: 0; border-top: 1px solid #243144; border-radius: 12px 12px 0 0; box-shadow: 0 -8px 30px #0008; }
    .chip-btn { display: inline-block; }
    .q, .a, .why, #asking { margin-left: 0; }
  }
</style>
</head>
<body>
<header>
  <div class="row1">
    <h1>Sightglass · the board</h1>
    <button class="chip-btn" id="chip" type="button"></button>
    <span class="state"><span class="dot" id="dot"></span><span id="stateword">…</span><span class="sid" id="sid"></span></span>
  </div>
  <div class="row2" id="sub" aria-live="off"></div>
  <div class="row2 warn" id="warnline" aria-live="polite"></div>
</header>
<div class="lost" id="lost">Connection lost — heartbeats stopped.</div>
<section id="now" aria-label="Now" aria-live="polite"></section>
<main>
  <section id="transcript"></section>
  <aside id="aside" aria-label="Proposals"></aside>
</main>
<footer>
  <span id="actions"></span>
  <span class="ro">read-only · you watch</span>
</footer>
<script>
(() => {
  const BASE = '/jarvis-sightglass';
  const T = new URLSearchParams(location.search).get('t');
  const url = (p) => BASE + p + (T ? (p.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(T) : '');
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const clock = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const hm = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const mmss = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');

  let myId = null;          // the board this page opened
  let closedSeen = false;   // this page saw its board close (so a missing board is not a restart)
  let restarted = false;
  let seq = -1;             // the newest exchange shown
  let interacted = false;
  let lost = false;
  let last = null;          // the last state
  let busy = false;
  let warned3 = false, warned1 = false;
  const shown = new Set();
  const openProp = { id: null };

  async function call(path, body) {
    const r = await fetch(url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), cache: 'no-store', credentials: 'same-origin' });
    let data = {};
    try { data = await r.json(); } catch {}
    return { status: r.status, data };
  }

  function setHeader(dot, word, sid) {
    $('dot').className = 'dot' + (dot ? ' ' + dot : '');
    $('stateword').textContent = word;
    $('sid').textContent = sid || '';
  }

  function button(text, fn, disabled) {
    const b = el('button', '', text);
    b.type = 'button';
    b.disabled = !!disabled;
    b.addEventListener('click', fn);
    return b;
  }

  function center(paragraphs, btn) {
    const box = el('div', 'center');
    for (const p of paragraphs) box.append(el('p', p.cls || '', p.text));
    if (btn) box.append(btn);
    $('transcript').replaceChildren(box);
    $('aside').style.display = 'none';
    $('chip').style.display = 'none';
    shown.clear(); seq = -1;
  }

  async function openBoard() {
    busy = true; render();
    const r = await call('/session');
    busy = false;
    if (r.status === 201 || r.status === 200) {
      myId = r.data.session.id; closedSeen = false; restarted = false; warned3 = warned1 = false;
      $('transcript').replaceChildren(); shown.clear(); seq = -1;
    } else if (r.status === 403) {
      center([{ text: 'Reload the page, then press Open the board.' }]);
      return;
    }
    poll(true);
  }

  async function closeBoard() {
    if (!last || !last.session) return;
    busy = true;
    setHeader('amber', 'closing…', last.session.id);
    $('actions').replaceChildren(button('Writing the summary…', () => {}, true));
    await call('/session/' + last.session.id + '/close', { reason: 'user' });
    busy = false;
    poll(true);
  }

  function exchangeItem(x) {
    const li = el('li', 'ex');
    const q = el('div', 'line');
    const t1 = el('time', '', clock(x.at)); t1.dateTime = new Date(x.at).toISOString();
    q.append(t1, el('span', 'who dan', 'Dan asked'));
    li.append(q, el('div', 'q', x.question));
    if (x.why) li.append(el('div', 'why', 'Dan asked because: ' + x.why));
    const a = el('div', 'line');
    const t2 = el('time', '', clock(x.at)); t2.dateTime = new Date(x.at).toISOString();
    a.append(t2, el('span', 'who platform', 'platform'), el('span', 'st ' + (['ok','unknown','refused','closed'].includes(x.status) ? x.status : 'unknown'), x.status));
    if (x.redactions > 0) a.append(el('span', 'red', x.redactions + ' redaction' + (x.redactions === 1 ? '' : 's')));
    li.append(a, el('div', 'a', x.text));
    return li;
  }

  function renderTranscript(st) {
    let list = $('list');
    if (!list) {
      $('transcript').replaceChildren();
      list = el('ol'); list.id = 'list';
      const wait = el('div', 'note'); wait.id = 'waiting';
      const asking = el('div'); asking.id = 'asking'; asking.textContent = 'Dan is asking…';
      const banner = el('div', 'banner'); banner.id = 'banner'; banner.style.display = 'none';
      $('transcript').append(banner, list, wait, asking);
    }
    const box = $('transcript');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    for (const x of st.exchanges) {
      if (shown.has(x.seq)) continue;
      shown.add(x.seq);
      seq = Math.max(seq, x.seq);
      list.append(exchangeItem(x));
    }
    const open = st.session && !st.session.closedAt;
    const waiting = $('waiting');
    waiting.replaceChildren();
    if (open && shown.size === 0) {
      waiting.append(el('p', '', "Waiting for Dan's first question."), el('p', 'note', 'Ask Dan something like: “ask the board which plugins failed”.'));
    }
    $('asking').style.display = open && st.asking ? 'block' : 'none';
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function renderProposals(st) {
    const props = st.proposals || [];
    const aside = $('aside');
    if (props.length === 0) { aside.style.display = 'none'; $('chip').style.display = 'none'; return; }
    const pending = props.filter(p => p.status === 'pending').length;
    $('chip').textContent = props.length + ' proposal' + (props.length === 1 ? '' : 's') + ' ▶';
    if (window.matchMedia('(max-width: 760px)').matches) $('chip').style.display = 'inline-block';
    if (aside.dataset.sig === JSON.stringify(props.map(p => [p.id, p.status])) + openProp.id) return;
    aside.dataset.sig = JSON.stringify(props.map(p => [p.id, p.status])) + openProp.id;
    if (!window.matchMedia('(max-width: 760px)').matches || aside.dataset.shown === '1') aside.style.display = 'block';
    aside.replaceChildren();
    const open = st.session && !st.session.closedAt;
    props.forEach((p, i) => {
      const box = el('div', 'prop');
      box.append(el('div', 'meta', 'Proposal ' + (i + 1) + ' of ' + props.length + ' · ' + p.status + (p.decisionNote ? ' · reason: ' + p.decisionNote : '')));
      box.append(el('h3', '', p.title), el('div', 'meta', 'risk: ' + p.risk), el('div', '', p.rationale), el('pre', '', p.diff));
      const acts = el('div', 'acts');
      acts.append(button('Copy diff', () => navigator.clipboard && navigator.clipboard.writeText(p.diff)));
      acts.append(button('Copy for Alfred', () => navigator.clipboard && navigator.clipboard.writeText('Ask Alfred to make this change (from the board, ' + p.id + '): ' + p.title + '\\nWhy: ' + p.rationale + '\\n\\n' + p.diff)));
      if (open && p.status === 'pending') {
        acts.append(button('Approve', async () => { interacted = true; await call('/session/' + st.session.id + '/proposals/' + p.id + '/decide', { decision: 'approve' }); poll(true); }));
        acts.append(button('Reject…', () => { openProp.id = p.id; aside.dataset.sig = ''; renderProposals(last); }));
      }
      box.append(acts);
      if (openProp.id === p.id && p.status === 'pending' && open) {
        const ta = el('textarea'); ta.rows = 2; ta.maxLength = 300; ta.placeholder = 'Why reject it? (needed)'; ta.setAttribute('aria-label', 'Reason for rejecting');
        const send = button('Reject with this reason', async () => {
          if (!ta.value.trim()) { ta.focus(); return; }
          interacted = true;
          await call('/session/' + st.session.id + '/proposals/' + p.id + '/decide', { decision: 'reject', reason: ta.value.trim() });
          openProp.id = null; poll(true);
        });
        box.append(ta, send);
      }
      if (p.status === 'approved') box.append(el('div', 'note', 'Approved and recorded. Nothing was applied: copy the diff or hand it to Alfred.'));
      aside.append(box);
    });
    void pending;
  }

  // ── the Now screen: what is happening, what waits for you, what is broken ──
  let nowOn = true;          // shown by default while the board is open
  let nowBusy = false;
  let nowTimer = null;
  let nowView = null;
  let nowFor = null;         // the board the Now screen was first read for
  function countClass(key, n) {
    if (n === null || n === undefined) return 'count';
    if (n === 0) return 'count calm';
    return key === 'broken' ? 'count bad' : key === 'waiting' ? 'count ask' : 'count';
  }
  function renderNow() {
    const box = $('now');
    const open = last && last.session && last.session.id === myId && !last.session.closedAt;
    box.style.display = open && nowOn ? 'block' : 'none';
    if (!open || !nowOn) return;
    const head = el('div', 'nowhead');
    head.append(el('h2', '', 'Now'));
    head.append(el('span', 'note', nowBusy && !nowView ? 'reading…' : nowView ? 'as of ' + clock(nowView.at) + (nowBusy ? ' · refreshing…' : '') : ''));
    const cards = el('div', 'cards');
    if (nowView) {
      for (const sec of nowView.sections) {
        const c = el('div', 'card');
        const h = el('h3', '', sec.title);
        h.append(el('span', countClass(sec.key, sec.count), sec.count === null ? '?' : String(sec.count)));
        c.append(h);
        const ul = el('ul');
        if (sec.items.length) for (const it of sec.items) ul.append(el('li', '', it));
        else ul.append(el('li', 'nothing', sec.count === null ? sec.countText : 'nothing'));
        c.append(ul);
        for (const n of sec.notes) c.append(el('div', 'nnote', n));
        cards.append(c);
      }
    }
    box.replaceChildren(head, cards);
    if (nowView) box.append(el('div', 'foot', nowView.footer));
  }
  async function loadNow() {
    clearTimeout(nowTimer);
    const open = last && last.session && last.session.id === myId && !last.session.closedAt;
    if (open && nowOn && document.visibilityState === 'visible' && !nowBusy) {
      nowBusy = true; renderNow();
      try {
        const r = await call('/session/' + myId + '/now');
        if (r.status === 200 && r.data && r.data.view) nowView = r.data.view;
      } catch {}
      nowBusy = false; renderNow();
    }
    nowTimer = setTimeout(loadNow, 30000);
  }
  function toggleNow() { nowOn = !nowOn; interacted = true; renderNow(); if (nowOn) loadNow(); render(); }

  function render() {
    const st = last;
    $('lost').style.display = lost ? 'block' : 'none';
    if (!st) return;
    renderNow();
    const s = st.session;
    if (st.on === false) {
      setHeader('', 'unavailable');
      center([{ text: 'The board is off: ' + (st.reason || 'SIGHTGLASS=0') + '.' }]);
      $('actions').replaceChildren(); $('sub').textContent = '';
      return;
    }
    if (s && !s.mine && !s.closedAt) {
      setHeader('', 'open on another device');
      center([{ text: 'A board is already open since ' + hm(s.openedAt) + '. Close it there first.' }]);
      $('actions').replaceChildren(); $('sub').textContent = ''; $('warnline').textContent = '';
      return;
    }
    if (myId && (!s || s.id !== myId) && !closedSeen) restarted = true;
    if (!s || !s.mine || (myId && s.id !== myId)) {
      setHeader('', restarted ? 'closed' : 'no board');
      $('sub').textContent = ''; $('warnline').textContent = '';
      const paras = restarted ? [{ text: 'The server restarted, so the board closed.' }] : [
        { text: 'A window into the harness. While it is open, Dan can ask the platform a fixed set of factual questions, and you see every question and answer here. Nothing on the board changes the system.' },
        { text: 'It closes when you close it, when this page is hidden for ' + (s ? s.graceSeconds : 90) + ' seconds, or after ' + Math.round((s ? s.idleSeconds : 900) / 60) + ' minutes without a click.', cls: 'note' },
      ];
      if (!restarted || !$('list')) center(paras);
      else { const b = $('banner'); b.textContent = paras[0].text; b.style.display = 'block'; }
      $('actions').replaceChildren(button(restarted ? 'Open a new board' : 'Open the board', openBoard, busy));
      return;
    }
    // This page's own board, open or closed.
    if (s.closedAt) {
      closedSeen = true;
      setHeader('', 'closed', s.id);
      $('sub').textContent = 'closed ' + hm(s.closedAt) + ' · ' + s.closeReason;
      $('warnline').textContent = '';
      renderTranscript(st);
      renderProposals(st);
      const b = $('banner');
      const msg = s.closeReason === 'user' ? 'Closed by you at ' + hm(s.closedAt) + '.'
        : s.closeReason === 'relay-restart' ? 'The server restarted, so the board closed.'
        : 'The user stepped away, so the board closed itself at ' + hm(s.closedAt) + '. Nothing further was asked.';
      b.replaceChildren(el('div', '', msg));
      if (s.summaryPath) b.append(el('div', 'note', 'Summary saved on the server: ' + s.summaryPath), el('div', 'note', 'To keep a copy, ask Dan: “save the board summary in my Dan folder, under research/triage”.'));
      b.style.display = 'block';
      $('actions').replaceChildren(button('Open a new board', openBoard, busy), button('Copy summary', () => navigator.clipboard && navigator.clipboard.writeText(st.summary || '')));
      return;
    }
    setHeader(lost ? 'amber' : 'open', lost ? 'reconnecting…' : 'open', s.id);
    const hb = s.lastInteractionAgeSec < 5 ? 'just now' : s.lastInteractionAgeSec + ' s ago';
    const pending = (st.proposals || []).filter(p => p.status === 'pending').length;
    const ask = s.lastAskAgeSec == null ? '' : ' · Dan asked ' + (s.lastAskAgeSec < 5 ? 'just now' : s.lastAskAgeSec + ' s ago');
    $('sub').textContent = 'your last interaction ' + hb + ask + ' · closes in ' + mmss(s.closesInSec) + ' if idle' + (pending ? ' · ' + pending + ' proposal' + (pending === 1 ? '' : 's') + ' waiting' : '');
    const left = s.idleLeftSec;
    if (left <= 60) { if (!warned1) { warned1 = true; $('warnline').textContent = 'closing in ' + mmss(left) + ' — click anywhere to stay'; } else $('warnline').textContent = 'closing in ' + mmss(left) + ' — click anywhere to stay'; }
    else if (left <= 180) { if (!warned3) { warned3 = true; } $('warnline').textContent = 'closes in ' + mmss(left) + ' if idle'; }
    else { $('warnline').textContent = ''; warned3 = warned1 = false; }
    renderTranscript(st);
    renderProposals(st);
    $('banner').style.display = 'none';
    $('actions').replaceChildren(button(nowOn ? 'Hide Now' : 'Now', toggleNow), button('Refresh Now', () => { interacted = true; loadNow(); }, busy || lost || nowBusy || !nowOn), button('Close and write summary', closeBoard, busy || lost), button('Copy address', () => navigator.clipboard && navigator.clipboard.writeText(st.address || location.href)));
  }

  let pollTimer = null;
  async function poll(now) {
    clearTimeout(pollTimer);
    if (document.visibilityState !== 'visible' && !now) { pollTimer = setTimeout(poll, 2000); return; }
    try {
      const r = await fetch(url('/state.json' + (seq >= 0 && last && last.session && last.session.id === myId ? '?since=' + seq : '')), { cache: 'no-store', credentials: 'same-origin' });
      if (r.status === 401) { setHeader('', 'unavailable'); center([{ text: 'This board needs its token in the address (?t=…).' }]); return; }
      if (!r.ok) throw new Error(String(r.status));
      const st = await r.json();
      if (last && last.session && st.session && last.session.id !== st.session.id) { shown.clear(); seq = -1; $('transcript').replaceChildren(); nowView = null; }
      last = st; lost = false;
      if (st.session && st.session.id === myId && !st.session.closedAt && nowFor !== myId && !nowBusy) { nowFor = myId; loadNow(); }
    } catch {
      lost = true;
    }
    render();
    pollTimer = setTimeout(poll, 700);
  }

  async function heartbeat() {
    if (document.visibilityState === 'visible' && myId && last && last.session && last.session.id === myId && !last.session.closedAt) {
      const send = interacted; interacted = false;
      try {
        const r = await call('/session/' + myId + '/heartbeat', { interacted: send });
        if (r.status === 409 || r.status === 404) poll(true);
      } catch { lost = true; render(); }
    }
  }
  setInterval(heartbeat, 15000);
  for (const ev of ['click', 'keydown', 'touchstart']) {
    document.addEventListener(ev, () => {
      const wasWarned = warned1 || warned3;
      interacted = true;
      if (wasWarned) { warned1 = warned3 = false; heartbeat(); }
    }, { passive: true });
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { interacted = true; heartbeat(); poll(true); } });
  $('chip').addEventListener('click', () => { const a = $('aside'); const on = a.style.display !== 'block'; a.style.display = on ? 'block' : 'none'; a.dataset.shown = on ? '1' : ''; });
  // No close on pagehide: a reload re-attaches to this browser's board, and a page that is really
  // gone is closed by the server's heartbeat clock as "stepped away", never as "closed by you".
  // A reload keeps the cookie: if this browser already holds the open board, carry on with it.
  fetch(url('/state.json'), { cache: 'no-store', credentials: 'same-origin' }).then(r => r.json()).then(st => {
    if (st.session && st.session.mine && !st.session.closedAt) myId = st.session.id;
    else if (st.session && st.session.mine && st.session.closedAt) { myId = st.session.id; closedSeen = true; }
  }).catch(() => {}).finally(() => poll(true));
})();
</script>
</body>
</html>`
