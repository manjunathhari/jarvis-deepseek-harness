// The Morning Room window on the PC. It reads its own data from the app, draws the room
// (room.js), and talks back only through two commands: room_event (player state, layout)
// and room_open_link (a headline or outlet the room shows, or a video on YouTube).
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
// Tauri's event.listen hears an event sent to ANY window (emit_to only picks who it is meant
// for). Events about this window alone (fly back, tiles home, room commands) are heard on this
// window's own listener, or every room and tile window would act on every other one's.
const here = window.__TAURI__.webviewWindow?.getCurrentWebviewWindow?.();
const listenHere = (name, fn) => (here ? here.listen(name, fn) : listen(name, fn));

let room = null;
// A tile out in its own window has the label "<room>--<tile>"; it draws only that tile.
const tileId = (window.DanWindow?.label ?? '').split('--')[1] || null;
const lastPlayer = new Map();   // player id -> the play/offer/cue command it shows

function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
}

// The window has no Windows title bar: the room's header moves it (../winctl.js), and
// minimise / maximise / close show at its right end on hover.
const opts = {
  headTools: () => window.DanWindow.controls(),
  device: 'pc',
  single: tileId,
  // A tile window: its bar moves it; ⤺ (or a double click on the bar) sends this tile home.
  tileBar: (bar) => {
    window.DanWindow.moveBy(bar, () => gather(tileId));
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'mr-bring-back mr-bring-back-small';
    back.textContent = '⤺ Back';
    back.title = back.ariaLabel = 'Put this tile back in the room';
    back.addEventListener('click', () => gather(tileId));
    bar.append(back, window.DanWindow.controls() ?? '');
  },
  // The room: "Bring back" on the band (every tile), or on a tile's empty spot (that one).
  bringBack: (tile) => gather(tile),
  // The room: a double click on one tile's bar (or its ↗) sends only that tile out.
  popOut: (tile) => popOut(tile),
  send: (event) => invoke('room_event', { event }),
  openLink: (url) => invoke('room_open_link', { url }).catch((e) => toast(String(e))),
  openVideo: (videoId) => invoke('room_open_link', { videoId }).catch((e) => toast(String(e))),
  toast,
};

async function load() {
  let w;
  try { w = await invoke('window_content'); } catch { toast('This window has no content.'); return; }
  const data = w.room?.data ?? {};
  if (room) room.update(data);
  else {
    room = window.MorningRoom.mount(document.getElementById('room'), data, opts);
    if (!tileId) { window.DanWindow.moveBy(room.head, burst); window.DanWindow.moveBy(room.bandBar, () => gather()); }
    else requestAnimationFrame(() => document.body.classList.add('mr-broke-out'));
  }
  if (!tileId) {
    const out = Array.isArray(w.room?.out) ? w.room.out : [];
    room.setOut(out);
    if (w.room?.burst) { if (!room.band || room.band.count !== out.length) room.setBand({ count: out.length }); }
    else if (room.band) room.setBand(null);
  }
  // Play commands that came while this window was still loading.
  for (const [id, cmd] of Object.entries(w.room?.players ?? {})) {
    if (JSON.stringify(cmd) === lastPlayer.get(id)) continue;
    lastPlayer.set(id, JSON.stringify(cmd));
    room.command(cmd);
  }
  watchForBlank();
}

/**
 * Safety net: a room that holds tiles in it but shows none of them (no size, or see-through)
 * two seconds after drawing reloads itself once, as closing and opening it would. Never in a
 * loop (once a minute at most), and not while it is a band or every tile is out.
 */
let blankTimer = 0;
function watchForBlank() {
  if (tileId) return;
  clearTimeout(blankTimer);
  blankTimer = setTimeout(() => {
    if (!room || room.band || document.visibilityState === 'hidden') return;
    const home = [...document.querySelectorAll('.mr-grid > .mr-tile:not([hidden]):not(.mr-out)')];
    if (!home.length) return;
    const shown = home.some((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && Number(getComputedStyle(n).opacity) > 0.5; });
    if (shown) return;
    const last = Number(sessionStorage.getItem('mr-blank-reload') || 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem('mr-blank-reload', String(Date.now()));
    console.warn('morning room: tiles in the room but none drawn; reloading once');
    location.reload();
  }, 2000);
}

/** Double-click on the room: the tiles frost, crack free and go out into their own windows. */
async function burst() {
  if (!room || room.band) return;
  const tiles = room.tileRects();
  if (!tiles.length) return;
  room.root.classList.add('mr-bursting');
  await new Promise(r => setTimeout(r, 170));
  try {
    await invoke('room_burst', { tiles, whole: true });
    await load();
  } catch (e) {
    room.root.classList.remove('mr-bursting');
    toast(String(e));
  }
}

/** Double-click on one tile (or its ↗): only that tile goes out; the room stays as it is. */
async function popOut(tile) {
  if (!room || room.band) return;
  const rect = room.tileRects().find(t => t.id === tile);
  if (!rect) return;
  try {
    await invoke('room_burst', { tiles: [rect], whole: false });
    await load();
  } catch (e) { toast(String(e)); }
}

/** "Bring back": every tile flies back, or only `tile` (a tile window's ⤺, or its empty spot). */
function gather(tile) {
  invoke('room_gather', tile ? { tile } : {}).catch((e) => toast(String(e)));
}

// Only a tile window flies back. (The room heard this too once, turned every tile see-through
// and stayed blank until it was closed and opened again.)
listenHere('room-gather', () => { if (tileId) document.body.classList.add('mr-fly-back'); });
listenHere('room-gathered', () => {
  if (!room || tileId) return;
  document.body.classList.remove('mr-fly-back');
  // The players that came back play here again: what each was last told.
  lastPlayer.clear();
  load();
});

listen('content-updated', load);
listenHere('room-cmd', ({ payload }) => {
  if (!room || !payload?.cmd) return;
  // Dan sends tiles out into their own windows, or brings them back: the room does it.
  const { action, tile } = payload.cmd;
  if (action === 'popout' || action === 'popout_all' || action === 'gather') {
    if (tileId) return;
    if (action === 'popout') popOut(tile);
    else if (action === 'popout_all') burst();
    else gather(tile);
    return;
  }
  if (['play', 'offer', 'cue'].includes(payload.cmd.action)) lastPlayer.set(payload.cmd.player || 't-player', JSON.stringify(payload.cmd));
  room.command(payload.cmd);
});

// The core (WebAssembly, a local file) cleans the data before the first drawing. If it
// cannot load, the room still draws (the server and the gate cleaned it already), without hand changes.
window.MorningCore.load()
  .catch((e) => toast(`Hand changes are off: ${e.message ?? e}`))
  .finally(load);
