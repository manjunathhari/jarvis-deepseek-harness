// The artefact tray (docs/conversations.md), shared by the phone page and the PC orb.
//
// A drawer from the left edge that answers "what came out of this conversation?": this
// conversation's artefacts (children one level under their parent, the user's deletions in a
// fold of their own), then the earlier conversations, filed by date: Today, Yesterday and This
// week open, then a fold per month of this year and per earlier year (months inside), with
// conversations that made nothing in a "Quick chats" fold of their own. Conversations Dan's
// announcements started (reminders, Alfred, helpers) are one row per source. Then one
// "+ New conversation" button, and how long a quiet gap starts a new one by itself.
// Conversations carry a topic (Dan suggests one with a title when a conversation goes quiet; the
// user's own choice always wins): chips filter the list by topic, and the topic list is the
// user's to edit. Pinned conversations head the list; ones untouched for 90 days (or archived by
// hand) wait in an Archive fold at the bottom, still found by the search. Long-press (phone),
// right-click (PC) or ⋯ on a conversation: pin, rename, topic, archive. Artefacts can be starred:
// starred ones head the Artefacts tab.
// A search box at the top finds artefacts (by title and the words inside), conversations and
// lines said, in all conversations; the Artefacts tab lists every artefact by kind.
// Three layouts (setLayout):
//   overlay  the phone: a drawer from the left edge over the page, with a dim backdrop.
//   dock     the PC's full view: a column docked at the right edge, open by default; closing
//            folds it to a thin rail that opens it again. Opening an artefact leaves it open.
//   side     the PC's normal view: pulled out beside the orb (the app widens the window first,
//            through opts.beforeOpen, and narrows it again in opts.afterClose).
//
// Everything here is the user's own action: the server's `tray` frame is drawn as it comes,
// and taps go back as `tray.do` (the app's tray_action command). Nothing asks "are you sure":
// a delete is only a mark the server keeps, and Restore undoes it.
(function (root) {
  const KIND_ICON = { app: '▣', document: '▤', picture: '◇', diagram: '◈', code: '⟨⟩', note: '📝' };
  /** Action chips (what Dan did besides artefacts, relay actions.ts): one icon per kind. */
  const ACTION_ICON = { web: '🌐', search: '🔎', note: '📝', file: '💾', document: '📚', room: '☀️', work: '🧭', video: '▶️', reminder: '⏰', todo: '✅' };
  const DAY = 86_400_000;
  const KIND_NAME = { document: 'Documents', diagram: 'Diagrams', picture: 'Pictures', app: 'Apps', code: 'Code', note: 'Notes' };
  const SOURCE_NAME = { reminder: 'Reminders', alfred: "Alfred's jobs", helper: 'Helpers' };
  const GAP_CHOICES = [0, 1, 3, 6, 12];

  /** Midnight today, local time. */
  function midnight(now = Date.now()) { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
  /** "YYYY-MM" of a time, local (the server counts older months in the user's zone, the same one). */
  function monthOf(at) { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
  function monthName(month, withYear) {
    const [y, m] = month.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString([], withYear ? { month: 'long', year: 'numeric' } : { month: 'long' });
  }

  /**
   * Earlier conversations filed by date (newest first): Today, Yesterday, This week, then each
   * month of this year, then each earlier year with its months. `older` adds months the server
   * only counted. Announcement-started rows (a source) are left out: they go in series.
   */
  function fileByDate(rows, older = [], now = Date.now()) {
    const today = midnight(now);
    const year = new Date(now).getFullYear();
    const groups = [];
    const day = (key, label, from, to) => {
      const list = rows.filter((c) => !c.source && c.updated >= from && c.updated < to);
      if (list.length) groups.push({ key, label, rows: list, count: list.length, open: true });
    };
    day('today', 'Today', today, Infinity);
    day('yesterday', 'Yesterday', today - DAY, today);
    day('week', 'This week', today - 7 * DAY, today - DAY);
    const months = new Map();
    for (const c of rows) {
      if (c.source || c.updated >= today - 7 * DAY) continue;
      const m = monthOf(c.updated);
      if (!months.has(m)) months.set(m, { rows: [], extra: 0 });
      months.get(m).rows.push(c);
    }
    for (const o of older) {
      if (!months.has(o.month)) months.set(o.month, { rows: [], extra: 0 });
      months.get(o.month).extra += o.count;
    }
    const years = new Map();
    for (const m of [...months.keys()].sort().reverse()) {
      const v = months.get(m);
      const g = { key: `m:${m}`, month: m, label: monthName(m, false), rows: v.rows, count: v.rows.length + v.extra, more: v.extra > 0, open: false };
      const y = Number(m.slice(0, 4));
      if (y === year) groups.push(g);
      else {
        if (!years.has(y)) { const yg = { key: `y:${y}`, label: String(y), months: [], count: 0, open: false }; years.set(y, yg); groups.push(yg); }
        years.get(y).months.push(g);
        years.get(y).count += g.count;
      }
    }
    return groups;
  }

  /** Announcement-started conversations, one series per source, newest first. */
  function series(rows) {
    const by = new Map();
    for (const c of rows) {
      if (!c.source) continue;
      if (!by.has(c.source)) by.set(c.source, []);
      by.get(c.source).push(c);
    }
    return [...by].map(([source, list]) => ({ source, label: SOURCE_NAME[source] ?? source, rows: list, updated: list[0].updated }))
      .sort((a, b) => b.updated - a.updated);
  }

  /** The words of a query, lower case (as the server splits them). */
  function words(q) { return String(q ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1).slice(0, 12); }

  /** Text with each query word (as a word start) marked, as DOM nodes. */
  function highlight(text, q) {
    const ws = words(q).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const frag = document.createDocumentFragment();
    if (!ws.length) { frag.append(text); return frag; }
    const re = new RegExp(`(?<![\\p{L}\\p{N}])(${ws.join('|')})`, 'giu');
    let at = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > at) frag.append(text.slice(at, m.index));
      const mk = document.createElement('mark');
      mk.className = 'hit';
      mk.textContent = m[0];
      frag.append(mk);
      at = m.index + m[0].length;
    }
    if (at < text.length) frag.append(text.slice(at));
    return frag;
  }

  /** "09:41" today, "Yesterday 19:20", "Tue 9 Dec" before that. */
  function when(at, now = Date.now()) {
    const d = new Date(at);
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    if (at >= today.getTime()) return time;
    if (at >= today.getTime() - DAY) return `Yesterday ${time}`;
    return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  }

  /** Roots in order, each followed by its children (one level only). */
  function nest(items) {
    const ids = new Set(items.map((a) => a.artifactId));
    const roots = items.filter((a) => !a.parentId || !ids.has(a.parentId));
    const out = [];
    for (const r of roots) {
      out.push({ a: r, child: false });
      for (const c of items) if (c.parentId === r.artifactId) out.push({ a: c, child: true });
    }
    return out;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /**
   * opts: host (where the drawer is drawn), button (opens it; holds a .badge), titleEl (the
   * conversation's title; tap to rename), invoke, openArtifact(item) (the page opens or brings
   * forward the card/window), onConversation(id) (the conversation changed), toast(text),
   * edgeSwipe (phone: a swipe in from the left edge opens it). `button` may be a list (each
   * one toggles it and carries a badge). beforeOpen() (async; false cancels) runs before it
   * opens, afterClose() once it has closed, onState({ layout, side, open }) after any change.
   * findLine(id) returns the chat element of a line (`<requestId>:me` / `:dan`), or nothing:
   * Dan's reply then carries a chip for each artefact its request made or changed, and an
   * artefact's "from" line in the tray scrolls the chat back to the request that made it
   * (beforeJump(), async, first brings the chat into view; false cancels).
   */
  function create(opts) {
    const { host, titleEl, invoke } = opts;
    const buttons = [].concat(opts.button ?? []).filter(Boolean);
    let tray = null;
    let showDeleted = false;
    let isOpen = false;
    let menu = null;
    let layout = 'overlay';
    let side = 'left';
    let opening = null;
    // Search and the Artefacts tab (tray.found from the server), and the date folds.
    let tab = 'conv';
    let query = '';
    let kind = '';
    let found = null;
    let lib = null;
    const openFolds = new Set();
    const monthRows = new Map();
    let pendingLine = null;
    let searchTimer = null;
    // Topics, pins and the Archive.
    let topicFilter = '';
    let topicEdit = false;
    let archivedRows = null;

    const backdrop = el('div', 'tray-backdrop');
    backdrop.hidden = true;
    const drawer = el('aside', 'tray');
    drawer.hidden = true;
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', 'Tray');
    const head = el('div', 'tray-head');
    const h = el('div', 't', 'Tray');
    const x = el('button', 'x');
    x.type = 'button';
    head.append(h, x);
    // The folded tray in the docked layout: a thin rail with the tray icon and the count.
    const rail = el('button', 'tray-rail');
    rail.type = 'button';
    rail.hidden = true;
    rail.title = 'Tray (Ctrl+B)';
    rail.setAttribute('aria-label', 'Open the tray');
    rail.innerHTML = '<span class="b"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><span class="badge" hidden>0</span></span><span class="v">Tray</span>';
    // Quiet line icons, as on Dan's other windows: ✕ closes, » folds the docked tray.
    const X_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    const FOLD_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 2.5L6 6l-3.5 3.5M6.5 2.5L10 6l-3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    function showX() {
      x.innerHTML = layout === 'dock' ? FOLD_ICON : X_ICON;
      x.setAttribute('aria-label', layout === 'dock' ? 'Fold the tray' : 'Close the tray');
      x.title = layout === 'dock' ? 'Fold (Ctrl+B)' : 'Close (Esc)';
    }
    showX();
    const body = el('div', 'tray-body');
    // The search box and the two tabs stay put above the list while it scrolls.
    const tools = el('div', 'tray-tools');
    const search = el('label', 'tray-search');
    const glass = el('span', 'g');
    glass.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.6" stroke="currentColor" stroke-width="1.6"/><path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    const input = el('input', 'q');
    input.type = 'search';
    input.placeholder = 'Search everything';
    input.maxLength = 200;
    input.setAttribute('aria-label', 'Search conversations and artefacts');
    const clear = el('button', 'clr');
    clear.type = 'button';
    clear.hidden = true;
    clear.setAttribute('aria-label', 'Clear the search');
    clear.innerHTML = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    const keyHint = el('span', 'k', 'Ctrl K');
    keyHint.hidden = !opts.shortcut;
    search.append(glass, input, clear, keyHint);
    const tabs = el('div', 'tray-tabs');
    tabs.setAttribute('role', 'tablist');
    const tabBtn = (id, label) => {
      const b = el('button', 'tab', label);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.dataset.tab = id;
      b.addEventListener('click', () => setTab(id));
      tabs.append(b);
      return b;
    };
    const convTab = tabBtn('conv', 'Conversations');
    const artTab = tabBtn('art', 'Artefacts');
    tools.append(search, tabs);
    const foot = el('div', 'tray-foot');
    const newBtn = el('button', 'new-conv', '+ New conversation');
    newBtn.type = 'button';
    foot.append(newBtn);
    drawer.append(head, tools, body, foot);
    host.append(backdrop, drawer, rail);

    const act = (action, args = {}) => invoke('tray_action', { action, ...args }).catch((e) => opts.toast?.(String(e)));

    const persistent = () => layout !== 'overlay';
    const state = () => opts.onState?.({ layout, side, open: isOpen });

    async function open() {
      if (isOpen || opening) return;
      if (opts.beforeOpen) {
        opening = Promise.resolve(opts.beforeOpen()).catch(() => false);
        const ok = await opening;
        opening = null;
        if (ok === false) return;
      }
      isOpen = true;
      backdrop.hidden = layout !== 'overlay';
      drawer.hidden = false;
      rail.hidden = true;
      render();
      state();
      requestAnimationFrame(() => { backdrop.classList.add('on'); drawer.classList.add('on'); });
      act('get');
    }
    function close(quiet = false) {
      if (!isOpen) return;
      isOpen = false;
      closeMenu();
      backdrop.classList.remove('on');
      drawer.classList.remove('on');
      rail.hidden = layout !== 'dock';
      state();
      setTimeout(() => {
        if (isOpen) return;
        backdrop.hidden = true;
        drawer.hidden = true;
        if (!quiet) opts.afterClose?.();
      }, layout === 'dock' ? 0 : 200);
    }
    const toggle = () => (isOpen ? close() : open());

    /** Change layout: 'overlay', 'dock' or 'side' (with side 'left' or 'right'). Closes it quietly first. */
    function setLayout(next, nextSide = side) {
      if (next === layout && nextSide === side && !isOpen) return;
      if (isOpen) {
        isOpen = false;
        closeMenu();
        backdrop.classList.remove('on');
        drawer.classList.remove('on');
        backdrop.hidden = true;
        drawer.hidden = true;
      }
      layout = next;
      side = nextSide === 'right' ? 'right' : 'left';
      drawer.classList.toggle('dock', layout === 'dock');
      drawer.classList.toggle('side', layout === 'side');
      drawer.classList.toggle('right', layout === 'side' && side === 'right');
      rail.hidden = layout !== 'dock';
      showX();
      state();
    }

    function closeMenu() { menu?.remove(); menu = null; }
    function showMenu(item, row) {
      closeMenu();
      menu = el('div', 'row-menu');
      menu.setAttribute('role', 'menu');
      const v = item.versions > 1 ? ` · v1–v${item.version} kept` : '';
      menu.append(el('div', 'hint', `${item.title} · v${item.version}${v}`));
      const add = (label, cls, fn) => {
        const b = el('button', cls, label);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        b.addEventListener('click', () => { closeMenu(); fn(); });
        menu.append(b);
      };
      if (item.deletedAt) {
        add('Restore', '', () => act('restore', { artifactId: item.artifactId }));
      } else {
        add('Open', '', () => openItem(item));
        add(item.starred ? '☆ Unstar' : '★ Star', '', () => act(item.starred ? 'unstar' : 'star', { artifactId: item.artifactId }));
        add('Delete', 'del', () => act('delete', { artifactId: item.artifactId }));
        menu.append(el('div', 'hint', 'Deleted things stay findable under "Deleted by you" in this conversation.'));
      }
      placeMenu(row);
    }
    function placeMenu(row) {
      drawer.append(menu);
      const r = row.getBoundingClientRect();
      const d = drawer.getBoundingClientRect();
      const top = Math.min(r.bottom - d.top + 4, d.height - menu.offsetHeight - 8);
      menu.style.top = `${Math.max(8, top)}px`;
    }

    /** A conversation's menu: pin, rename, topic, archive. */
    function showConvMenu(c, row) {
      closeMenu();
      menu = el('div', 'row-menu conv-menu');
      menu.setAttribute('role', 'menu');
      menu.dataset.conv = c.id;
      menu.append(el('div', 'hint', c.title));
      const add = (label, cls, fn, box = menu) => {
        const b = el('button', cls, label);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        b.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
        box.append(b);
        return b;
      };
      add(c.pinned ? 'Unpin' : '📌 Pin to the top', 'pin', () => act(c.pinned ? 'unpin' : 'pin', { conversationId: c.id }));
      add('Rename', 'ren', () => renameRow(c));
      menu.append(el('div', 'hint', 'Topic'));
      const chips = el('div', 'menu-topics');
      for (const t of tray?.topics ?? []) {
        const b = add(t, `chip${c.topic === t ? ' on' : ''}`, () => act('topic', { conversationId: c.id, topic: t }), chips);
        b.dataset.topic = t;
      }
      const none = add('None', `chip${c.topic ? '' : ' on'}`, () => act('topic', { conversationId: c.id, topic: '' }), chips);
      none.dataset.topic = '';
      menu.append(chips);
      if (!c.current) {
        add(c.archived ? 'Take out of the Archive' : '🗄 Archive', 'arch', () => act(c.archived ? 'unarchive' : 'archive', { conversationId: c.id }));
        if (!c.archived) menu.append(el('div', 'hint', 'Archived conversations wait at the bottom of the list; the search still finds them.'));
      }
      placeMenu(row);
    }

    /** Rename a conversation in its row (the current one is renamed at the title instead). */
    function renameRow(c) {
      if (c.current || c.id === tray?.conversation.id) { rename(); return; }
      const row = body.querySelector(`.conv-row[data-conv="${c.id}"]`);
      const ti = row?.querySelector('.ti');
      if (!ti) return;
      const inp = el('input', 'conv-rename');
      inp.maxLength = 40;
      inp.value = c.title;
      inp.setAttribute('aria-label', 'Conversation name');
      ti.replaceChildren(inp);
      inp.focus();
      inp.select();
      let done = false;
      const finish = (save) => {
        if (done) return;
        done = true;
        const t = inp.value.trim();
        if (save && t && t !== c.title) { c.title = t; act('rename', { conversationId: c.id, title: t }); }
        ti.textContent = c.title;
      };
      inp.addEventListener('click', (e) => e.stopPropagation());
      inp.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        if (e.key === 'Escape') finish(false);
      });
      inp.addEventListener('blur', () => finish(true));
    }

    /** Long-press (touch) or right-click opens a menu; returns whether the last press opened it. */
    function pressMenu(row, show) {
      let timer = null;
      const st = { pressed: false };
      row.addEventListener('pointerdown', (e) => {
        st.pressed = false;
        if (e.pointerType !== 'touch') return;
        timer = setTimeout(() => { st.pressed = true; navigator.vibrate?.(12); show(); }, 480);
      });
      const cancel = () => clearTimeout(timer);
      row.addEventListener('pointerup', cancel);
      row.addEventListener('pointercancel', cancel);
      row.addEventListener('pointermove', (e) => { if (Math.abs(e.movementY) > 4) cancel(); });
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); show(); });
      return st;
    }

    function openItem(item) {
      if (!persistent()) close();
      opts.openArtifact(item);
    }

    function artRow(item, child) {
      const row = el('div', `art-row${child ? ' child' : ''}${item.deletedAt ? ' gone' : ''}`);
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.dataset.id = item.artifactId;
      const ic = el('span', 'ic', KIND_ICON[item.kind] ?? '▣');
      ic.setAttribute('aria-hidden', 'true');
      const tx = el('span', 'tx');
      const ati = el('div', 'ti', item.title);
      if (item.starred) ati.prepend(el('span', 'star', '★'));
      tx.append(ati, el('div', 'sub', item.deletedAt
        ? `${item.kind} · ${when(item.created)} · deleted ${when(item.deletedAt)}`
        : `${item.kind} · ${when(item.created)}`));
      if (item.request && item.requestId) {
        const from = el('button', 'from');
        from.type = 'button';
        from.title = `“${item.request}” (show it in the chat)`;
        from.append(el('span', 'arr', '↳'), el('span', 'q', `“${item.request}”`));
        from.addEventListener('click', (e) => { e.stopPropagation(); jumpTo(item.requestId); });
        tx.append(from);
      }
      row.append(ic, tx);
      if (item.deletedAt) {
        const rb = el('button', 'restore', 'Restore');
        rb.type = 'button';
        rb.addEventListener('click', (e) => { e.stopPropagation(); act('restore', { artifactId: item.artifactId }); });
        row.append(rb);
      } else {
        row.append(el('span', 'ver', `v${item.version}`));
        const more = el('button', 'more', '⋯');
        more.type = 'button';
        more.title = 'More';
        more.setAttribute('aria-label', `More for ${item.title}`);
        more.addEventListener('click', (e) => { e.stopPropagation(); showMenu(item, row); });
        row.append(more);
        row.addEventListener('click', () => { if (!press.pressed) openItem(item); });
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter') openItem(item); if (e.key === 'Delete') act('delete', { artifactId: item.artifactId }); });
      }
      // Long-press (phone) or right-click (PC) for the menu.
      const press = pressMenu(row, () => showMenu(item, row));
      return row;
    }

    function convRow(c, inner = false, fromSearch = false) {
      const b = el('button', `conv-row${inner ? ' inner' : ''}`);
      b.type = 'button';
      b.dataset.conv = c.id;
      const sub = el('div', 'sub', `${when(c.updated)} · `);
      sub.append(el('b', null, String(c.count)), document.createTextNode(c.count === 1 ? ' artefact' : ' artefacts'));
      if (c.current) sub.append(document.createTextNode(' · open now'));
      if (c.archived) sub.append(document.createTextNode(' · archived'));
      if (c.topic) sub.append(el('span', 'topic', c.topic));
      const ti = el('div', 'ti');
      if (fromSearch) ti.append(highlight(c.title, query)); else ti.textContent = c.title;
      const more = el('span', 'more', '⋯');
      more.setAttribute('role', 'button');
      more.setAttribute('aria-label', `More for ${c.title}`);
      more.title = 'Pin, rename, topic, archive';
      b.append(ti, sub, more);
      const press = pressMenu(b, () => showConvMenu(c, b));
      b.addEventListener('click', (e) => {
        if (press.pressed) return;
        if (e.target.closest?.('.more')) { e.stopPropagation(); showConvMenu(c, b); return; }
        if (e.target.closest?.('input')) return;
        if (!persistent()) close();
        if (c.id !== tray?.conversation.id) act('open', { conversationId: c.id });
      });
      return b;
    }

    function render() {
      if (!isOpen) return;
      closeMenu();
      convTab.classList.toggle('on', tab === 'conv' && !query);
      artTab.classList.toggle('on', tab === 'art' && !query);
      convTab.setAttribute('aria-selected', String(tab === 'conv'));
      artTab.setAttribute('aria-selected', String(tab === 'art'));
      search.classList.toggle('on', query !== '');
      clear.hidden = query === '';
      keyHint.hidden = !opts.shortcut || query !== '';
      const f = document.createDocumentFragment();
      if (query) renderFound(f);
      else if (tab === 'art') renderLibrary(f);
      else renderConversations(f);
      const top = body.scrollTop;
      body.replaceChildren(f);
      body.scrollTop = top;
    }

    function renderConversations(f) {
      const live = (tray?.artifacts ?? []).filter((a) => !a.deletedAt);
      const gone = (tray?.artifacts ?? []).filter((a) => a.deletedAt);
      const sec = el('div', 'tray-sec', 'This conversation ');
      sec.append(el('span', 'n', String(live.length)));
      if (tray) {
        // The current conversation's topic: tap to choose one.
        const cur = { ...tray.conversation, topic: tray.topic, current: true, count: live.length };
        const tb = el('button', `cur-topic${tray.topic ? '' : ' none'}`, tray.topic ?? '+ topic');
        tb.type = 'button';
        tb.title = 'Choose this conversation\'s topic';
        tb.addEventListener('click', (e) => { e.stopPropagation(); showConvMenu(cur, sec); });
        sec.append(tb);
      }
      f.append(sec);
      if (!tray) {
        f.append(el('div', 'empty-tray', 'Loading…'));
      } else if (live.length === 0) {
        f.append(el('div', 'empty-tray', 'Nothing made in this conversation yet. Anything Dan builds here (a document, a diagram, an app) will appear in this list.'));
      }
      for (const { a, child } of nest(live)) f.append(artRow(a, child));
      if (gone.length > 0) {
        const t = el('button', 'deleted-toggle', showDeleted ? `Deleted by you (${gone.length}) ⌄` : `Deleted by you (${gone.length}) ›`);
        t.type = 'button';
        t.setAttribute('aria-expanded', String(showDeleted));
        t.addEventListener('click', () => { showDeleted = !showDeleted; render(); });
        f.append(t);
        if (showDeleted) for (const a of gone) f.append(artRow(a, false));
      }
      const byTopic = (list) => (topicFilter ? list.filter((c) => c.topic === topicFilter) : list);
      const pinned = byTopic(tray?.pinned ?? []);
      const earlier = byTopic(tray?.conversations ?? []);
      // Months the server only counted can't be filtered here; the search finds those.
      const older = topicFilter ? [] : tray?.older ?? [];
      const archivedCount = tray?.archivedCount ?? 0;
      const any = (tray?.pinned ?? []).length + (tray?.conversations ?? []).length + (tray?.older ?? []).length + archivedCount > 0;
      if (any) {
        f.append(el('div', 'tray-sec gap', 'Earlier conversations'));
        f.append(topicEdit ? topicEditor() : topicChips());
        if (topicFilter && pinned.length + earlier.length === 0) f.append(el('div', 'empty-tray', `No ${topicFilter} conversations in the list yet. The search finds older ones.`));
        if (pinned.length) {
          f.append(foldRow('pinned', '📌 Pinned', pinned.length, 'pinned', true));
          if (!openFolds.has('shut:pinned')) for (const c of pinned) f.append(convRow(c));
        }
        for (const sr of series(earlier)) {
          const key = `s:${sr.source}`;
          f.append(foldRow(key, `🔁 ${sr.label}`, sr.rows.length, 'series'));
          if (openFolds.has(key)) for (const c of sr.rows) f.append(convRow(c, true));
        }
        for (const g of fileByDate(earlier, older)) {
          if (g.months) {
            f.append(foldRow(g.key, g.label, g.count));
            if (openFolds.has(g.key)) for (const m of g.months) renderMonth(f, m, true);
          } else if (g.month) {
            renderMonth(f, g, false);
          } else {
            f.append(foldRow(g.key, g.label, g.count, '', true));
            if (!openFolds.has(`shut:${g.key}`)) for (const c of g.rows) f.append(convRow(c));
          }
        }
        if (archivedCount > 0) {
          f.append(foldRow('archive', '🗄 Archive', archivedCount, 'archive'));
          if (openFolds.has('archive')) {
            if (!archivedRows) f.append(el('div', 'fold-wait', 'Loading…'));
            else {
              const rows = byTopic(archivedRows);
              if (!rows.length) f.append(el('div', 'fold-wait', topicFilter ? `No ${topicFilter} conversations here.` : 'Nothing here.'));
              for (const c of rows) f.append(convRow(c, true));
            }
          }
        }
      }
      if (tray) f.append(gapLine());
    }

    /** One month fold: its conversations with artefacts, then its quick chats in a fold of their own. */
    function renderMonth(f, g, inner) {
      f.append(foldRow(g.key, g.label, g.count, inner ? 'inner' : ''));
      if (!openFolds.has(g.key)) return;
      let rows = g.rows;
      if (g.more) {
        const got = monthRows.get(g.month);
        if (!got) { f.append(el('div', `fold-wait${inner ? ' inner' : ''}`, 'Loading…')); return; }
        const ids = new Set(rows.map((c) => c.id));
        rows = [...rows, ...got.filter((c) => !ids.has(c.id) && !c.source)].sort((a, b) => b.updated - a.updated);
      }
      const made = rows.filter((c) => c.count > 0);
      const quick = rows.filter((c) => c.count === 0);
      for (const c of made) f.append(convRow(c, inner));
      if (quick.length) {
        const qk = `q:${g.month}`;
        if (made.length === 0) { for (const c of quick) f.append(convRow(c, inner)); return; }
        f.append(foldRow(qk, 'Quick chats, nothing made', quick.length, `quick${inner ? ' inner' : ''}`));
        if (openFolds.has(qk)) for (const c of quick) f.append(convRow(c, true));
      }
    }

    /** A fold's heading: tap to open or close. `openByDefault` folds start open (Today, This week). */
    function foldRow(key, label, count, cls = '', openByDefault = false) {
      const isOpenNow = openByDefault ? !openFolds.has(`shut:${key}`) : openFolds.has(key);
      const b = el('button', `fold${cls ? ` ${cls}` : ''}`);
      b.type = 'button';
      b.dataset.fold = key;
      b.setAttribute('aria-expanded', String(isOpenNow));
      b.append(el('span', 'a', isOpenNow ? '⌄' : '›'), el('span', 'l', label), el('span', 'c', String(count)));
      b.addEventListener('click', () => {
        if (openByDefault) { if (openFolds.has(`shut:${key}`)) openFolds.delete(`shut:${key}`); else openFolds.add(`shut:${key}`); }
        else if (openFolds.has(key)) openFolds.delete(key);
        else {
          openFolds.add(key);
          if (key === 'archive') { archivedRows = null; act('archived'); }
          const month = key.startsWith('m:') ? key.slice(2) : null;
          if (month && (tray?.older ?? []).some((o) => o.month === month) && !monthRows.has(month)) act('month', { month });
        }
        render();
      });
      return b;
    }

    /** Chips under "Earlier conversations": All, each topic, and the pencil that edits the list. */
    function topicChips() {
      const box = el('div', 'chips topics');
      const chip = (label, t) => {
        const b = el('button', `chip${topicFilter === t ? ' on' : ''}`, label);
        b.type = 'button';
        b.dataset.topic = t;
        b.addEventListener('click', () => { topicFilter = topicFilter === t ? '' : t; render(); });
        box.append(b);
      };
      chip('All', '');
      for (const t of tray?.topics ?? []) chip(t, t);
      const ed = el('button', 'chip edit', '✎');
      ed.type = 'button';
      ed.title = 'Edit the topics';
      ed.setAttribute('aria-label', 'Edit the topics');
      ed.addEventListener('click', () => { topicEdit = true; render(); });
      box.append(ed);
      return box;
    }

    /** The topic list, the user's to change: each change is saved as it is made. */
    function topicEditor() {
      const list = [...(tray?.topics ?? [])];
      const box = el('div', 'topic-edit');
      box.append(el('div', 'hint', 'Your topics. Dan picks one of these for each conversation; your own choice is never changed.'));
      const save = (next) => act('topics', { topics: next });
      list.forEach((t, i) => {
        const line = el('div', 'te-row');
        const inp = el('input', 'te-name');
        inp.maxLength = 24;
        inp.value = t;
        inp.setAttribute('aria-label', `Rename ${t}`);
        const commit = () => {
          const v = inp.value.trim();
          if (!v || v === t) { inp.value = t; return; }
          if (list.some((o, j) => j !== i && o.toLowerCase() === v.toLowerCase())) { opts.toast?.(`${v} is already a topic`); inp.value = t; return; }
          const next = [...list];
          next[i] = v;
          save(next);
        };
        inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } if (e.key === 'Escape') { inp.value = t; inp.blur(); } });
        inp.addEventListener('blur', commit);
        const rm = el('button', 'te-rm');
        rm.type = 'button';
        rm.textContent = '✕';
        rm.disabled = list.length <= 1;
        rm.setAttribute('aria-label', `Remove ${t}`);
        rm.title = 'Remove (its conversations keep no topic)';
        rm.addEventListener('click', () => { if (topicFilter === t) topicFilter = ''; save(list.filter((_, j) => j !== i)); });
        line.append(inp, rm);
        box.append(line);
      });
      if (list.length < 12) {
        const addIn = el('input', 'te-add');
        addIn.maxLength = 24;
        addIn.placeholder = '+ Add a topic';
        addIn.setAttribute('aria-label', 'Add a topic');
        addIn.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const v = addIn.value.trim();
          if (!v) return;
          if (list.some((o) => o.toLowerCase() === v.toLowerCase())) { opts.toast?.(`${v} is already a topic`); return; }
          save([...list, v]);
        });
        box.append(addIn);
      }
      const done = el('button', 'te-done', 'Done');
      done.type = 'button';
      done.addEventListener('click', () => { topicEdit = false; render(); });
      box.append(done);
      return box;
    }

    /** How long a quiet spell starts a new conversation by itself (the server keeps the choice). */
    function gapLine() {
      const box = el('label', 'gap-line');
      box.append(el('span', null, 'New conversation after '));
      const sel = el('select', 'gap-sel');
      sel.setAttribute('aria-label', 'Quiet gap before a new conversation');
      for (const h of GAP_CHOICES) {
        const o = el('option', null, h === 0 ? 'never' : `${h} h`);
        o.value = String(h);
        if (h === (tray?.gapHours ?? 3)) o.selected = true;
        sel.append(o);
      }
      sel.addEventListener('change', () => act('gap', { hours: Number(sel.value) }));
      box.append(sel, el('span', null, ' of quiet'));
      return box;
    }

    // ── the Artefacts tab: everything ever made, by kind ───────────────────
    function renderLibrary(f) {
      if (!lib) { f.append(el('div', 'empty-tray', 'Loading…')); return; }
      const grid = el('div', 'kind-grid');
      for (const k of ['document', 'diagram', 'picture', 'app', 'note', 'code']) {
        const n = lib.counts?.[k] ?? 0;
        if (!n && k === 'code') continue;
        const b = el('button', `kind${kind === k ? ' on' : ''}`);
        b.type = 'button';
        b.dataset.kind = k;
        b.append(el('span', 'ic2', KIND_ICON[k]), el('span', 'nm', KIND_NAME[k]), el('span', 'ct', String(n)));
        b.addEventListener('click', () => { kind = kind === k ? '' : k; lib = null; render(); act('search', { query: '', ...(kind ? { kind } : {}) }); });
        grid.append(b);
      }
      f.append(grid);
      f.append(el('div', 'tray-sec gap', kind ? `${KIND_NAME[kind]}, newest first` : 'Newest first'));
      if (lib.artifacts.length === 0) f.append(el('div', 'empty-tray', 'Nothing here yet.'));
      for (const a of lib.artifacts) f.append(foundRow(a));
    }

    // ── search results ─────────────────────────────────────────────────────
    function renderFound(f) {
      const chips = el('div', 'chips');
      for (const k of ['', 'document', 'picture', 'diagram', 'app', 'note']) {
        const b = el('button', `chip${kind === k ? ' on' : ''}`, k ? KIND_NAME[k] : 'Everything');
        b.type = 'button';
        b.addEventListener('click', () => { kind = k; runSearch(true); });
        chips.append(b);
      }
      f.append(chips);
      if (!found || found.query !== query) { f.append(el('div', 'empty-tray', 'Searching…')); return; }
      const total = found.artifacts.length + found.conversations.length + found.lines.length;
      if (total === 0) { f.append(el('div', 'empty-tray', `Nothing matches “${query}”. Try fewer or shorter words.`)); return; }
      const head = (label, n) => { const h = el('div', 'res-sec', label); h.append(el('span', 'n', String(n))); f.append(h); };
      if (found.artifacts.length) { head('Artefacts', found.artifacts.length); for (const a of found.artifacts) f.append(foundRow(a)); }
      if (found.conversations.length) {
        head('Conversations', found.conversations.length);
        for (const c of found.conversations) f.append(convRow(c, false, true));
      }
      if (found.lines.length) {
        head('Said in chat', found.lines.length);
        for (const l of found.lines) {
          const b = el('button', 'conv-row line-hit');
          b.type = 'button';
          b.append(el('div', 'ti', `${l.who === 'me' ? 'You' : 'Dan'} · ${when(l.at)} · ${l.conversationTitle}`));
          const sn = el('div', 'snip');
          sn.append(highlight(l.snippet, query));
          b.append(sn);
          b.addEventListener('click', () => openLine(l));
          f.append(b);
        }
      }
    }

    /** An artefact the search or the Artefacts tab found: opens it; says where it came from. */
    function foundRow(a) {
      const row = el('button', `art-row found${a.deletedAt ? ' gone' : ''}`);
      row.type = 'button';
      row.dataset.id = a.artifactId;
      const ic = el('span', 'ic', KIND_ICON[a.kind] ?? '▣');
      ic.setAttribute('aria-hidden', 'true');
      const tx = el('span', 'tx');
      const ti = el('div', 'ti');
      if (a.starred) ti.append(el('span', 'star', '★'));
      ti.append(highlight(a.title, query));
      const where = a.conversationTitle ? ` · ${a.conversationTitle}` : '';
      tx.append(ti, el('div', 'sub', `${a.kind} · ${when(a.updated)}${where}${a.deletedAt ? ' · deleted by you' : ''}`));
      if (a.snippet) { const sn = el('div', 'snip'); sn.append(highlight(a.snippet, query)); tx.append(sn); }
      row.append(ic, tx, el('span', 'ver', `v${a.version}`));
      const item = { ...a, versions: a.version, created: a.updated };
      // Long-press or right-click: open, star, delete (as in the conversation's own list).
      const press = a.deletedAt ? { pressed: false } : pressMenu(row, () => showMenu(item, row));
      row.addEventListener('click', () => { if (!press.pressed) openItem(item); });
      return row;
    }

    function setTab(id) {
      tab = id;
      if (query) { query = ''; input.value = ''; found = null; }
      if (tab === 'art' && !lib) act('search', { query: '', ...(kind ? { kind } : {}) });
      render();
    }

    function runSearch(now = false) {
      clearTimeout(searchTimer);
      const q = input.value.replace(/\s+/g, ' ').trim();
      query = q;
      if (!q) { found = null; render(); if (tab === 'art') act('search', { query: '', ...(kind ? { kind } : {}) }); return; }
      render();
      searchTimer = setTimeout(() => act('search', { query: q, ...(kind ? { kind } : {}) }), now ? 0 : 220);
    }

    /** Reopen the conversation a line was said in, and show that line when its chat arrives. */
    function openLine(l) {
      pendingLine = { id: l.lineId, until: Date.now() + 8000 };
      if (l.conversationId !== tray?.conversation.id) act('open', { conversationId: l.conversationId });
      if (!persistent()) close();
      seekLine();
    }
    function seekLine() {
      if (!pendingLine || !opts.findLine) return;
      const li = opts.findLine(pendingLine.id);
      if (li) {
        pendingLine = null;
        li.scrollIntoView({ block: 'center', behavior: 'smooth' });
        li.classList.remove('art-flash');
        void li.offsetWidth;
        li.classList.add('art-flash');
        setTimeout(() => li.classList.remove('art-flash'), 1800);
        return;
      }
      if (Date.now() < pendingLine.until) setTimeout(seekLine, 300);
      else { pendingLine = null; opts.toast?.('That line is too far back to show here; the conversation is open.'); }
    }

    /** What the search found, or the Artefacts tab's list. */
    function onFound(f) {
      if (f.query === '') {
        if ((f.kind ?? '') !== kind) return;
        lib = f;
      } else {
        if (f.query !== query || (f.kind ?? '') !== kind) return;
        found = f;
      }
      render();
    }
    function onArchived(f) {
      archivedRows = f.conversations ?? [];
      render();
    }
    function onMonth(f) {
      monthRows.set(f.month, f.conversations ?? []);
      render();
    }

    function showTitle() {
      if (!titleEl || titleEl.querySelector('input')) return;
      titleEl.replaceChildren(el('b', null, tray?.conversation.title ?? ''), el('span', 'pen', '✎'));
      titleEl.title = 'Rename this conversation';
    }
    function rename() {
      if (!tray || !titleEl || titleEl.querySelector('input')) return;
      const input = el('input', 'conv-rename');
      input.maxLength = 40;
      input.value = tray.conversation.title;
      input.setAttribute('aria-label', 'Conversation name');
      titleEl.replaceChildren(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (save) => {
        if (done) return;
        done = true;
        const t = input.value.trim();
        input.remove();
        if (save && t && t !== tray.conversation.title) {
          tray.conversation.title = t;
          act('rename', { conversationId: tray.conversation.id, title: t });
        }
        showTitle();
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
      });
      input.addEventListener('blur', () => finish(true));
    }

    // ── the link back to the chat ──────────────────────────────────────────
    /** Scroll the chat to the request that made an artefact and light it up for a moment. */
    async function jumpTo(requestId) {
      if (await opts.beforeJump?.() === false) return;
      const mine = opts.findLine?.(`${requestId}:me`);
      const reply = opts.findLine?.(`${requestId}:dan`);
      if (!mine && !reply) { opts.toast?.('That request is no longer in this chat'); return; }
      if (!persistent()) close();
      (mine || reply).scrollIntoView({ block: 'center', behavior: 'smooth' });
      for (const li of [mine, reply]) {
        if (!li) continue;
        li.classList.remove('art-flash');
        void li.offsetWidth;
        li.classList.add('art-flash');
        setTimeout(() => li.classList.remove('art-flash'), 1800);
      }
    }

    /** A reply's action chips, by request id (from the live `actions` frame and the kept chat). */
    const actions = new Map();
    function setActions(requestId, list) {
      if (!requestId) return;
      if (Array.isArray(list) && list.length) actions.set(requestId, list); else actions.delete(requestId);
    }

    /** Under each of Dan's replies, a chip per artefact that request made (or changed), then what else he did. */
    function decorate() {
      if (!opts.findLine) return;
      const byReq = new Map();
      const add = (req, item, made) => { if (!byReq.has(req)) byReq.set(req, []); byReq.get(req).push({ item, made }); };
      for (const a of tray?.artifacts ?? []) {
        if (a.deletedAt) continue;
        if (a.requestId) add(a.requestId, a, true);
        for (const u of a.updatedBy ?? []) add(u, a, false);
      }
      for (const req of actions.keys()) if (!byReq.has(req)) byReq.set(req, []);
      // Keep the chat pinned to the newest line if it was there before the chips went in.
      let log;
      for (const req of byReq.keys()) { log = opts.findLine(`${req}:dan`)?.parentElement; if (log) break; }
      const pinned = log && log.scrollHeight - log.scrollTop - log.clientHeight < 48;
      for (const old of document.querySelectorAll('.art-links')) old.remove();
      for (const [req, list] of byReq) {
        const li = opts.findLine(`${req}:dan`) || opts.findLine(`${req}:me`);
        if (!li) continue;
        const box = el('div', 'art-links');
        for (const { item, made } of list) {
          const chip = el('button', `art-chip${made ? '' : ' upd'}`);
          chip.type = 'button';
          chip.dataset.id = item.artifactId;
          chip.title = made ? `Open ${item.title}` : `Open ${item.title} (changed here)`;
          chip.append(el('span', 'ic', KIND_ICON[item.kind] ?? '▣'), el('span', 'ti', item.title), el('span', 'st', made ? 'made' : 'updated'));
          chip.addEventListener('click', () => opts.openArtifact(item));
          box.append(chip);
        }
        for (const a of actions.get(req) ?? []) {
          const chip = el('span', `art-chip act k-${a.kind}`);
          chip.title = a.label;
          chip.append(el('span', 'ic', ACTION_ICON[a.kind] ?? '•'), el('span', 'ti', a.label));
          box.append(chip);
        }
        if (box.childElementCount) li.append(box);
      }
      if (pinned) log.scrollTop = log.scrollHeight;
    }

    function onFrame(f) {
      const before = tray?.conversation.id;
      tray = f;
      const live = f.artifacts.filter((a) => !a.deletedAt).length;
      for (const badge of [...buttons.map((b) => b.querySelector('.badge')), rail.querySelector('.badge')]) {
        if (badge) { badge.textContent = String(live); badge.hidden = live === 0; }
      }
      // Counts and lists changed: the Artefacts tab and an open month are fetched again when shown.
      lib = null;
      monthRows.clear();
      if (topicFilter && !(f.topics ?? []).includes(topicFilter)) topicFilter = '';
      if (openFolds.has('archive')) { archivedRows = null; act('archived'); } else archivedRows = null;
      if (isOpen && tab === 'art' && !query) act('search', { query: '', ...(kind ? { kind } : {}) });
      for (const k of openFolds) if (k.startsWith('m:') && (f.older ?? []).some((o) => o.month === k.slice(2))) act('month', { month: k.slice(2) });
      showTitle();
      render();
      decorate();
      if (f.conversation.id !== before) opts.onConversation?.(f.conversation.id, f.conversation.title);
      if (pendingLine) setTimeout(seekLine, 300);
    }

    for (const b of buttons) b.addEventListener('click', toggle);
    rail.addEventListener('click', () => open());
    x.addEventListener('click', () => close());
    backdrop.addEventListener('click', () => close());
    newBtn.addEventListener('click', () => { if (!persistent()) close(); act('new'); });
    titleEl?.addEventListener('click', rename);
    input.addEventListener('input', () => runSearch());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); if (input.value) { input.value = ''; runSearch(true); } else input.blur(); }
      if (e.key === 'Enter') runSearch(true);
    });
    clear.addEventListener('click', (e) => { e.preventDefault(); input.value = ''; runSearch(true); input.focus(); });
    drawer.addEventListener('click', (e) => { if (menu && !menu.contains(e.target) && !e.target.classList?.contains('more')) closeMenu(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen && (menu || layout !== 'dock')) { e.preventDefault(); if (menu) closeMenu(); else close(); }
      if (opts.shortcut && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); toggle(); }
      // Ctrl+K: straight to the search box, opening the tray first if it is closed.
      if (opts.shortcut && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        Promise.resolve(isOpen ? true : open()).then(() => setTimeout(() => { input.focus(); input.select(); }, isOpen ? 0 : 220));
      }
    });

    // Swipes: in from the left edge opens (phone), a swipe to the left on the drawer closes.
    let sx = null, sy = null, fromEdge = false;
    const start = (e) => { const t = e.touches[0]; sx = t.clientX; sy = t.clientY; fromEdge = sx < 24; };
    const end = (e) => {
      if (sx === null) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - sx, dy = Math.abs(t.clientY - sy);
      if (!isOpen && fromEdge && opts.edgeSwipe && dx > 60 && dy < 50) open();
      else if (isOpen && dx < -60 && dy < 50) close();
      sx = null;
    };
    host.addEventListener('touchstart', start, { passive: true });
    host.addEventListener('touchend', end, { passive: true });

    return { onFrame, onFound, onMonth, onArchived, open, close, toggle, setLayout, decorate, setActions, jumpTo, get isOpen() { return isOpen; }, get layout() { return layout; }, get side() { return side; }, get tray() { return tray; } };
  }

  root.DanTray = { create, when, nest, fileByDate, series, highlight, words, KIND_ICON };
})(typeof window !== 'undefined' ? window : globalThis);
