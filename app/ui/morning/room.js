// The Morning Room: a dashboard of free tiles (weather, the most-covered story, headlines,
// a ticker and a YouTube player) on a 12-column grid. Shared by the PC window
// (morning.html) and the phone's card stack (phone.js).
//
// - Everything is drawn as text (textContent), never as markup: headlines are other
//   people's words. The data is cleaned by the core (WebAssembly) before drawing.
// - The user moves, resizes, expands, collapses, removes and adds tiles by hand; Dan does
//   the same with room_tile. A hand change is worked out here by the core, drawn at once,
//   and sent to the server, which keeps the layout per device.
// - The player is a youtube-nocookie embed driven through YouTube's postMessage protocol.
//   No YouTube script ever runs in this page; the embed is a separate, cross-origin frame.
(function () {
  const YT = 'https://www.youtube-nocookie.com';
  // How long the embed has to answer before the room offers YouTube itself.
  const STALL_MS = window.MORNING_STALL_MS || 15000;
  const COLS = 12;
  const ROW_PX = 58;
  const GAP_PX = 10;
  const STATES = { '-1': 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' };
  const NO_EMBED = new Set([101, 150, 152, 153]);
  const KIND_NAMES = { weather: 'Weather', 'top-story': 'Most covered', headlines: 'Headlines', ticker: 'Ticker', player: 'Live TV', search: 'YouTube search' };
  const SCOPE_NAMES = { world: 'World', india: 'India', local: 'Bengaluru & Karnataka', sport: 'Sport' };
  const ADD_CHOICES = [
    ['weather', '', 'Weather'], ['top-story', '', 'Most covered'], ['headlines', 'world', 'World headlines'],
    ['headlines', 'india', 'India headlines'], ['headlines', 'local', 'Bengaluru & Karnataka'], ['headlines', 'sport', 'Sport headlines'],
    ['ticker', '', 'Ticker'], ['player', '', 'Live TV (another player)'],
    ['search', '', 'YouTube search'],
  ];
  /** "12:34" or "1:05:00". */
  const clock = (sec) => {
    const s = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  };

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  };
  const button = (cls, text, label, onClick) => {
    const b = el('button', cls, text);
    b.type = 'button';
    if (label) { b.title = label; b.setAttribute('aria-label', label); }
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
    return b;
  };
  const core = () => window.MorningCore;

  function relative(then) {
    if (!then) return '';
    const now = Math.floor(Date.now() / 1000);
    try { if (core()?.ready) return core().call('relative', { now, then }); } catch { /* fall through */ }
    const m = Math.round((now - then) / 60);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  }
  function flag(code) {
    try { if (core()?.ready && code) return core().call('flag', { code }); } catch { /* none */ }
    return '';
  }

  /** The window's data, cleaned by the core (the same rules as the server) when it is loaded. */
  function clean(data) {
    if (!core()?.ready) return data;
    try {
      const out = core().call('check', { snapshot: data });
      // The core fills sections the update left out with empty ones; keep only what came.
      for (const k of Object.keys(out)) if (!(k in data)) delete out[k];
      return out;
    } catch { return data; }
  }

  // ── the player ───────────────────────────────────────────────────────

  /** The room's players are tiles t-player, t-player-2 and t-player-3; a command without one means the first. */
  const PLAYER_IDS = ['t-player', 't-player-2', 't-player-3'];
  const playerNumber = (id) => PLAYER_IDS.indexOf(id) + 1 || 1;

  class Player {
    constructor(room, id) {
      this.room = room;
      this.id = id;
      this.box = el('div', 'mr-player');
      this.frame = null;
      this.cmd = null;            // the play/offer/cue command now shown
      this.info = { state: 'idle' };
      this.wantMuted = true;
      this.ready = false;
      this.hidden = false;        // folded, behind an expanded tile, or a slim strip on the phone
      this.autoPaused = false;    // paused by the room because it was hidden
      this.onMessage = this.onMessage.bind(this);
      window.addEventListener('message', this.onMessage);
      this.drawIdle();
    }

    /** Sound is on (or asked for). */
    get audible() { return !!this.frame && !this.wantMuted; }

    drawIdle() {
      this.frame = null;
      this.ready = false;
      const idle = el('div', 'mr-player-idle');
      if (this.room.data.youtube === false) {
        idle.append(el('div', 'mr-big', '📺'), el('div', '', 'YouTube is not set up on the server yet.'));
        this.box.replaceChildren(idle);
        return;
      }
      idle.append(el('div', 'mr-big', '📺'), el('div', '', `Ask Dan to play a news channel${this.id === PLAYER_IDS[0] ? '' : ` on player ${playerNumber(this.id)}`}.`));
      const chans = this.room.data.channels ?? [];
      const mine = chans.filter(c => c.mine).sort((a, b) => Number(b.live) - Number(a.live));
      if (mine.length) {
        // The user's own channels: live ones first; a tap plays it here (live, else the latest upload).
        const row = el('div', 'mr-channels');
        row.append(el('div', 'mr-label', 'My channels'));
        for (const c of mine) {
          const chip = button(`mr-chip mr-channel${c.live ? ' mr-live' : ''}`, `${c.live ? '● ' : ''}${c.name}`, c.now ? `${c.name}: ${c.now}` : c.name,
            () => this.room.event({ event: 'play', channel: c.key, player: this.id }));
          row.append(chip);
        }
        idle.append(row);
      }
      const built = chans.filter(c => !c.mine);
      if (built.length) idle.append(el('div', 'mr-muted', `For example: ${built.slice(0, 4).map(c => `"play ${c.name}"`).join(', ')}.`));
      this.box.replaceChildren(idle);
    }

    play(cmd) {
      this.cmd = cmd;
      this.wantMuted = cmd.muted !== false;
      this.ready = false;
      this.autoPaused = false;
      if (!this.wantMuted) this.room.soundOn(this.id);
      this.info = { state: 'buffering', videoId: cmd.videoId, title: cmd.title, channel: cmd.channel, live: cmd.live, muted: this.wantMuted };
      const q = new URLSearchParams({
        enablejsapi: '1', autoplay: '1', mute: this.wantMuted ? '1' : '0', playsinline: '1', rel: '0',
        origin: location.origin,
      });
      const f = document.createElement('iframe');
      f.src = `${YT}/embed/${encodeURIComponent(cmd.videoId)}?${q}`;
      f.title = cmd.title || `YouTube player ${playerNumber(this.id)}`;
      f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      f.allowFullscreen = true;
      // YouTube refuses an embed that does not say which site it is on (errors 152/153).
      f.referrerPolicy = 'strict-origin-when-cross-origin';
      f.addEventListener('load', () => this.listen());
      // If the player never answers, say so instead of leaving a black box.
      clearTimeout(this.stallTimer);
      this.stallTimer = setTimeout(() => { if (this.frame === f && !this.ready) this.stalled(cmd); }, STALL_MS);
      this.frame = f;
      const bar = el('div', 'mr-player-bar');
      const name = el('span', 'mr-player-name', `${cmd.live ? '● LIVE · ' : ''}${cmd.channel || ''}`);
      this.unmute = button('mr-unmute', '🔇 Tap to unmute', 'Unmute', () => this.setSound(true));
      this.unmute.hidden = !this.wantMuted;
      bar.append(name, this.unmute);
      this.box.replaceChildren(f, bar);
      this.report();
    }

    /** A video ready to play: nothing loads until a tap (the phone's second player saves data this way). */
    cue(cmd) {
      this.stop(false);
      this.cmd = cmd;
      this.info = { state: 'cued', videoId: cmd.videoId, title: cmd.title, channel: cmd.channel, live: cmd.live, muted: true };
      const box = el('div', 'mr-player-idle mr-cued');
      box.append(el('div', 'mr-big', '▶'), el('div', 'mr-strong', `${cmd.live ? '● LIVE · ' : ''}${cmd.channel || cmd.title || 'Ready to play'}`));
      if (cmd.title && cmd.channel) box.append(el('div', 'mr-muted', cmd.title));
      box.append(button('mr-btn', 'Tap to play', `Play ${cmd.channel || 'it'}`, () => this.play({ ...cmd, action: 'play', muted: true })));
      this.box.replaceChildren(box);
      this.report();
    }

    offer(cmd) {
      this.stop(false);
      this.cmd = cmd;
      const box = el('div', 'mr-player-idle');
      box.append(el('div', 'mr-big', '▶'), el('div', 'mr-strong', cmd.title || 'This video'),
        el('div', 'mr-muted', 'Its owner allows it only on YouTube, so it cannot play inside the room.'));
      box.append(button('mr-btn', 'Open on YouTube', 'Open on YouTube', () => this.room.opts.openVideo(cmd.videoId)));
      this.box.replaceChildren(box);
    }

    /** The embed loaded nothing we can talk to: offer YouTube itself, or another try. */
    stalled(cmd) {
      this.info = { ...this.info, state: 'error', error: 5 };
      this.report();
      this.frame = null;
      const box = el('div', 'mr-player-idle');
      box.append(el('div', 'mr-big', '▶'), el('div', 'mr-strong', cmd.title || cmd.channel || 'This video'),
        el('div', 'mr-muted', 'The player did not start here.'));
      const row = el('div', 'mr-player-actions');
      row.append(button('mr-btn', 'Try again', 'Try again', () => this.play(cmd)),
        button('mr-btn', 'Open on YouTube', 'Open on YouTube', () => this.room.opts.openVideo(cmd.videoId)));
      box.append(row);
      this.box.replaceChildren(box);
    }

    stop(report = true) {
      clearTimeout(this.stallTimer);
      this.cmd = null;
      this.info = { state: 'idle' };
      this.wantMuted = true;
      this.autoPaused = false;
      this.drawIdle();
      if (report) this.room.event({ event: 'player', player: this.id, state: 'idle' });
    }

    /** Gone quiet without telling anyone (its tile is out in its own window, which plays it now). */
    silence() {
      clearTimeout(this.stallTimer);
      clearTimeout(this.reportTimer);
      this.cmd = null;
      this.info = { state: 'idle' };
      this.wantMuted = true;
      this.drawIdle();
    }

    /** Sound on or off. Only one player has sound: turning it on here mutes the others. */
    setSound(on, volume) {
      if (on) {
        this.room.soundOn(this.id);
        this.wantMuted = false;
        this.send('unMute');
        if (volume !== undefined) this.send('setVolume', [volume]);
        else if (!this.info.volume) this.send('setVolume', [60]);
        this.send('playVideo');
        this.autoPaused = false;
        this.info.muted = false;
      } else {
        this.wantMuted = true;
        this.send('mute');
        this.info.muted = true;
      }
      if (this.unmute) this.unmute.hidden = !this.wantMuted;
      this.report();
      this.room.layoutPlayers();
    }

    /** Folded or out of sight: pause it (never the one with sound); back in sight: carry on. */
    setHidden(hidden) {
      if (hidden === this.hidden) return;
      this.hidden = hidden;
      if (!this.frame) return;
      if (hidden && !this.audible && ['playing', 'buffering'].includes(this.info.state)) {
        this.autoPaused = true;
        this.send('pauseVideo');
      } else if (!hidden && this.autoPaused) {
        this.autoPaused = false;
        this.send('playVideo');
      }
    }

    /** Ask the embed to tell us about itself (repeated until it answers). */
    listen() {
      let tries = 0;
      const ask = () => {
        if (this.ready || !this.frame || tries++ > 20) return;
        this.post({ event: 'listening', id: 1, channel: 'widget' });
        setTimeout(ask, 250);
      };
      ask();
    }

    post(obj) {
      try { this.frame?.contentWindow?.postMessage(JSON.stringify(obj), YT); } catch { /* frame gone */ }
    }
    send(func, args = []) { this.post({ event: 'command', func, args, id: 1, channel: 'widget' }); }

    command(cmd) {
      switch (cmd.action) {
        case 'play': this.play(cmd); return;
        case 'cue': this.cue(cmd); return;
        case 'offer': this.offer(cmd); return;
        case 'stop': this.send('stopVideo'); this.stop(); return;
        case 'pause': this.autoPaused = false; this.send('pauseVideo'); return;
        case 'resume':
          if (this.cmd?.action === 'cue' && !this.frame) { this.play({ ...this.cmd, action: 'play', muted: true }); return; }
          this.send('playVideo'); return;
        case 'mute': this.setSound(false); return;
        case 'unmute': this.setSound(true); return;
        case 'volume': this.setSound(true, cmd.volume); return;
      }
    }

    onMessage(e) {
      if (!this.frame || e.origin !== YT || e.source !== this.frame.contentWindow) return;
      let d;
      try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
      if (!d || typeof d !== 'object') return;
      const before = JSON.stringify(this.info);
      if (d.event === 'onReady') {
        this.ready = true;
        if (!this.wantMuted) this.send('unMute');
        if (this.hidden && this.wantMuted) { this.autoPaused = true; this.send('pauseVideo'); }
      } else if (d.event === 'onStateChange' && STATES[d.info] !== undefined) {
        this.info.state = STATES[d.info];
      } else if (d.event === 'onError') {
        const code = Number(d.info);
        this.info.state = 'error';
        this.info.error = Number.isInteger(code) && code >= 0 && code < 1000 ? code : 5;
        if (NO_EMBED.has(code) && this.cmd) { const c = this.cmd; this.report(); this.offer(c); return; }
      } else if (d.event === 'infoDelivery' && d.info && typeof d.info === 'object') {
        this.ready = true;
        const i = d.info;
        if (STATES[i.playerState] !== undefined) this.info.state = STATES[i.playerState];
        if (Number.isFinite(i.volume)) this.info.volume = Math.max(0, Math.min(100, Math.round(i.volume)));
        if (typeof i.muted === 'boolean') {
          this.info.muted = i.muted;
          // Sound turned on inside YouTube's own controls: the others go quiet.
          if (!i.muted && this.wantMuted) { this.wantMuted = false; this.room.soundOn(this.id); this.room.layoutPlayers(); }
        }
      } else {
        return;
      }
      if (this.info.state === 'playing') delete this.info.error;
      if (this.unmute) this.unmute.hidden = this.info.muted === false;
      if (JSON.stringify(this.info) !== before) this.report();
    }

    report() {
      clearTimeout(this.reportTimer);
      // A burst of changes (buffering, playing, volume) goes as one event.
      this.reportTimer = setTimeout(() => { this.room.event({ event: 'player', player: this.id, ...this.info }); this.room.layoutPlayers(); }, 150);
    }

    /** Move the player into a (re)drawn tile without reloading the video. */
    attach(host) { if (this.box.parentNode !== host) host.replaceChildren(this.box); }
    destroy() { window.removeEventListener('message', this.onMessage); clearTimeout(this.reportTimer); clearTimeout(this.stallTimer); }
  }

  // ── the room ─────────────────────────────────────────────────────────

  class Room {
    /**
     * opts: { device: 'pc' | 'phone', send(event) -> Promise, openLink(url), openVideo(videoId), toast(text) }
     */
    constructor(host, data, opts) {
      this.host = host;
      this.opts = opts;
      this.device = opts.device;
      // A tile out in its own window (PC): the room draws only that tile, filling the window.
      this.single = opts.single || null;
      this.band = null;             // { count } while the tiles are out and this room is a band
      this.out = new Set();         // tiles out in their own windows (PC): the room keeps an empty spot
      this.data = clean(data ?? {});
      this.root = el('div', `mr-room mr-${this.device}${this.single ? ' mr-single' : ''}`);
      this.head = el('div', 'mr-head');
      // The spoken morning review's bar: what Dan is reading, and buttons to steer him.
      this.reviewBar = el('div', 'mr-review');
      this.reviewBar.hidden = true;
      this.reviewBar.setAttribute('role', 'status');
      this.review = null;           // { label, step, total, title } while a review runs
      this.focus = null;            // { tile, item } the review is on
      this.grid = el('div', 'mr-grid');
      this.bandBar = el('div', 'mr-band-bar');
      this.bandBar.hidden = true;
      this.root.append(this.head, this.reviewBar, this.grid, this.bandBar);
      host.replaceChildren(this.root);
      this.players = new Map();     // tile id -> Player
      this.lead = PLAYER_IDS[0];    // the phone shows this player large (the one with sound, else the last tapped)
      this.tickTimer = setInterval(() => this.refreshTimes(), 30_000);
      this.render();
      if (!this.single) this.event({ event: 'ready' });
    }

    /** A player command for a player this view does not draw (out in a tile window, or not this tile). */
    notMine(cmd) {
      if (!['play', 'cue', 'offer', 'stop', 'pause', 'resume', 'mute', 'unmute', 'volume'].includes(cmd?.action)) return false;
      if (this.band) return true;
      if (!this.single && this.out.has(cmd.player || PLAYER_IDS[0])) return true;
      return !!this.single && (cmd.player || PLAYER_IDS[0]) !== this.single;
    }

    /**
     * The tiles went out into their own windows: this room becomes a small band (and stops
     * its own players quietly: the tile windows play them now). null brings it back.
     */
    setBand(band) {
      this.band = band;
      this.root.classList.toggle('mr-band', !!band);
      this.bandBar.hidden = !band;
      if (band) {
        for (const p of this.players.values()) p.silence();
        const text = el('span', 'mr-band-text', `❄ Morning Room · ${band.count} tile${band.count === 1 ? '' : 's'} out`);
        const back = this.opts.bringBack ? [button('mr-btn mr-bring-back', '⤺ Bring back', 'Bring every tile back into the room', () => this.opts.bringBack())] : [];
        const tools = this.opts.headTools?.();
        this.bandBar.replaceChildren(text, ...back, ...(tools ? [tools] : []));
      } else {
        this.root.classList.remove('mr-bursting');
        this.root.classList.add('mr-gathered');
        setTimeout(() => this.root.classList.remove('mr-gathered'), 420);
        this.renderHead();
      }
    }

    /** The tiles that are out in their own windows: their spots here stay empty and quiet. */
    setOut(ids) {
      const out = new Set((ids ?? []).map(String));
      if (out.size === this.out.size && [...out].every(id => this.out.has(id))) return;
      this.out = out;
      for (const [id, p] of this.players) if (out.has(id)) p.silence();
      this.render();
    }

    /** Where each visible tile is, for the app to open its window in the same spot. */
    tileRects() {
      return [...this.grid.querySelectorAll(':scope > .mr-tile:not([hidden]):not(.mr-out)')].map((n) => {
        const r = n.getBoundingClientRect();
        return { id: n.dataset.id, title: n.querySelector('.mr-tile-name')?.textContent ?? '', x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      });
    }

    get layout() { return this.data.layout ?? { tiles: [] }; }

    update(data) {
      this.data = clean({ ...this.data, ...data });
      // An idle player lists the channels: redraw it when they change.
      if ('channels' in data) for (const p of this.players.values()) if (!p.cmd) p.drawIdle();
      this.render();
    }

    event(e) { Promise.resolve(this.opts.send(e)).catch(() => {}); }
    command(cmd) {
      if (this.notMine(cmd)) return;
      if (this.single && (cmd?.action === 'review' || cmd?.action === 'review_end')) return;
      switch (cmd?.action) {
        case 'focus': this.focus = { tile: String(cmd.tile ?? ''), item: Number.isInteger(cmd.item) ? cmd.item : null }; this.showFocus(true); return;
        case 'review': this.review = { label: String(cmd.label ?? ''), step: cmd.step ?? 0, total: cmd.total ?? 0, title: String(cmd.title ?? '') }; this.drawReview(); return;
        case 'review_end': this.review = null; this.focus = null; this.drawReview(); this.showFocus(false); return;
        // Tiles out into their own windows and back: the PC window does those (morning.js).
        case 'popout': case 'popout_all': case 'gather': return;
        default: this.player(cmd?.player).command(cmd);
      }
    }

    /** A player by tile id (made when first needed; an unknown id means the first player). */
    player(id) {
      const key = PLAYER_IDS.includes(id) ? id : PLAYER_IDS[0];
      let p = this.players.get(key);
      if (!p) { p = new Player(this, key); this.players.set(key, p); }
      return p;
    }

    /** The one-sound rule: a player with sound mutes every other. */
    soundOn(id) {
      this.lead = id;
      for (const [other, p] of this.players) if (other !== id && !p.wantMuted) p.setSound(false);
    }

    /** Which players show and play: on the phone the lead is large and the rest are slim strips. */
    layoutPlayers() {
      const tiles = this.layout.tiles.filter(t => t.type === 'player');
      const audible = tiles.find(t => this.players.get(t.id)?.audible);
      if (audible) this.lead = audible.id;
      if (!tiles.some(t => t.id === this.lead) && tiles.length) this.lead = tiles[0].id;
      const expanded = this.layout.tiles.find(t => t.state === 'expanded');
      for (const t of tiles) {
        const node = this.grid.querySelector(`:scope > [data-id="${CSS.escape(t.id)}"]`);
        const slim = this.device === 'phone' && tiles.length > 1 && t.id !== this.lead && t.state !== 'collapsed';
        node?.classList.toggle('mr-slim', slim);
        if (node && slim) node.style.gridRow = 'auto / span 1';
        else if (node && this.device === 'phone') node.style.gridRow = `auto / span ${t.state === 'collapsed' ? 1 : t.h}`;
        const hidden = t.state === 'collapsed' || (!!expanded && expanded !== t) || slim || this.out.has(t.id);
        const p = this.players.get(t.id);
        p?.setHidden(hidden);
        const strip = node?.querySelector('.mr-strip');
        if (strip && p) strip.textContent = `🔈 ${p.info.channel || p.info.title || (p.cmd ? 'Player' : 'Nothing playing')} · tap for sound`;
      }
    }

    /** The review bar: "Morning review · World 3 of 6", the line being read, and its buttons. */
    drawReview() {
      const r = this.review;
      this.reviewBar.hidden = !r;
      if (!r) { this.reviewBar.replaceChildren(); return; }
      const waiting = r.step === 0 || /^Paused/.test(r.title);
      const where = el('div', 'mr-review-where', r.step ? `Morning review · ${r.label} · ${r.step} of ${r.total}` : r.label);
      const line = el('div', 'mr-review-line', r.title);
      const send = (action) => this.event({ event: 'review', action });
      const buttons = el('div', 'mr-review-buttons');
      buttons.append(
        button('mr-tool mr-review-btn', '⏮', 'Back', () => send('back')),
        waiting
          ? button('mr-btn mr-review-go', r.step === 0 ? 'Start' : 'Carry on', r.step === 0 ? 'Start the review' : 'Carry on', () => send(r.step === 0 ? 'start' : 'resume'))
          : button('mr-tool mr-review-btn', '⏸', 'Pause', () => send('pause')),
        button('mr-tool mr-review-btn', '⏭', 'Skip', () => send('next')),
        button('mr-btn mr-ghost', 'More', 'More on this', () => send('more')),
        button('mr-btn mr-ghost', 'Play', 'Play the live channel', () => send('play')),
        button('mr-tool mr-review-btn', '⏹', 'Stop the review', () => send('stop')),
      );
      this.reviewBar.replaceChildren(el('div', 'mr-review-text'), buttons);
      this.reviewBar.firstChild.append(where, line);
    }

    /** Light up the tile (and headline) the review is reading; scroll it into view. */
    showFocus(scroll) {
      for (const n of this.grid.querySelectorAll('.mr-focus, .mr-item-focus')) n.classList.remove('mr-focus', 'mr-item-focus');
      const f = this.focus;
      if (!f?.tile) return;
      const node = this.grid.querySelector(`:scope > [data-id="${CSS.escape(f.tile)}"]`);
      if (!node) return;
      node.classList.add('mr-focus');
      const item = f.item === null ? null : node.querySelectorAll('.mr-list > li')[f.item];
      item?.classList.add('mr-item-focus');
      if (scroll) {
        try { (item ?? node).scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* old web view */ }
      }
    }

    /** A hand change: worked out by the core, drawn at once, saved on the server. */
    change(op) {
      if (this.single || this.band) return;
      if (!core()?.ready) { this.opts.toast?.('The room is still loading.'); return; }
      try {
        const layout = core().call('apply', { layout: this.layout, op, device: this.device });
        this.data.layout = layout;
        this.render();
        this.event({ event: 'layout', layout });
      } catch (e) {
        this.opts.toast?.(String(e.message ?? e));
      }
    }

    renderHead() {
      if (this.single) { this.head.hidden = true; return; }
      const title = el('div', 'mr-title', 'Morning Room');
      const when = el('div', 'mr-asof');
      when.dataset.asof = String(this.data.asOf ?? '');
      when.textContent = this.data.asOf ? `Updated ${relative(this.data.asOf)}` : '';
      const add = document.createElement('select');
      add.className = 'mr-add';
      add.setAttribute('aria-label', 'Add a tile');
      add.append(new Option('+ Add tile', ''));
      ADD_CHOICES.forEach(([type, scope, label], i) => add.append(new Option(label, String(i))));
      add.addEventListener('change', () => {
        const c = ADD_CHOICES[Number(add.value)];
        add.value = '';
        if (c) this.change({ action: 'add', type: c[0], ...(c[1] ? { scope: c[1] } : {}) });
      });
      const reset = button('mr-btn mr-ghost', 'Reset', 'Back to the starting layout', () => this.change({ action: 'reset' }));
      // The PC window adds its own minimise / maximise / close buttons (it has no title bar).
      const tools = this.opts.headTools?.();
      this.head.replaceChildren(title, when, el('span', 'mr-gap'), add, reset, ...(tools ? [tools] : []));
    }

    refreshTimes() {
      for (const t of this.root.querySelectorAll('[data-asof]')) {
        const n = Number(t.dataset.asof);
        if (n) t.textContent = `${t.classList.contains('mr-asof') ? 'Updated ' : ''}${relative(n)}`;
      }
    }

    render() {
      this.renderHead();
      const tiles = this.single
        ? this.layout.tiles.filter(t => t.id === this.single).map(t => ({ ...t, state: 'normal' }))
        : [...this.layout.tiles];
      const expanded = tiles.find(t => t.state === 'expanded');
      this.grid.classList.toggle('mr-has-expanded', !!expanded);
      this.grid.style.setProperty('--row', `${ROW_PX}px`);
      const keep = new Set();
      for (const t of tiles) {
        let node = this.grid.querySelector(`:scope > [data-id="${CSS.escape(t.id)}"]`);
        if (!node) { node = el('section', 'mr-tile'); node.dataset.id = t.id; this.grid.append(node); }
        keep.add(node);
        this.drawTile(node, t, expanded);
      }
      for (const node of [...this.grid.children]) if (!keep.has(node)) node.remove();
      this.showFocus(false);
      // A player whose tile was removed stops and goes away.
      for (const [id, p] of this.players) {
        if (tiles.some(t => t.type === 'player' && t.id === id)) continue;
        if (p.cmd) p.stop();
        p.box.remove();
        p.destroy();
        this.players.delete(id);
      }
      this.layoutPlayers();
    }

    drawTile(node, t, expanded) {
      const rows = t.state === 'collapsed' ? 1 : t.h;
      const out = !this.single && this.out.has(t.id);
      node.className = `mr-tile mr-${t.type} mr-${t.state}${out ? ' mr-out' : ''}`;
      node.hidden = !!expanded && expanded !== t;
      if (this.device === 'phone') {
        node.style.gridColumn = '1 / -1';
        node.style.gridRow = `auto / span ${rows}`;
        node.style.order = String(t.y);
      } else {
        node.style.gridColumn = `${t.x + 1} / span ${Math.min(t.w, COLS - t.x)}`;
        node.style.gridRow = `${t.y + 1} / span ${rows}`;
      }
      const name = t.title || (t.type === 'headlines' ? SCOPE_NAMES[t.scope] ?? 'Headlines' : KIND_NAMES[t.type]);
      const bar = el('header', 'mr-tile-bar');
      const label = el('span', 'mr-tile-name', name);
      const tools = el('span', 'mr-tile-tools');
      if (this.device === 'phone') {
        tools.append(
          button('mr-tool', '↑', `Move ${name} up`, () => this.step(t, -1)),
          button('mr-tool', '↓', `Move ${name} down`, () => this.step(t, 1)),
        );
      }
      tools.append(
        button('mr-tool', t.state === 'collapsed' ? '▢' : '▁', t.state === 'collapsed' ? `Show ${name}` : `Fold ${name}`,
          () => this.change({ action: t.state === 'collapsed' ? 'restore' : 'collapse', tile: t.id })),
        button('mr-tool', t.state === 'expanded' ? '🗗' : '⛶', t.state === 'expanded' ? `Back to the grid` : `Fill the room with ${name}`,
          () => this.change({ action: t.state === 'expanded' ? 'restore' : 'expand', tile: t.id })),
        button('mr-tool', '×', `Remove ${name}`, () => this.change({ action: 'remove', tile: t.id })),
      );
      if (this.opts.popOut && !this.single && !out) {
        tools.prepend(button('mr-tool', '↗', `Pop ${name} out into its own window`, () => this.opts.popOut(t.id)));
        bar.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) this.opts.popOut(t.id); });
      }
      bar.append(label, ...(this.single ? [] : [tools]));
      if (this.single) this.opts.tileBar?.(bar);
      // The body stays in place (never taken out and put back), so a playing video is not reloaded.
      const oldBar = node.querySelector(':scope > .mr-tile-bar');
      if (oldBar) oldBar.replaceWith(bar); else node.prepend(bar);
      let body = node.querySelector(':scope > .mr-tile-body');
      if (!body) { body = el('div', 'mr-tile-body'); node.append(body); }
      node.querySelector(':scope > .mr-grip')?.remove();
      body.hidden = t.state === 'collapsed' || out;
      node.querySelector(':scope > .mr-out-spot')?.remove();
      if (out) {
        const spot = el('div', 'mr-out-spot');
        spot.append(el('span', 'mr-out-text', `↗ ${name} is in its own window`),
          button('mr-btn mr-bring-back', '⤺ Bring back', `Put ${name} back in the room`, () => this.opts.bringBack?.(t.id)));
        node.append(spot);
      } else if (t.state !== 'collapsed') this.drawBody(body, t);
      if (this.device === 'pc' && t.state === 'normal' && !expanded && !this.single && !out) {
        this.dragToMove(node, bar, t);
        const grip = el('div', 'mr-grip');
        grip.title = 'Drag to resize';
        this.dragToResize(node, grip, t);
        node.append(grip);
      }
    }

    /** On the phone tiles stack, and a move's y is the place in the list (0 = top). */
    step(t, dir) {
      const order = [...this.layout.tiles].sort((a, b) => a.y - b.y || a.x - b.x);
      const to = order.findIndex(x => x.id === t.id) + dir;
      if (to < 0 || to >= order.length) return;
      this.change({ action: 'move', tile: t.id, x: 0, y: to });
    }

    cell(clientX, clientY) {
      const r = this.grid.getBoundingClientRect();
      const colW = (r.width + GAP_PX) / COLS;
      return {
        x: Math.max(0, Math.min(COLS - 1, Math.floor((clientX - r.left) / colW))),
        y: Math.max(0, Math.floor((clientY - r.top + this.grid.scrollTop) / (ROW_PX + GAP_PX))),
        colW,
      };
    }

    ghost(x, y, w, h) {
      let g = this.grid.querySelector(':scope > .mr-ghost-tile');
      if (!g) { g = el('div', 'mr-ghost-tile'); this.grid.append(g); }
      g.style.gridColumn = `${x + 1} / span ${Math.min(w, COLS - x)}`;
      g.style.gridRow = `${y + 1} / span ${h}`;
      return g;
    }

    dragToMove(node, bar, t) {
      bar.classList.add('mr-draggable');
      bar.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button')) return;
        e.preventDefault();
        const start = this.cell(e.clientX, e.clientY);
        const grabX = start.x - t.x, grabY = start.y - t.y;
        let to = { x: t.x, y: t.y }, moved = false;
        bar.setPointerCapture(e.pointerId);
        const move = (m) => {
          const c = this.cell(m.clientX, m.clientY);
          to = { x: Math.max(0, Math.min(COLS - t.w, c.x - grabX)), y: Math.max(0, c.y - grabY) };
          moved ||= to.x !== t.x || to.y !== t.y;
          node.classList.add('mr-dragging');
          this.ghost(to.x, to.y, t.w, t.h);
        };
        const up = () => {
          bar.removeEventListener('pointermove', move);
          node.classList.remove('mr-dragging');
          this.grid.querySelector(':scope > .mr-ghost-tile')?.remove();
          if (moved) this.change({ action: 'move', tile: t.id, x: to.x, y: to.y });
        };
        bar.addEventListener('pointermove', move);
        bar.addEventListener('pointerup', up, { once: true });
        bar.addEventListener('pointercancel', up, { once: true });
      });
    }

    dragToResize(node, grip, t) {
      grip.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        let size = { w: t.w, h: t.h };
        grip.setPointerCapture(e.pointerId);
        const move = (m) => {
          const c = this.cell(m.clientX, m.clientY);
          size = { w: Math.max(1, Math.min(COLS - t.x, c.x - t.x + 1)), h: Math.max(1, Math.min(12, c.y - t.y + 1)) };
          this.ghost(t.x, t.y, size.w, size.h);
        };
        const up = () => {
          grip.removeEventListener('pointermove', move);
          this.grid.querySelector(':scope > .mr-ghost-tile')?.remove();
          if (size.w !== t.w || size.h !== t.h) this.change({ action: 'resize', tile: t.id, w: size.w, h: size.h });
        };
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', up, { once: true });
        grip.addEventListener('pointercancel', up, { once: true });
      });
    }

    // ── tile contents (all text) ──

    drawBody(body, t) {
      if (t.type === 'player') {
        const p = this.player(t.id);
        p.attach(body);
        // A slim strip on the phone: its name, and a tap gives it the sound (and the big place).
        body.querySelector(':scope > .mr-strip')?.remove();
        if (this.device === 'phone') {
          body.append(button('mr-strip', '', `Sound on ${t.title || 'this player'}`, () => {
            if (p.frame) p.setSound(true);
            else if (p.cmd?.action === 'cue') p.play({ ...p.cmd, action: 'play', muted: false });
            else { this.lead = t.id; this.layoutPlayers(); }
          }));
        }
        body.querySelector(':scope > .mr-quota')?.remove();
        const q = this.data.quota;
        if (q && this.data.youtube !== false && q.cap) {
          body.append(el('div', 'mr-quota', `YouTube today: ${q.units} of ${q.cap} units · ${q.searches} of ${q.searchCap} searches`));
        }
        return;
      }
      body.replaceChildren();
      if (t.type === 'weather') this.drawWeather(body);
      else if (t.type === 'top-story') this.drawTop(body);
      else if (t.type === 'headlines') this.drawHeadlines(body, t.scope || 'world');
      else if (t.type === 'ticker') this.drawTicker(body);
      else if (t.type === 'search') this.drawSearch(body);
    }

    /** The latest YouTube search: a tap plays a result in the player (or opens YouTube for one it cannot). */
    drawSearch(body) {
      const r = this.data.search;
      if (!r || !r.query) {
        body.append(el('div', 'mr-muted', 'Ask Dan to find something on YouTube, for example "find the Lok Sabha debate".'));
        return;
      }
      body.append(el('div', 'mr-muted mr-search-query', `“${r.query}”${r.liveOnly ? ' · live now' : ''}${r.cached ? ' · saved results' : ''}`));
      if (!(r.items ?? []).length) { body.append(el('div', 'mr-muted', 'Nothing found.')); return; }
      const list = el('ol', 'mr-list mr-results');
      for (const v of r.items) {
        const li = el('li');
        const play = button('mr-link mr-headline', v.title, v.embeddable ? `Play: ${v.title}` : `Open on YouTube: ${v.title}`,
          () => (v.embeddable ? this.event({ event: 'play', videoId: v.videoId }) : this.opts.openVideo(v.videoId)));
        li.append(play);
        const meta = el('div', 'mr-meta');
        meta.append(document.createTextNode(`${v.channel}${v.published ? ' · ' : ''}`));
        if (v.published) { const when = el('span', '', relative(v.published)); when.dataset.asof = String(v.published); meta.append(when); }
        meta.append(v.live ? el('span', 'mr-badge mr-live', 'LIVE') : v.duration ? el('span', 'mr-badge', clock(v.duration)) : document.createTextNode(''));
        if (!v.embeddable) meta.append(el('span', 'mr-badge', 'YouTube only'));
        li.append(meta);
        list.append(li);
      }
      body.append(list);
    }

    link(text, url, cls) {
      const a = el('button', `mr-link ${cls ?? ''}`, text);
      a.type = 'button';
      if (url) {
        a.title = url;
        a.addEventListener('click', () => this.opts.openLink(url));
      } else {
        a.disabled = true;
      }
      return a;
    }

    stale(body, note) { if (note) body.append(el('div', 'mr-stale', `⚠ ${note}`)); }

    drawWeather(body) {
      const w = this.data.weather;
      if (!w) { body.append(el('div', 'mr-muted', 'Weather is on its way…')); return; }
      const now = el('div', 'mr-weather-now');
      now.append(el('span', 'mr-temp', `${Math.round(w.temp)}°`), el('span', 'mr-cond', w.condition));
      body.append(el('div', 'mr-place', w.place), now,
        el('div', 'mr-muted', `Feels like ${Math.round(w.feelsLike)}° · sunrise ${w.sunrise} · sunset ${w.sunset}`));
      const days = el('div', 'mr-days');
      for (const [name, d] of [['Today', w.today], ['Tomorrow', w.tomorrow]]) {
        if (!d) continue;
        const day = el('div', 'mr-day');
        day.append(el('b', '', name), el('span', '', `${Math.round(d.high)}° / ${Math.round(d.low)}°`), el('span', 'mr-muted', `☂ ${d.rainChance}%`));
        days.append(day);
      }
      body.append(days);
      const asof = el('div', 'mr-when');
      asof.dataset.asof = String(w.asOf ?? '');
      asof.textContent = relative(w.asOf);
      body.append(asof);
      if (w.stale) this.stale(body, 'The weather service is not answering; this may be old.');
    }

    drawTop(body) {
      const t = this.data.top;
      if (!t) { body.append(el('div', 'mr-muted', 'Working out the most-covered story…')); return; }
      body.append(el('div', 'mr-label', `Carried by ${t.outletCount} outlets`), el('div', 'mr-top-title', t.title));
      if (t.summary) body.append(el('div', 'mr-summary', t.summary));
      const outlets = el('div', 'mr-outlets');
      for (const o of t.outlets ?? []) outlets.append(this.link(o.name, o.url, 'mr-chip'));
      body.append(outlets);
      if (t.method === 'feeds') body.append(el('div', 'mr-muted', 'Worked out from the room\'s own feeds.'));
      if (t.stale) this.stale(body, 'This may be a little old.');
    }

    drawHeadlines(body, scope) {
      const feed = (this.data.feeds ?? []).find(f => f.scope === scope);
      if (!feed) { body.append(el('div', 'mr-muted', 'No headlines yet.')); return; }
      if (feed.stale) this.stale(body, feed.note || 'Some feeds are down; the list may be a little old.');
      const list = el('ol', 'mr-list');
      for (const h of feed.items ?? []) {
        const li = el('li');
        li.append(this.link(h.title, h.url, 'mr-headline'));
        const meta = el('div', 'mr-meta');
        const f = flag(h.country);
        // Only the Sport tile shows the feed's own category ("Cricket", "Football"...): the other
        // tiles keep exactly the shape they had (source and age), whatever their feeds carry.
        const cat = scope === 'sport' && h.category ? ` · ${h.category}` : '';
        meta.append(document.createTextNode(`${f ? `${f} ` : ''}${h.source}${cat} · `));
        const when = el('span', '', relative(h.published));
        when.dataset.asof = String(h.published ?? '');
        meta.append(when);
        if (h.outlets > 1) meta.append(el('span', 'mr-badge', `${h.outlets} outlets`));
        li.append(meta);
        list.append(li);
      }
      body.append(list);
    }

    drawTicker(body) {
      const items = this.data.ticker ?? [];
      const track = el('div', 'mr-ticker-track');
      // Twice over, so the scroll loops without a gap.
      for (let n = 0; n < 2; n++) {
        for (const h of items) {
          track.append(this.link(`${h.source}: ${h.title}`, h.url, 'mr-ticker-item'));
        }
      }
      track.style.animationDuration = `${Math.max(30, items.length * 6)}s`;
      body.append(track);
    }

    destroy() { clearInterval(this.tickTimer); for (const p of this.players.values()) p.destroy(); }
  }

  window.MorningRoom = {
    /** Draw a room into `host`. Returns the room: update(data), command(cmd), destroy(). */
    mount(host, data, opts) { return new Room(host, data, opts); },
  };
})();
