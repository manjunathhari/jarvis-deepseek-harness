// The artefact tray (docs/conversations.md), shared by the phone page and the PC orb.
//
// A drawer from the left edge that answers "what came out of this conversation?": this
// conversation's artefacts (children one level under their parent, the user's deletions in a
// fold of their own), then the earlier conversations, newest first, then one
// "+ New conversation" button. On the phone it covers the page; on the PC it covers the chat
// panel only, never the orb or an artefact window.
//
// Everything here is the user's own action: the server's `tray` frame is drawn as it comes,
// and taps go back as `tray.do` (the app's tray_action command). Nothing asks "are you sure":
// a delete is only a mark the server keeps, and Restore undoes it.
(function (root) {
  const KIND_ICON = { app: '▣', document: '▤', picture: '◇', diagram: '◈', code: '⟨⟩' };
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
   * edgeSwipe (phone: a swipe in from the left edge opens it).
   */
  function create(opts) {
    const { host, button, titleEl, invoke } = opts;
    let tray = null;
    let showDeleted = false;
    let isOpen = false;
    let menu = null;

    const backdrop = el('div', 'tray-backdrop');
    backdrop.hidden = true;
    const drawer = el('aside', 'tray');
    drawer.hidden = true;
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', 'Tray');
    const head = el('div', 'tray-head');
    const h = el('div', 't', 'Tray');
    const x = el('button', 'x', '✕');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close the tray');
    head.append(h, x);
    const body = el('div', 'tray-body');
    const foot = el('div', 'tray-foot');
    const newBtn = el('button', 'new-conv', '+ New conversation');
    newBtn.type = 'button';
    foot.append(newBtn);
    drawer.append(head, body, foot);
    host.append(backdrop, drawer);

    const act = (action, args = {}) => invoke('tray_action', { action, ...args }).catch((e) => opts.toast?.(String(e)));

    function open() {
      if (isOpen) return;
      isOpen = true;
      backdrop.hidden = false;
      drawer.hidden = false;
      render();
      requestAnimationFrame(() => { backdrop.classList.add('on'); drawer.classList.add('on'); });
      act('get');
    }
    function close() {
      if (!isOpen) return;
      isOpen = false;
      closeMenu();
      backdrop.classList.remove('on');
      drawer.classList.remove('on');
      setTimeout(() => { if (!isOpen) { backdrop.hidden = true; drawer.hidden = true; } }, 200);
    }
    const toggle = () => (isOpen ? close() : open());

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
      close();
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
      b.addEventListener('click', () => { close(); act('open', { conversationId: c.id }); });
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

    function onFrame(f) {
      const before = tray?.conversation.id;
      tray = f;
      const live = f.artifacts.filter((a) => !a.deletedAt).length;
      const badge = button?.querySelector('.badge');
      if (badge) { badge.textContent = String(live); badge.hidden = live === 0; }
      showTitle();
      render();
      if (f.conversation.id !== before) opts.onConversation?.(f.conversation.id, f.conversation.title);
    }

    button?.addEventListener('click', toggle);
    x.addEventListener('click', close);
    backdrop.addEventListener('click', close);
    newBtn.addEventListener('click', () => { close(); act('new'); });
    titleEl?.addEventListener('click', rename);
    drawer.addEventListener('click', (e) => { if (menu && !menu.contains(e.target) && !e.target.classList?.contains('more')) closeMenu(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen) { e.preventDefault(); if (menu) closeMenu(); else close(); }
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

    return { onFrame, open, close, toggle, get isOpen() { return isOpen; }, get tray() { return tray; } };
  }

  root.DanTray = { create, when, nest, KIND_ICON };
})(typeof window !== 'undefined' ? window : globalThis);
