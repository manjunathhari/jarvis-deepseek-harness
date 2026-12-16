// The quick-access rail (docs/quick-rail.md), shared by the phone page and the PC orb.
//
// A column of square-ish buttons on the right of the conversation: places to go (Morning Room,
// Jeeves, Board, Errors). Things Dan made stay in the tray on the left; the two never merge.
// Every button opens what already exists:
//   Morning Room  the room, through the server's own room opener (rail.open → rail.opened).
//   Jeeves        the latest brief artefact, the same way, with a line saying how many ideas
//                 wait on a yes or no.
//   Board         Sightglass's address with a copy action. Dan cannot open the board and the
//                 rail never does either: only the user opens it, in a browser.
//   Errors        the Errors panel, read-only, opened by the app in the browser from the
//                 address the server sent (the page never holds it).
//   Admin         the admin monitor (docs/admin-monitor.md): the run the Admin Queue wake
//                 started, as a job card (woken, working, answered or failed), with a chip under
//                 the orb while it runs. Open answer shows the answer file (rail.open admin);
//                 Open the admin chat opens the admin screen. It only watches the admin.
//                 After you've seen the answer (or 15 minutes on) the shield settles to grey
//                 with a small dot for how the last job ended. The sheet has two tabs: Now
//                 (the job above) and Jobs (the admin's kept jobs: search, filters, the 6
//                 newest by day, Show all). Long-press (phone) or double-click (PC) the shield
//                 to go straight to Jobs.
// A fifth button is one more REGISTRY entry, not a new layout.
(function (root) {
  const ICONS = {
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>',
    spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z"/>',
    eye: '<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/>',
    bolt: '<path d="M13.5 3L6 13.5h5l-.9 7.5L19 10.5h-5.2L13.5 3z"/>',
    shield: '<path d="M12 3l7 3v5.5c0 4.3-2.9 8-7 9.5-4.1-1.5-7-5.2-7-9.5V6l7-3z"/>',
  };

  /**
   * The buttons, in order. opener(ctx) opens the panel; badge(state, ctx) is a count or 0.
   * The colours are the agreed mock's (12 Dec 2026).
   */
  const REGISTRY = [
    { id: 'morning', name: 'Morning Room', icon: 'sun', accent: '#d9a15b', opener: (c) => c.server('morning') },
    {
      id: 'jeeves', name: 'Jeeves', icon: 'spark', accent: '#9b8cd0', opener: (c) => c.server('jeeves'),
      badge: (s) => s.jeeves?.undecided ?? 0,
    },
    { id: 'board', name: 'Board', icon: 'eye', accent: '#68b3b0', opener: (c) => c.sheet('board') },
    {
      id: 'errors', name: 'Errors', icon: 'bolt', accent: '#d1736a', opener: (c) => c.browser('errors'),
      badge: (s, c) => c.newErrors(),
    },
    {
      id: 'admin', name: 'Admin', icon: 'shield', accent: '#38BDF8', opener: (c) => c.sheet('admin'),
      badge: (s, c) => c.adminBadge(),
    },
  ];
  /** Panels shown in the rail's own sheet (beside the button), not in a window. */
  const SHEETS = ['board', 'admin'];
  const ADMIN_SEEN_KEY = 'dan.rail.adminSeen';
  /** The chip fades this long after a run answered (the tick on the button stays until opened). */
  const CHIP_FADE_MS = 60_000;
  /** A finished job's colour settles to grey (with a dot) this long after it ended, seen or not. */
  const SETTLE_MS = 15 * 60_000;
  /** Jobs listed before Show all. */
  const JOBS_FIRST = 6;
  /** Two clicks on the shield within this long (the PC) open the Jobs tab. */
  const DOUBLE_MS = 400;

  /** "1:40" from milliseconds. */
  const clock = (ms) => { const t = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  const hhmm = (ms, seconds = true) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false });
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  const SEEN_KEY = 'dan.rail.errorsSeen';
  const SHOWN_KEY = 'dan.rail';
  // localStorage where the WebView allows it; otherwise (private mode, storage off) a map that
  // lasts as long as the page, so the badges and the setting still work until the app closes.
  // Once a write has failed, localStorage may hold an older value: from then on the map is read first.
  const memory = new Map();
  let writeFailed = false;
  const store = {
    get(k) {
      if (writeFailed && memory.has(k)) return memory.get(k);
      try { const v = root.localStorage?.getItem(k); if (v !== null && v !== undefined) return v; } catch { /* fall through */ }
      return memory.has(k) ? memory.get(k) : null;
    },
    set(k, v) {
      memory.set(k, v);
      try { root.localStorage?.setItem(k, v); } catch { writeFailed = true; /* the map above keeps it for this session */ }
    },
  };

  /** Is the rail shown on this device? A setting kept per device (default on), never reset by an update. */
  const shown = () => store.get(SHOWN_KEY) !== 'off';
  const setShown = (on) => store.set(SHOWN_KEY, on ? 'on' : 'off');

  const ideas = (n) => (n === 0 ? 'No ideas wait on a yes or no.' : `${n} idea${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} on your yes or no.`);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function svg(icon) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', '20');
    s.setAttribute('height', '20');
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[icon] ?? '';
    return s;
  }

  /**
   * opts:
   *   host          the element the rail is added to (the page's main element)
   *   invoke        Tauri's invoke
   *   top()         the element the rail starts under (the header), or its bottom in px
   *   bottom()      the element the rail must stay above (the composer)
   *   edge()        the element whose right edge the rail sits inside (the chat column)
   *   gutter        the element that gets the `rail-on` class (room for the rail)
   *   showWindow(windowId)   bring a window the server opened forward
   *   isShowing(windowId)    is that window still open and in front (the button stays selected)
   *   hideWindow(windowId)   the active button tapped again on the phone: back to the chat
   *   toast(text), copy(text)
   *   longPress     show the name on a long press (the phone); hover titles do it on the PC
   *   focusAgain    tapping the selected button brings its window forward (the PC) instead of closing
   *   settingsBox   a checkbox in Settings > Conversation: show the rail on this device
   */
  function create(opts) {
    // haveFrame: a rail frame has come from the server since the page started.
    const state = { frame: { errorClasses: [] }, haveFrame: false, active: null, pending: null, covered: 'none', errorsAway: false, seenNext: 0, adminKey: '', adminSince: 0,
      // The admin sheet's tab, and the Jobs tab's search, filter, list (from the server) and open row.
      adminTab: 'now', jobs: { query: '', filter: '', all: false, list: null, open: null, asked: '' }, lastAdminClick: 0 };
    const nav = el('nav', 'rail');
    nav.setAttribute('aria-label', 'Quick access');
    nav.hidden = true;
    const note = el('div', 'rail-note');
    note.hidden = true;
    note.setAttribute('role', 'status');
    const sheet = el('section', 'rail-sheet');
    sheet.hidden = true;
    sheet.setAttribute('role', 'dialog');
    const tip = el('div', 'rail-tip');
    tip.hidden = true;
    opts.host.append(nav, note, sheet, tip);
    // The admin chip, under the orb's status line (when the page gives a place for it).
    const chip = el('button', 'rail-chip');
    chip.type = 'button';
    chip.hidden = true;
    chip.setAttribute('aria-live', 'polite');
    const chipAt = typeof opts.chipAfter === 'function' ? opts.chipAfter() : opts.chipAfter;
    if (chipAt?.parentNode) chipAt.after(chip);

    const buttons = new Map();
    for (const entry of REGISTRY) {
      const b = el('button', 'rail-btn');
      b.type = 'button';
      b.dataset.id = entry.id;
      b.style.setProperty('--accent', entry.accent);
      b.style.setProperty('--accent-fill', `${entry.accent}2b`); // 17 per cent
      b.setAttribute('aria-label', entry.name);
      b.setAttribute('aria-pressed', 'false');
      if (!opts.longPress) b.title = entry.name;
      b.append(svg(entry.icon));
      const badge = el('span', 'rail-badge');
      badge.hidden = true;
      b.append(badge);
      b.addEventListener('click', () => {
        if (b.dataset.pressed === 'long') { delete b.dataset.pressed; return; }
        // The PC: a second click on the shield soon after the first opens the Jobs tab.
        if (entry.id === 'admin' && !opts.longPress) {
          const t = Date.now();
          if (state.active?.id === 'admin' && t - state.lastAdminClick < DOUBLE_MS) { state.lastAdminClick = 0; openAdmin('jobs'); return; }
          state.lastAdminClick = t;
        }
        tap(entry);
      });
      if (opts.longPress) longPress(b, entry);
      buttons.set(entry.id, { entry, b, badge });
      nav.append(b);
    }

    // ── the long-press name (phone) ──
    function longPress(b, entry) {
      let t = null;
      const cancel = () => { clearTimeout(t); t = null; };
      b.addEventListener('pointerdown', () => {
        cancel();
        t = setTimeout(() => {
          b.dataset.pressed = 'long';
          t = null;
          // The shield: a long press goes straight to the admin's past jobs.
          if (entry.id === 'admin') { openJobs(); return; }
          showTip(b, entry.name);
        }, 450);
      });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, cancel);
      b.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    function showTip(b, text) {
      tip.textContent = text;
      tip.hidden = false;
      const r = b.getBoundingClientRect();
      tip.style.top = `${Math.round(r.top + r.height / 2 - 14)}px`;
      tip.style.right = `${Math.round(innerWidth - r.left + 8)}px`;
      clearTimeout(showTip.t);
      showTip.t = setTimeout(() => { tip.hidden = true; }, 1400);
    }

    // ── what the buttons do ──
    const ctx = {
      server(panel) {
        state.pending = panel;
        opts.invoke('rail_open', { panel }).catch((e) => { state.pending = null; opts.toast?.(String(e)); render(); });
        return { id: panel };
      },
      sheet(panel) { openSheet(panel); return { id: panel }; },
      browser(panel) {
        opts.invoke('rail_open', { panel }).then(() => {
          // The panel opened: what it shows now counts as seen (not before; a refused open leaves the badge).
          markErrorsSeen();
          // The list here can be up to 20 s old: the next list the server sends (made after this
          // open) counts as seen too, so a class the panel already showed does not come back as new.
          state.seenNext = Date.now();
          render();
          // The panel is in the browser now: the button stays selected until the app is back.
          state.errorsAway = false;
          clearTimeout(ctx.browser.t);
          ctx.browser.t = setTimeout(() => { if (state.active?.id === panel && !state.errorsAway) { state.active = null; render(); } }, 4000);
        }).catch((e) => { if (state.active?.id === panel) state.active = null; opts.toast?.(String(e)); render(); });
        return { id: panel };
      },
      newErrors() {
        const seen = seenErrors();
        return (state.frame.errorClasses ?? []).filter((k) => !seen.has(k)).length;
      },
      /** Woken: the requests in hand; working: those waiting; a finished run not yet opened: ✓ or !. */
      adminBadge() {
        const a = state.frame.admin;
        if (!a) return 0;
        // Until you open it (or it settles 15 minutes on): ✓ or !.
        const unseen = adminShown().state !== 'settled';
        if (a.state === 'answered' && unseen) return '✓';
        if (a.state === 'failed' && unseen) return '!';
        if (a.state === 'woken') return 1 + (a.waiting ?? 0);
        return a.waiting ?? 0;
      },
    };

    function seenErrors() {
      try { return new Set(JSON.parse(store.get(SEEN_KEY) ?? '[]')); } catch { return new Set(); }
    }
    /** Only from a list the server actually sent: an empty list before the first frame would make every class "new". */
    function markErrorsSeen(add = false) {
      if (!state.haveFrame) return;
      const keys = new Set(add ? seenErrors() : []);
      for (const k of state.frame.errorClasses ?? []) keys.add(k);
      store.set(SEEN_KEY, JSON.stringify([...keys].slice(-200)));
    }

    /**
     * The shield's look: woken / working as they come; a finished job stays green or red until
     * you have opened it, or for 15 minutes, then settles to grey with a dot for how it ended.
     */
    function adminShown() {
      const a = state.frame.admin;
      if (!a) return { state: 'idle' };
      if (a.state !== 'answered' && a.state !== 'failed') return { state: a.state };
      const seen = store.get(ADMIN_SEEN_KEY) === `${a.id}:${a.state}`;
      const old = Date.now() - (a.endedAt ?? a.wokenAt) > SETTLE_MS;
      return seen || old ? { state: 'settled', last: a.state } : { state: a.state };
    }

    function tap(entry) {
      // The PC: a window already open comes to the front again and stays selected.
      if (state.active?.id === entry.id && opts.focusAgain && state.active.windowId) { opts.showWindow?.(state.active.windowId); return; }
      if (state.active?.id === entry.id) { close(); return; }
      close(true);
      state.active = { id: entry.id };
      // A tap on the shield opens on Now; the Jobs tab is one tap (or a long press) away.
      if (entry.id === 'admin') state.adminTab = 'now';
      entry.opener(ctx);
      render();
      // The rail reports what it opened (the page's tests listen for it).
      document.dispatchEvent(new CustomEvent('dan-rail', { detail: { panel: entry.id } }));
    }

    /** The active panel closes (or the user tapped its button again): the highlight goes. */
    function close(quiet = false) {
      const a = state.active;
      if (!a) return;
      state.active = null;
      state.pending = null;
      sheet.hidden = true;
      note.hidden = true;
      if (a.windowId && !quiet) opts.hideWindow?.(a.windowId);
      render();
    }

    function openSheet(panel) {
      if (panel === 'admin') { openAdmin(); return; }
      sheet.replaceChildren();
      const head = el('div', 'rail-sheet-head');
      const title = el('div', 'rail-sheet-title', panel === 'board' ? 'Board' : panel);
      const x = el('button', 'rail-sheet-x', '✕');
      x.type = 'button';
      x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', () => close());
      head.append(title, x);
      sheet.append(head);
      sheet.setAttribute('aria-label', 'Board address');
      const address = state.frame.board;
      if (address) {
        const a = el('div', 'rail-address', address);
        a.setAttribute('aria-label', 'The board\'s address');
        const copy = el('button', 'rail-copy', 'Copy address');
        copy.type = 'button';
        copy.addEventListener('click', () => opts.copy?.(address));
        sheet.append(a, copy);
      } else {
        // About the address only: whether the page is served, never whether the board is open.
        sheet.append(el('div', 'rail-address none', state.haveFrame
          ? 'No address to copy right now.'
          : 'Waiting for the server to send the board\'s address.'));
      }
      sheet.append(el('div', 'rail-sheet-note', 'Only you can open the board, in a browser on your tailnet. Dan cannot open it.'));
      sheet.hidden = false;
      place();
    }

    // ── the admin job card ──
    function adminStep(color, head, rest) {
      const row = el('div', 'rail-step');
      const dot = el('span', 'rail-step-dot');
      dot.style.background = color;
      const text = el('div', 'rail-step-text');
      text.append(el('b', '', head), document.createTextNode(rest ? ` · ${rest}` : ''));
      row.append(dot, text);
      return row;
    }
    const GREY = '#3a4656', BLUE = '#38BDF8', AMBER = '#F5B544', GREEN = '#34D399', RED = '#F87171';
    /** The shield's sheet on a tab: 'now' (the job now or last) or 'jobs' (the kept jobs). */
    function openAdmin(tab) {
      if (tab) state.adminTab = tab;
      if (state.adminTab === 'jobs') { openJobsTab(); return; }
      const a = state.frame.admin;
      sheet.replaceChildren();
      sheet.classList.add('admin');
      sheet.classList.remove('jobs');
      sheet.append(adminHead('Admin job'), adminTabs());
      sheet.setAttribute('aria-label', 'Admin job');
      if (!a) {
        sheet.append(el('div', 'rail-address none', state.haveFrame
          ? 'No admin job yet. When Dan files an approved request, the run shows here.'
          : 'Waiting for the server.'));
      } else {
        const now = Date.now();
        sheet.append(el('div', 'rail-sheet-sub', `${a.title} · approved ${dayTime(a.wokenAt)}`));
        sheet.append(adminStep(BLUE, 'Woken', `${hhmm(a.wokenAt)} · by an approved request`));
        if (a.state === 'woken') sheet.append(adminStep(GREY, 'Working', 'not started yet'));
        else {
          const ran = clock((a.endedAt ?? now) - (a.startedAt ?? a.wokenAt));
          const last = a.lastTool ? ` · last: ${a.lastTool}` : '';
          sheet.append(adminStep(a.state === 'working' ? AMBER : a.state === 'failed' ? RED : GREEN,
            a.state === 'working' ? 'Working' : 'Ran', `${ran} · ${plural(a.steps, 'step')}${last}`));
        }
        if (a.state === 'answered') sheet.append(adminStep(GREEN, 'Answer', a.answer ?? 'in Admin writes'));
        else if (a.state === 'failed') sheet.append(adminStep(RED, 'Failed', a.reason ?? 'no reason given'));
        else sheet.append(adminStep(a.answer ? GREEN : GREY, 'Answer', a.answer ?? 'not yet'));
        if (a.waiting > 0) sheet.append(el('div', 'rail-sheet-note', `${plural(a.waiting, 'more approved request')} wait${a.waiting === 1 ? 's' : ''} for the admin to be free.`));
        if (a.answer && a.state !== 'failed') {
          const open = el('button', 'rail-copy', 'Open answer');
          open.type = 'button';
          open.dataset.act = 'answer';
          open.addEventListener('click', () => ctx.server('admin'));
          sheet.append(open);
        }
        const req = el('button', 'rail-copy quiet', 'Open request');
        req.type = 'button';
        req.dataset.act = 'request';
        req.addEventListener('click', () => openKept(a.id, 'request'));
        sheet.append(req);
        // Seen now: the ✓ or ! on the button goes, and the shield settles.
        store.set(ADMIN_SEEN_KEY, `${a.id}:${a.state}`);
        renderChip();
      }
      const chat = el('button', 'rail-copy quiet', 'Open the admin chat');
      chat.type = 'button';
      chat.dataset.act = 'chat';
      chat.addEventListener('click', () => {
        Promise.resolve(opts.invoke('open_admin')).catch((e) => opts.toast?.(String(e)));
      });
      sheet.append(chat);
      sheet.append(el('div', 'rail-sheet-note', 'Dan only watches the admin here; nothing on this card stops or changes its work.'));
      sheet.hidden = false;
      render();
      place();
    }

    function adminHead(title) {
      const head = el('div', 'rail-sheet-head');
      const x = el('button', 'rail-sheet-x', '✕');
      x.type = 'button';
      x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', () => close());
      head.append(el('div', 'rail-sheet-title', title), x);
      return head;
    }
    function adminTabs() {
      const bar = el('div', 'rail-tabs');
      bar.setAttribute('role', 'tablist');
      const kept = state.frame.admin?.kept;
      for (const [id, label] of [['now', 'Now'], ['jobs', kept ? `Jobs · ${kept}` : 'Jobs']]) {
        const t = el('button', `rail-tab${state.adminTab === id ? ' on' : ''}`, label);
        t.type = 'button';
        t.dataset.tab = id;
        t.setAttribute('role', 'tab');
        t.setAttribute('aria-selected', String(state.adminTab === id));
        t.addEventListener('click', () => { if (state.adminTab !== id) openAdmin(id); });
        bar.append(t);
      }
      return bar;
    }

    /** Straight to the Jobs tab (a long press or a double click on the shield). */
    function openJobs() {
      if (state.active?.id !== 'admin') {
        close(true);
        state.active = { id: 'admin' };
      }
      openAdmin('jobs');
      document.dispatchEvent(new CustomEvent('dan-rail', { detail: { panel: 'admin' } }));
    }

    /** A kept job's answer or request, shown by the server on this device (answered by rail.opened). */
    function openKept(job, open) {
      state.pending = 'admin';
      opts.invoke('rail_open', { panel: 'admin', job, open }).catch((e) => { state.pending = null; opts.toast?.(String(e)); render(); });
    }

    /** Ask the server for the list as the tab shows it now. */
    function askJobs() {
      const j = state.jobs;
      const args = { panel: 'admin', list: true, limit: j.all ? 200 : JOBS_FIRST };
      if (j.query.trim()) args.query = j.query.trim();
      if (j.filter) args.filter = j.filter;
      j.asked = `${args.query ?? ''}|${args.filter ?? ''}`;
      opts.invoke('rail_open', args).catch((e) => opts.toast?.(String(e)));
    }

    let jobsBox = null, jobsInput = null, searchTimer = null;
    function openJobsTab() {
      sheet.replaceChildren();
      sheet.classList.add('admin', 'jobs');
      sheet.setAttribute('aria-label', 'Admin jobs');
      sheet.append(adminHead('Admin jobs'), adminTabs());
      jobsInput = el('input', 'rail-search');
      jobsInput.type = 'search';
      jobsInput.placeholder = 'Search titles and answers';
      jobsInput.setAttribute('aria-label', 'Search the admin\'s jobs');
      jobsInput.value = state.jobs.query;
      jobsInput.addEventListener('input', () => {
        state.jobs.query = jobsInput.value.slice(0, 80);
        clearTimeout(searchTimer);
        searchTimer = setTimeout(askJobs, 250);
      });
      const filters = el('div', 'rail-filters');
      for (const [id, label] of [['', 'All'], ['answered', 'Answered'], ['failed', 'Failed'], ['week', 'This week']]) {
        const f = el('button', `rail-filter${state.jobs.filter === id ? ' on' : ''}`, label);
        f.type = 'button';
        f.dataset.filter = id || 'all';
        f.addEventListener('click', () => {
          state.jobs.filter = id;
          for (const o of filters.children) o.classList.toggle('on', o === f);
          askJobs();
        });
        filters.append(f);
      }
      jobsBox = el('div', 'rail-jobs');
      sheet.append(jobsInput, filters, jobsBox);
      sheet.hidden = false;
      renderJobs();
      askJobs();
      render();
      place();
    }

    const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
    function dayName(ms) {
      const today = startOfDay(Date.now());
      const day = startOfDay(ms);
      if (day === today) return 'Today';
      if (day === today - 86_400_000) return 'Yesterday';
      return new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
    }
    function dayTime(ms) {
      const d = dayName(ms);
      return d === 'Today' ? hhmm(ms, false) : `${d} ${hhmm(ms, false)}`;
    }

    /** The list part only (the search box keeps its focus while results arrive). */
    function renderJobs() {
      if (!jobsBox) return;
      const l = state.jobs.list;
      jobsBox.replaceChildren();
      if (!l) { jobsBox.append(el('div', 'rail-sheet-note', 'Asking the server…')); return; }
      if (l.matched === 0) {
        jobsBox.append(el('div', 'rail-address none', l.total === 0
          ? 'No admin jobs kept yet. Each run the admin finishes is kept here.'
          : 'No job matches.'));
        return;
      }
      let day = '';
      for (const j of l.jobs) {
        const d = dayName(j.endedAt);
        if (d !== day) { day = d; jobsBox.append(el('div', 'rail-day', d)); }
        const row = el('div', `rail-job${state.jobs.open === j.id ? ' open' : ''}`);
        row.dataset.job = j.id;
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        const dot = el('span', 'rail-step-dot');
        dot.style.background = j.state === 'failed' ? RED : GREEN;
        const text = el('div', 'rail-job-text');
        const ran = clock(j.endedAt - (j.startedAt ?? j.wokenAt));
        const sub = j.state === 'failed'
          ? `${hhmm(j.endedAt, false)} · failed: ${j.reason ?? 'no reason given'}`
          : `${hhmm(j.endedAt, false)} · ${ran} · ${plural(j.steps, 'step')}`;
        text.append(el('b', '', j.title), el('span', '', sub));
        if (state.jobs.open === j.id) {
          const acts = el('div', 'rail-job-acts');
          if (j.answer) {
            const a = el('button', 'rail-mini', 'Open answer');
            a.type = 'button';
            a.dataset.act = 'answer';
            a.addEventListener('click', (e) => { e.stopPropagation(); openKept(j.id, 'answer'); });
            acts.append(a);
          }
          if (j.requests?.length) {
            const r = el('button', 'rail-mini', 'Request');
            r.type = 'button';
            r.dataset.act = 'request';
            r.addEventListener('click', (e) => { e.stopPropagation(); openKept(j.id, 'request'); });
            acts.append(r);
          }
          if (j.answer) acts.append(el('span', 'rail-job-file', j.answer));
          text.append(acts);
        }
        row.append(dot, text, el('span', 'rail-job-mark', j.state === 'failed' ? '!' : '✓'));
        const toggle = () => { state.jobs.open = state.jobs.open === j.id ? null : j.id; renderJobs(); place(); };
        row.addEventListener('click', toggle);
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        jobsBox.append(row);
      }
      if (l.matched > l.jobs.length) {
        const more = el('button', 'rail-more', `Show all ${l.matched} jobs`);
        more.type = 'button';
        more.addEventListener('click', () => { state.jobs.all = true; askJobs(); });
        jobsBox.append(more);
      } else if (state.jobs.query.trim()) {
        jobsBox.append(el('div', 'rail-sheet-note', `${l.matched} of ${l.total} jobs match "${state.jobs.query.trim()}"`));
      }
    }

    /** The chip under the orb: woken, working (live), answered (fades), failed (until opened). */
    function renderChip() {
      const a = state.frame.admin;
      const key = a ? `${a.id}:${a.state}` : '';
      if (key !== state.adminKey) { state.adminKey = key; state.adminSince = Date.now(); }
      if (!a || !chipAt) { chip.hidden = true; return; }
      const now = Date.now();
      const more = a.waiting > 0 ? ` · +${a.waiting} waiting` : '';
      let text = '', color = BLUE;
      if (a.state === 'woken') text = `⛨ Admin woken · ${a.title}${more}`;
      else if (a.state === 'working') { text = `⛨ Admin working · ${clock(now - (a.startedAt ?? a.wokenAt))} · ${plural(a.steps, 'step')}${more}`; color = AMBER; }
      else if (a.state === 'answered') {
        // A minute after it ended (or after this device first saw it): gone. An old job from a restart never shows it.
        if (now - state.adminSince > CHIP_FADE_MS || now - (a.endedAt ?? now) > CHIP_FADE_MS) { chip.hidden = true; return; }
        text = `✓ Admin answered · ${clock((a.endedAt ?? now) - (a.startedAt ?? a.wokenAt))}`; color = GREEN;
      } else {
        if (store.get(ADMIN_SEEN_KEY) === key) { chip.hidden = true; return; }
        text = '! Admin run failed'; color = RED;
      }
      chip.textContent = text;
      chip.style.setProperty('--chip', color);
      chip.dataset.state = a.state;
      chip.hidden = false;
    }
    chip.addEventListener('click', () => {
      const entry = REGISTRY.find((e) => e.id === 'admin');
      if (state.active?.id === 'admin') { openAdmin(); return; }
      if (entry) tap(entry);
    });
    // Live: the running time ticks, a card that is open follows, the answered chip fades.
    setInterval(() => {
      const a = state.frame.admin;
      if (!a) return;
      renderChip();
      if (state.active?.id === 'admin' && !sheet.hidden && state.adminTab === 'now' && (a.state === 'woken' || a.state === 'working')) openAdmin();
      // A finished job settles (grey with a dot) 15 minutes on, without a new frame.
      if (a.state === 'answered' || a.state === 'failed') render();
    }, 1000);

    // ── from the server ──
    function onFrame(f) {
      if (f.type === 'rail') {
        const first = store.get(SEEN_KEY) === null;
        state.frame = { ...f, errorClasses: Array.isArray(f.errorClasses) ? f.errorClasses : [] };
        state.haveFrame = true;
        // The first time this device sees the book, what is there already is not "new".
        if (first) markErrorsSeen();
        // The first list after the Errors panel opened (within a minute) is what the panel showed.
        else if (state.seenNext && Date.now() - state.seenNext < 60_000) markErrorsSeen(true);
        state.seenNext = 0;
        if (state.active?.id === 'board' && !sheet.hidden) openSheet('board');
        if (state.active?.id === 'admin' && !sheet.hidden) {
          if (state.adminTab === 'now') openAdmin();
          else {
            // The Jobs tab keeps its search box; only the count on its tab and the list follow.
            const tab = sheet.querySelector('.rail-tab[data-tab="jobs"]');
            if (tab) tab.textContent = f.admin?.kept ? `Jobs · ${f.admin.kept}` : 'Jobs';
            const n = f.admin?.kept ?? 0;
            if (n !== state.jobs.lastKept) { state.jobs.lastKept = n; askJobs(); }
          }
        }
        renderChip();
        render();
        return;
      }
      if (f.type === 'admin.jobs') {
        // Only the answer to the search the tab shows now (an older one may arrive late).
        if (`${f.query ?? ''}|${f.filter ?? ''}` !== state.jobs.asked) return;
        state.jobs.list = { total: f.total ?? 0, matched: f.matched ?? 0, jobs: Array.isArray(f.jobs) ? f.jobs : [] };
        renderJobs();
        place();
        return;
      }
      if (f.type === 'rail.opened') {
        if (state.pending !== f.panel) return;
        state.pending = null;
        if (!f.ok) {
          if (state.active?.id === f.panel) state.active = null;
          const extra = f.panel === 'jeeves' && state.frame.jeeves ? ` ${ideas(state.frame.jeeves.undecided)}` : '';
          opts.toast?.(`${f.message ?? 'That did not open.'}${extra}`);
          render();
          return;
        }
        if (state.active?.id !== f.panel) return; // the user moved on meanwhile
        // Bring it forward first: the page's own refresh while it does so must not let go of a
        // window that is only now coming to the front.
        opts.showWindow?.(f.windowId);
        if (state.active?.id !== f.panel) return;
        state.active.windowId = f.windowId;
        // The answer opened in its own window: the card steps aside.
        if (f.panel === 'admin') sheet.hidden = true;
        if (f.panel === 'jeeves') { note.textContent = ideas(state.frame.jeeves?.undecided ?? 0); note.hidden = false; }
        render();
      }
    }

    /** Called by the page when its windows or sheets change: a closed panel lets go of its button. */
    function refresh() {
      const a = state.active;
      if (a?.windowId && !opts.isShowing?.(a.windowId)) { state.active = null; note.hidden = true; }
      render();
    }

    /**
     * Something covers the conversation: 'panel' (a window, a full-screen artefact) keeps only the
     * active button as the way back; 'all' (Settings, the tray drawer, the viewer) hides the rail.
     */
    function setCovered(how) {
      if (state.covered === how) return;
      state.covered = how;
      // The Board and admin sheets belong to the conversation: anything covering them closes them
      // (but not the admin answer's own window, which is what covers it).
      if (how !== 'none' && SHEETS.includes(state.active?.id) && !state.active.windowId) { close(true); return; }
      render();
    }

    function render() {
      const on = shown();
      opts.gutter?.classList.toggle('rail-on', on);
      if (opts.settingsBox) opts.settingsBox.checked = on;
      const active = state.active?.id ?? null;
      for (const { entry, b, badge } of buttons.values()) {
        const sel = entry.id === active;
        b.classList.toggle('on', sel);
        b.setAttribute('aria-pressed', String(sel));
        b.hidden = state.covered === 'panel' && !sel;
        const raw = entry.badge ? entry.badge(state.frame, ctx) : 0;
        const mark = typeof raw === 'string' ? raw : '';
        const n = mark ? 0 : Math.max(0, Number(raw) || 0);
        badge.hidden = n === 0 && !mark;
        badge.textContent = mark || (n > 99 ? '99+' : String(n));
        b.setAttribute('aria-label', mark ? `${entry.name} (${mark === '!' ? 'failed' : 'answered'})` : n > 0 ? `${entry.name} (${n} new)` : entry.name);
        if (entry.id === 'admin') {
          const s = adminShown();
          b.dataset.state = s.state;
          if (s.last) b.dataset.last = s.last; else delete b.dataset.last;
        }
      }
      const visible = on && state.covered !== 'all' && !(state.covered === 'panel' && active === null);
      nav.hidden = !visible;
      if (!visible) { tip.hidden = true; }
      if (!on || state.covered === 'all') { sheet.hidden = true; note.hidden = true; }
      else if (SHEETS.includes(active) && sheet.hidden && state.covered === 'none' && !state.active.windowId) sheet.hidden = false;
      if (active !== 'admin') sheet.classList.remove('admin', 'jobs');
      if (active !== 'jeeves') note.hidden = true;
      nav.dataset.active = active ?? '';
      place();
    }

    /** Pin the rail under the header, inside the edge, above the composer; scroll if it must. */
    function place() {
      if (nav.hidden) return;
      const rect = (x) => (typeof x === 'function' ? x() : x)?.getBoundingClientRect?.();
      const topR = rect(opts.top), botR = rect(opts.bottom), edgeR = rect(opts.edge);
      const top = Math.round((topR ? topR.bottom : 0) + 8);
      const bottom = Math.round((botR && botR.height > 0 ? botR.top : innerHeight) - 8);
      const right = Math.round(innerWidth - (edgeR && edgeR.width > 0 ? edgeR.right : innerWidth) + 6);
      const room = bottom - top;
      // Too little room for one button (a small window, a keyboard): no rail, never an overlap.
      if (room < 48 || (edgeR && edgeR.width < 160)) { nav.style.visibility = 'hidden'; return; }
      nav.style.visibility = '';
      nav.style.top = `${top}px`;
      nav.style.right = `${right}px`;
      nav.style.maxHeight = `${room}px`;
      const r = nav.getBoundingClientRect();
      const beside = (box, h) => {
        box.style.right = `${Math.round(innerWidth - r.left + 8)}px`;
        const t = Math.min(Math.max(top, h), Math.max(top, bottom - box.offsetHeight));
        box.style.top = `${t}px`;
      };
      const b = state.active ? buttons.get(state.active.id)?.b : null;
      const at = b ? b.getBoundingClientRect().top : top;
      if (!sheet.hidden) beside(sheet, at);
      if (!note.hidden) beside(note, at);
    }

    // The app came back from the browser (Errors): the panel is "closed" as far as the app knows.
    const back = () => {
      if (state.active?.id !== 'errors') return;
      if (document.visibilityState === 'hidden') { state.errorsAway = true; return; }
      if (state.errorsAway) { state.errorsAway = false; state.active = null; render(); }
    };
    document.addEventListener('visibilitychange', back);
    root.addEventListener?.('blur', () => { if (state.active?.id === 'errors') state.errorsAway = true; });
    root.addEventListener?.('focus', back);
    // Esc closes the sheet and only the sheet (the PC orb would otherwise shrink to the orb too).
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && SHEETS.includes(state.active?.id) && !sheet.hidden) { e.preventDefault(); close(); } });
    root.addEventListener?.('resize', place);
    root.visualViewport?.addEventListener('resize', place);
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => place());
      for (const x of [opts.top, opts.bottom, opts.edge]) { const e = typeof x === 'function' ? x() : x; if (e?.nodeType === 1) ro.observe(e); }
    }
    opts.settingsBox?.addEventListener('change', () => { setShown(opts.settingsBox.checked); if (!opts.settingsBox.checked) close(true); render(); });

    render();
    return {
      onFrame, refresh, setCovered, place, close,
      get active() { return state.active?.id ?? null; },
      get element() { return nav; },
    };
  }

  root.DanRail = { create, REGISTRY, shown, setShown };
})(typeof window !== 'undefined' ? window : globalThis);
