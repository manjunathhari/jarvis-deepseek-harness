// The Work window on the PC (docs/work-window.md). It reads its data from the app
// (window_content), lays the brain out in a worker (Rust as WebAssembly), draws it
// (brain.js) and fills the side panels. It only shows: nothing here changes the user's
// files or to-dos. Dan changes the view with work_view ("work-cmd"); the user can too.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const KINDS = [['file', '○ file'], ['skill', '◆ skill'], ['routine', '◎ routine'], ['app', '⬡ app']];
const VIEWS = ['rings', 'circle', 'areas', 'links', 'timeline', 'orbit'];
let data = null;
let view = { view: 'rings', names: false, motion: true };
let shownAt = Date.now();
let layoutKey = '';
// Each view's layout of the current brain, worked out once and kept until the brain changes.
const placedBy = new Map();
let shownView = '';

function toast(text) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
}
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

// ── the layout, in a worker (or here, if a worker cannot start) ──
const layout = (() => {
  let worker = null, seq = 0;
  const waiting = new Map();
  let local = null;
  try {
    worker = new Worker('layout-worker.js');
    worker.onmessage = ({ data: a }) => { const w = waiting.get(a.id); waiting.delete(a.id); if (w) a.ok ? w.resolve(a.value) : w.reject(new Error(a.error)); };
    worker.onerror = () => { worker = null; for (const w of waiting.values()) w.reject(new Error('the layout worker stopped')); waiting.clear(); };
  } catch { worker = null; }
  async function here(fn, args) {
    local ??= (async () => {
      const res = await fetch('work.wasm');
      if (!res.ok) throw new Error(`work.wasm: HTTP ${res.status}`);
      return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports;
    })();
    const x = await local;
    const bytes = new TextEncoder().encode(JSON.stringify({ fn, ...args }));
    const ptr = x.wm_alloc(bytes.length);
    new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
    const packed = x.wm_call(ptr, bytes.length);
    x.wm_free(ptr, bytes.length);
    const op = Number(packed >> 32n), ol = Number(packed & 0xffffffffn);
    const a = JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, op, ol).slice()));
    x.wm_free(op, ol);
    if (!a.ok) throw new Error(a.error);
    return a.value;
  }
  return (fn, args) => {
    if (!worker) return here(fn, args);
    const id = ++seq;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, fn, args });
    }).catch(() => { worker = null; return here(fn, args); });
  };
})();

// ── the brain ──
const brain = window.WorkBrain.create($('canvas'), {
  onTip(t) {
    const tip = $('tip');
    if (!t) { tip.hidden = true; return; }
    const area = brain.titleOf(t.node.area);
    tip.textContent = `${t.node.label}${area && t.node.kind !== 'area' ? ` · ${area}` : ''}`;
    tip.hidden = false;
    tip.style.left = `${Math.min(t.x + 12, $('graph').clientWidth - 200)}px`;
    tip.style.top = `${t.y + 12}px`;
  },
  onFocus(node) { view = { ...view }; if (node) view.focus = node.id; else delete view.focus; card(node); },
});

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}
/** A panel's source and age; amber once older than `staleMs`. */
function age(panel, source, asOf, staleMs) {
  const a = $(panel).querySelector('.wk-age');
  if (!asOf) { a.textContent = `${source} · not yet`; a.classList.add('stale'); return; }
  a.textContent = `${source} · ${ago(asOf)}`;
  a.classList.toggle('stale', Date.now() - asOf > staleMs);
}

function card(node) {
  const c = $('card');
  c.replaceChildren();
  if (!node) { c.hidden = true; return; }
  const x = el('button', 'wk-x', '✕'); x.type = 'button'; x.title = x.ariaLabel = 'Close the card';
  x.addEventListener('click', () => { brain.setView({ ...view, focus: undefined }); view = { ...view }; delete view.focus; card(null); });
  c.append(x, el('h3', '', node.label));
  const dl = el('dl');
  const row = (k, v) => { if (v) dl.append(el('dt', '', k), el('dd', '', v)); };
  row('kind', node.kind);
  row('area', brain.titleOf(node.area));
  row('where', node.path);
  row('note', node.note);
  row('changed', node.changed ? new Date(node.changed * 1000).toLocaleString() : '');
  row('links', String(brain.neighbours(node.id)));
  c.append(dl);
  const linked = brain.linked(node.id, 12);
  if (linked.length) {
    c.append(el('div', 'wk-linked-h', `LINKED TO${brain.neighbours(node.id) > linked.length ? ` (first ${linked.length})` : ''}`));
    const ul = el('ul', 'wk-linked');
    for (const m of linked) {
      const b = el('button'); b.type = 'button'; b.title = `Go to ${m.label}`;
      const dot = el('i'); dot.style.background = m.kind === 'root' ? '#e0e7ff' : brain.colourOf(m.area);
      b.append(dot, document.createTextNode(m.label.slice(0, 48)));
      b.addEventListener('click', () => setView({ ...view, focus: m.id }));
      const li = el('li'); li.append(b); ul.append(li);
    }
    c.append(ul);
  }
  const acts = el('div', 'wk-acts2');
  if (node.path) {
    const copy = el('button', 'wk-btn', 'Copy path'); copy.type = 'button';
    copy.addEventListener('click', () => navigator.clipboard.writeText(node.path).then(() => toast('Copied.'), () => toast('Could not copy.')));
    acts.append(copy);
  }
  const go = el('button', 'wk-btn', 'Fly to'); go.type = 'button';
  go.addEventListener('click', () => brain.flyTo(node.id));
  acts.append(go);
  c.append(acts);
  c.hidden = false;
}

function chips() {
  const b = data.brain;
  const areas = $('area-chips');
  areas.replaceChildren();
  const all = el('button', `wk-chip${view.area ? '' : ' on'}`, '☐ all areas'); all.type = 'button';
  all.addEventListener('click', () => setView({ ...view, area: undefined }));
  areas.append(all);
  for (const a of b.areas) {
    const ch = el('button', `wk-chip${view.area === a.slug ? ' on' : ''}`); ch.type = 'button';
    const dot = el('i'); dot.style.background = brain.colourOf(a.slug);
    ch.append(dot, document.createTextNode(` ${a.title} `), el('em', '', String(a.count)));
    ch.addEventListener('click', () => setView({ ...view, area: view.area === a.slug ? undefined : a.slug }));
    areas.append(ch);
  }
  const kinds = $('kind-chips');
  kinds.replaceChildren();
  for (const [k, text] of KINDS) {
    const n = b.nodes.filter(x => x.kind === k).length;
    const ch = el('button', `wk-chip${view.kind === k ? ' on' : ''}`); ch.type = 'button';
    ch.append(document.createTextNode(`${text} `), el('em', '', String(n)));
    ch.addEventListener('click', () => setView({ ...view, kind: view.kind === k ? undefined : k }));
    kinds.append(ch);
  }
}

function counts() {
  const b = data.brain;
  const c = $('counts');
  c.replaceChildren();
  const files = b.nodes.filter(n => n.id.startsWith('f:')).length;
  const shown = brain.visibleCount();
  const bit = (n, t) => { c.append(el('b', '', String(n)), document.createTextNode(` ${t}`)); };
  bit(b.nodes.length, 'items · '); bit(b.links.length, 'links · '); bit(files, 'files from the PC');
  if (shown !== b.nodes.length) c.append(document.createTextNode(` · ${shown} shown`));
  if (b.dropped) c.append(document.createTextNode(` · ${b.dropped} left out`));
}

function setView(v, { fit = false } = {}) {
  view = { view: VIEWS.includes(v.view) ? v.view : 'rings', names: !!v.names, motion: v.motion !== false };
  for (const k of ['area', 'kind', 'search', 'focus']) if (v[k]) view[k] = v[k];
  brain.setView(view);
  for (const t of document.querySelectorAll('.wk-tab')) t.classList.toggle('on', t.dataset.view === view.view);
  if (data && view.view !== shownView) show(view.view);
  $('t-names').classList.toggle('on', view.names);
  $('t-motion').classList.toggle('on', view.motion);
  if (document.activeElement !== $('t-search')) $('t-search').value = view.search ?? '';
  if (data) { chips(); counts(); }
  if (fit) brain.fit();
  if (!view.focus) card(null);
}

/** The layout of the current brain in one view (from the worker; kept per view). */
function placedFor(name) {
  if (!placedBy.has(name)) {
    const b = data.brain;
    const nodes = b.nodes.map(n => ({ kind: n.kind, area: n.area, layer: n.layer, links: n.links ?? 0, changed: n.changed ?? 0 }));
    const p = layout('view', { view: name, nodes, areas: b.areas.map(a => a.slug), links: b.links.map(l => [l.s, l.t]), now: Math.floor(Date.now() / 1000) });
    p.catch(() => placedBy.delete(name));
    placedBy.set(name, p);
  }
  return placedBy.get(name);
}
let showing = 0;
/** Switch the brain to another view (the last switch wins if several are in flight). */
async function show(name) {
  const ticket = ++showing;
  shownView = name;
  try {
    const p = await placedFor(name);
    if (ticket === showing) brain.setPlaced(p, name);
  } catch (e) { toast(`The ${name} view could not be laid out: ${e.message ?? e}`); }
}

// ── search: the box lights matching dots and lists the best ones; Enter flies to the first ──
let found = [];
let foundSel = 0;
function matches(q) {
  q = q.trim().toLowerCase();
  if (!q || !data) return [];
  const score = (n) => {
    const l = n.label.toLowerCase();
    if (l === q) return 0;
    if (l.startsWith(q)) return 1;
    if (l.includes(q)) return 2;
    return `${n.path} ${n.note}`.toLowerCase().includes(q) ? 3 : -1;
  };
  const rank = (n) => n.kind === 'area' ? 0 : n.kind === 'file' ? 2 : 1;
  return data.brain.nodes.filter(n => n.kind !== 'root').map(n => [score(n), n]).filter(([s]) => s >= 0)
    .sort((a, b) => a[0] - b[0] || rank(a[1]) - rank(b[1]) || a[1].label.localeCompare(b[1].label)).slice(0, 8).map(([, n]) => n);
}
function showFound() {
  const ul = $('found');
  ul.replaceChildren();
  const q = $('t-search').value.trim();
  if (!q || document.activeElement !== $('t-search')) { ul.hidden = true; return; }
  if (!found.length) { ul.append(el('li', 'none', 'Nothing matches.')); ul.hidden = false; return; }
  found.forEach((n, k) => {
    const li = el('li', k === foundSel ? 'sel' : '');
    const dot = el('i'); dot.style.background = brain.colourOf(n.area);
    li.append(dot, el('span', '', n.label.slice(0, 40)), el('small', '', n.kind === 'file' ? (n.path || '').replace(/^dan:/, '') : (brain.titleOf(n.area) || n.kind)));
    li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(n); });
    ul.append(li);
  });
  ul.hidden = false;
}
function pick(n) {
  $('found').hidden = true;
  setView({ ...view, focus: n.id });
}

// ── the side panels ──
function zoneTime(zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  return parts;
}
function clock() {
  if (!data) return;
  const zone = data.zone || undefined;
  let p;
  try { p = zoneTime(zone); } catch { p = zoneTime(undefined); }
  const t = $('today-time');
  t.replaceChildren(document.createTextNode(`${p.hour}:${p.minute}`), el('sup', '', `:${p.second}`));
  $('today-day').textContent = `${p.weekday} ${p.day} ${p.month} ${p.year}`;
  $('today-zone').textContent = (data.zone || '').replace('_', ' ').toUpperCase();
  const h = Number(p.hour) % 12, m = Number(p.minute);
  const hand = (id, deg, len) => { const a = (deg - 90) * Math.PI / 180; $(id).setAttribute('x2', String(23 + len * Math.cos(a))); $(id).setAttribute('y2', String(23 + len * Math.sin(a))); };
  hand('hand-h', (h + m / 60) * 30, 11); hand('hand-m', m * 6, 16);
  // Panel ages tick on: panels are what the server read when it sent them.
  age('p-today', 'PC', Date.now(), Infinity);
  age('p-next', 'server', data.next?.asOf, 30 * 60_000);
  age('p-activity', 'server', data.activity?.asOf, 30 * 60_000);
  age('p-jobs', 'server', data.jobs?.asOf, 30 * 60_000);
  age('p-waiting', 'server', data.waiting?.asOf, 30 * 60_000);
  age('p-routines', 'server', data.routines?.asOf, 30 * 60_000);
  status();
}

const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' });
function dayLabel(date) {
  const d = new Date(`${date}T12:00:00Z`);
  return [DAY.format(d), `${date.slice(8, 10)}.${date.slice(5, 7)}`];
}

function panels() {
  const today = data.today ?? '';
  // Next 14 days.
  const next = data.next?.items ?? [];
  $('next-count').textContent = data.next?.error ? `The to-do list could not be read: ${data.next.error}` : `${next.length} upcoming`;
  const nl = $('next-list'); nl.replaceChildren();
  for (const t of next) {
    const li = el('li', t.overdue ? 'over' : '');
    const [wd, dm] = dayLabel(t.due);
    const d = el('span', 'wk-d'); d.append(document.createTextNode(t.overdue ? 'late' : t.due === today ? 'today' : wd), el('br'), document.createTextNode(t.time ? `${dm} ${t.time}` : dm));
    const text = el('span', '', t.text);
    if (t.tag) text.append(el('span', 'wk-tag', t.tag));
    li.append(d, text); nl.append(li);
  }
  if (!next.length && !data.next?.error) nl.append(el('li', 'wk-none', 'Nothing due. Ask Dan to add a to-do with a date.'));
  // Today's routines.
  const rs = data.routines?.items ?? [];
  const ran = rs.filter(r => r.last && new Date(r.last).toDateString() === new Date().toDateString()).length;
  $('today-routines').textContent = `${ran} / ${rs.length}`;
  // Activity: the map's changes this week.
  const acts = data.activity?.items ?? [];
  $('activity-count').textContent = `${acts.length} change${acts.length === 1 ? '' : 's'} this week`;
  const al = $('activity-list'); al.replaceChildren();
  for (const a of acts.slice(0, 12)) {
    const li = el('li');
    const when = new Date(a.at);
    const d = el('span', 'wk-d'); d.append(document.createTextNode(DAY.format(when)), el('br'), document.createTextNode(when.toTimeString().slice(0, 5)));
    li.append(d, el('span', '', a.message)); al.append(li);
  }
  if (!acts.length) al.append(el('li', 'wk-none', 'No changes to the map this week.'));
  jobs();
  // Waiting.
  const wl = $('waiting-list'); wl.replaceChildren();
  for (const x of data.waiting?.items ?? []) {
    const li = el('li', '', x.what);
    li.append(el('small', '', `on ${x.who}${x.since ? ` · ${ago(x.since)}` : ''}`));
    wl.append(li);
  }
  if (!(data.waiting?.items ?? []).length) wl.append(el('li', 'ok', '✓ Nothing is waiting on you'));
  // Routines.
  $('routines-count').textContent = `${ran} of ${rs.length} ran today`;
  const tb = $('routines-list'); tb.replaceChildren();
  for (const r of rs) {
    const tr = el('tr');
    const nextAt = r.next ? new Date(r.next).toTimeString().slice(0, 5) : '—';
    const cls = r.outcome === 'ran' ? 'ok' : r.outcome === 'failed' ? 'bad' : r.outcome ? 'wait' : '';
    const st = el('span', `wk-st ${cls}`, r.outcome === 'ran' ? 'ok' : r.outcome ?? 'next');
    if (r.note) st.title = r.note;
    const name = el('td', '', r.name); name.title = r.when;
    const td = el('td'); td.append(st);
    tr.append(el('td', '', nextAt), name, td); tb.append(tr);
  }
  if (!rs.length) { const tr = el('tr'); const td = el('td', 'wk-none', 'No routines yet.'); td.colSpan = 3; tr.append(td); tb.append(tr); }
}

// Alfred's jobs: what each is doing now, its steps, tests and where it stopped. Text only
// (textContent): job text comes from Alfred's worker and is never read as markup.
const JOB_STATE = { discussing: 'talking', awaiting_review: 'your yes', approved: 'approved', building: 'building', testing: 'testing', pushing: 'pushing', checking: 'checks', done: 'done', failed: 'failed', cancelled: 'stopped' };
const STEP_MARK = { d: '✓', r: '●', p: '○' };
function jobs() {
  const list = $('jobs-list'); list.replaceChildren();
  const part = data.jobs ?? {};
  const items = part.items ?? [];
  const live = items.filter(j => j.section !== 'recent');
  $('jobs-count').textContent = part.off ? 'Alfred is off on this server.' : live.length ? `${live.length} live · ${items.length - live.length} finished` : items.length ? 'Nothing running now' : '';
  if (part.off) return;
  if (!items.length) { list.append(el('li', 'wk-none', 'No jobs yet. Ask Dan to give Alfred a job.')); return; }
  for (const j of items) {
    const stateCls = j.failure || j.state === 'failed' ? 'bad' : j.section === 'waiting' ? 'wait' : j.section === 'running' ? 'run' : 'ok';
    const li = el('li', `wk-job ${j.section}`);
    const head = el('div', 'wk-job-h');
    head.append(el('b', '', j.id), el('span', 'wk-job-what', j.what), el('span', `wk-st ${stateCls}`, JOB_STATE[j.state] ?? j.state));
    head.title = j.what;
    li.append(head);
    if (j.section === 'recent') {
      const bits = [ago(j.at)];
      if (j.pr) bits.push(`PR ${j.pr}`);
      if (typeof j.spent === 'number') bits.push(`$${j.spent.toFixed(2)}`);
      li.append(el('small', '', bits.join(' · ')));
      if (j.failure?.error) li.append(el('div', 'wk-job-err', j.failure.error));
      list.append(li); continue;
    }
    const meta = [];
    if (typeof j.spent === 'number') meta.push(typeof j.budget === 'number' ? `$${j.spent.toFixed(2)} of $${j.budget}` : `$${j.spent.toFixed(2)}`);
    if (j.pr) meta.push(`PR ${j.pr}`);
    meta.push(ago(j.at));
    li.append(el('small', '', meta.join(' · ')));
    if (j.ask) li.append(el('div', 'wk-job-ask', j.ask));
    // Steps: done ones before the window fold into "+N done", then a window round the current one.
    const steps = j.steps ?? [], st = j.stepState ?? [];
    if (steps.length) {
      const doneN = st.filter(s => s === 'd').length;
      let cur = st.indexOf('r'); if (cur < 0) cur = st.indexOf('p'); if (cur < 0) cur = steps.length;
      const from = Math.max(0, Math.min(cur, steps.length) - 1), to = Math.min(steps.length, from + 5);
      const ul = el('ul', 'wk-steps');
      const hiddenDone = st.slice(0, from).filter(s => s === 'd').length;
      if (hiddenDone) ul.append(el('li', 'd more', `✓ +${hiddenDone} done`));
      for (let i = from; i < to; i++) ul.append(el('li', st[i] ?? 'p', `${STEP_MARK[st[i]] ?? '○'} ${steps[i]}`));
      if (to < steps.length) ul.append(el('li', 'p more', `○ +${steps.length - to} more`));
      ul.title = `${doneN} of ${steps.length} steps done`;
      li.append(ul);
    }
    if (j.action) li.append(el('div', 'wk-job-now', `Now: ${j.action}`));
    if (j.helpers) li.append(el('div', 'wk-job-now', `Helpers: ${j.helpers}`));
    if (j.tests) {
      const last = j.tests.last ? ` · last ${j.tests.lastPass ? 'passed' : 'failed'}: ${j.tests.last}` : '';
      li.append(el('div', `wk-job-tests ${j.tests.lastPass === false ? 'bad' : j.tests.lastPass ? 'ok' : ''}`, `Tests: ${j.tests.passed} passed · ${j.tests.failed} failed${last}`));
    }
    if (j.failure) {
      const f = el('div', 'wk-job-fail');
      if (j.failure.step) f.append(el('b', '', `Stopped at: ${j.failure.step}`));
      if (j.failure.error) f.append(el('div', '', j.failure.error));
      if (j.failure.log) f.append(el('pre', '', j.failure.log));
      li.append(f);
    }
    list.append(li);
  }
}

function status() {
  const s = data.status ?? {};
  const set = (id, text, cls) => { const e = $(id); e.className = `wk-s ${cls}`; e.querySelector('span').textContent = `· ${text}`; };
  set('s-brain', s.builtAt ? `built ${ago(s.builtAt)} ago` : 'not built yet', !s.builtAt ? 'off' : Date.now() - s.builtAt > 26 * 3600_000 ? 'warn' : '');
  set('s-pc', s.pc ? `${s.walked} folder${s.walked === 1 ? '' : 's'} listed` : 'offline at build', s.pc ? '' : 'off');
  const probs = (s.errors ?? 0) + (s.warnings ?? 0);
  set('s-map', s.checkedAt ? `checked ${ago(s.checkedAt)} ago${probs ? ` · ${probs} to fix` : ''}` : 'not checked yet', probs ? 'warn' : s.checkedAt ? '' : 'off');
  $('s-built').textContent = `${s.areas ?? 0} AREAS · ${s.entries ?? 0} THINGS`;
}

// ── loading ──
async function load() {
  let w;
  try { w = await invoke('window_content'); } catch { toast('This window has no content.'); return; }
  const d = w.work?.data;
  if (!d) { toast('This window has no work data.'); return; }
  data = d;
  shownAt = Date.now();
  const b = data.brain ?? { nodes: [], links: [], areas: [] };
  data.brain = b;
  const key = JSON.stringify([b.nodes.length, b.links.length, data.status?.builtAt, b.areas.map(a => a.slug)]);
  const empty = $('empty');
  if (b.nodes.length <= 1) {
    empty.textContent = 'The brain is empty: the work map has no areas yet. Ask Dan to set up your work map ("let\'s map my work"), then "refresh the work window".';
    empty.hidden = false;
  } else empty.hidden = true;
  const cmd = w.work?.cmd;
  if (key !== layoutKey) {
    placedBy.clear();
    layoutKey = key;
    const want = VIEWS.includes((cmd?.view ?? data.view ?? view).view) ? (cmd?.view ?? data.view ?? view).view : 'rings';
    try {
      brain.setBrain(b, await placedFor(want), want);
      shownView = want;
    } catch (e) { toast(`The brain could not be laid out: ${e.message ?? e}`); }
  }
  setView(cmd?.view ?? data.view ?? view, { fit: !!cmd?.fit });
  panels();
  clock();
}

// ── controls ──
window.DanWindow.moveBy($('status'));
window.DanWindow.moveBy($('title'));
const ctl = window.DanWindow.controls();
if (ctl) $('winctl').append(ctl);
$('t-names').addEventListener('click', () => setView({ ...view, names: !view.names }));
$('t-motion').addEventListener('click', () => setView({ ...view, motion: !view.motion }));
$('t-fit').addEventListener('click', () => brain.fit());
$('t-full').addEventListener('click', () => { $('lay').classList.toggle('full'); $('t-full').classList.toggle('on'); });
let searchTimer = 0;
$('t-search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  found = matches(e.target.value); foundSel = 0; showFound();
  searchTimer = setTimeout(() => setView({ ...view, search: e.target.value.trim().slice(0, 60) || undefined }), 150);
});
$('t-search').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (found.length) { foundSel = (foundSel + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length; showFound(); }
  } else if (e.key === 'Enter' && found[foundSel]) { e.preventDefault(); pick(found[foundSel]); }
});
$('t-search').addEventListener('focus', showFound);
$('t-search').addEventListener('blur', () => { $('found').hidden = true; });
for (const t of document.querySelectorAll('.wk-tab')) t.addEventListener('click', () => setView({ ...view, view: t.dataset.view }));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('t-search').value = ''; setView({ ...view, search: undefined, focus: undefined }); } });

listen('content-updated', load);
listen('work-cmd', ({ payload }) => { if (payload?.view) setView(payload.view, { fit: !!payload.fit }); });
// For the page tests and Dan's helpers: where a dot is on screen now (read-only).
window.WorkWindow = { screenOf: (id) => brain.screenOf(id) };
setInterval(clock, 1000);
load();
