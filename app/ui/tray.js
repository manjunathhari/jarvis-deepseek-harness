// The artefact tray (docs/conversations.md), shared by the phone page and the PC orb.
//
// A drawer from the left edge that answers "what came out of this conversation?": this
// conversation's artefacts (children one level under their parent, the user's deletions in a
// fold of their own), then the earlier conversations, newest first, then one
// "+ New conversation" button. Three layouts (setLayout):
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
    const foot = el('div', 'tray-foot');
    const newBtn = el('button', 'new-conv', '+ New conversation');
    newBtn.type = 'button';
    foot.append(newBtn);
    drawer.append(head, body, foot);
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
        add('Delete', 'del', () => act('delete', { artifactId: item.artifactId }));
        menu.append(el('div', 'hint', 'Deleted things stay findable under "Deleted by you" in this conversation.'));
      }
      drawer.append(menu);
      const r = row.getBoundingClientRect();
      const d = drawer.getBoundingClientRect();
      const top = Math.min(r.bottom - d.top + 4, d.height - menu.offsetHeight - 8);
      menu.style.top = `${Math.max(8, top)}px`;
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
      tx.append(el('div', 'ti', item.title), el('div', 'sub', item.deletedAt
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
        row.addEventListener('click', () => { if (!pressed) openItem(item); });
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter') openItem(item); if (e.key === 'Delete') act('delete', { artifactId: item.artifactId }); });
      }
      // Long-press (phone) or right-click (PC) for the menu.
      let timer = null;
      let pressed = false;
      row.addEventListener('pointerdown', (e) => {
        pressed = false;
        if (e.pointerType !== 'touch') return;
        timer = setTimeout(() => { pressed = true; navigator.vibrate?.(12); showMenu(item, row); }, 480);
      });
      const cancel = () => clearTimeout(timer);
      row.addEventListener('pointerup', cancel);
      row.addEventListener('pointercancel', cancel);
      row.addEventListener('pointermove', (e) => { if (Math.abs(e.movementY) > 4) cancel(); });
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); showMenu(item, row); });
      return row;
    }

    function convRow(c) {
      const b = el('button', 'conv-row');
      b.type = 'button';
      const sub = el('div', 'sub', `${when(c.updated)} · `);
      sub.append(el('b', null, String(c.count)), document.createTextNode(c.count === 1 ? ' artefact' : ' artefacts'));
      b.append(el('div', 'ti', c.title), sub);
      b.addEventListener('click', () => { if (!persistent()) close(); act('open', { conversationId: c.id }); });
      return b;
    }

    function render() {
      if (!isOpen) return;
      closeMenu();
      const f = document.createDocumentFragment();
      const live = (tray?.artifacts ?? []).filter((a) => !a.deletedAt);
      const gone = (tray?.artifacts ?? []).filter((a) => a.deletedAt);
      const sec = el('div', 'tray-sec', 'This conversation ');
      sec.append(el('span', 'n', String(live.length)));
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
      const earlier = tray?.conversations ?? [];
      if (earlier.length > 0) {
        f.append(el('div', 'tray-sec gap', 'Earlier conversations'));
        for (const c of earlier) f.append(convRow(c));
      }
      body.replaceChildren(f);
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
      showTitle();
      render();
      decorate();
      if (f.conversation.id !== before) opts.onConversation?.(f.conversation.id, f.conversation.title);
    }

    for (const b of buttons) b.addEventListener('click', toggle);
    rail.addEventListener('click', () => open());
    x.addEventListener('click', () => close());
    backdrop.addEventListener('click', () => close());
    newBtn.addEventListener('click', () => { if (!persistent()) close(); act('new'); });
    titleEl?.addEventListener('click', rename);
    drawer.addEventListener('click', (e) => { if (menu && !menu.contains(e.target) && !e.target.classList?.contains('more')) closeMenu(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen && (menu || layout !== 'dock')) { e.preventDefault(); if (menu) closeMenu(); else close(); }
      if (opts.shortcut && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); toggle(); }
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

    return { onFrame, open, close, toggle, setLayout, decorate, setActions, jumpTo, get isOpen() { return isOpen; }, get layout() { return layout; }, get side() { return side; }, get tray() { return tray; } };
  }

  root.DanTray = { create, when, nest, KIND_ICON };
})(typeof window !== 'undefined' ? window : globalThis);
