// The Morning Room window on the PC. It reads its own data from the app, draws the room
// (room.js), and talks back only through two commands: room_event (player state, layout)
// and room_open_link (a headline or outlet the room shows, or a video on YouTube).
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

let room = null;
let lastPlayer = null;

function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
}

// The window has no Windows title bar: the room's own header moves it, and small
// minimise / maximise / close buttons show at its right end on hover.
const appWindow = window.__TAURI__.window?.getCurrentWindow?.();
let winTools = null;
function headTools() {
  if (!appWindow) return null;
  if (winTools) return winTools;
  winTools = document.createElement('div');
  winTools.className = 'mr-winctl';
  const add = (cls, glyph, label, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `mr-winbtn ${cls}`;
    b.textContent = glyph;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', () => { fn().catch(() => {}); });
    winTools.append(b);
  };
  add('', '\u2014', 'Minimise', () => appWindow.minimize());
  add('', '\u2610', 'Maximise', () => appWindow.toggleMaximize());
  add('mr-winclose', '\u2715', 'Close', () => appWindow.close());
  return winTools;
}

/** Dragging the header (not its buttons) moves the window; a double click maximises. */
function makeHeadMove(head) {
  const onControl = (t) => t.closest('button, select, input, a, .mr-winctl');
  head.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || onControl(e.target) || !appWindow) return;
    if (e.detail === 2) { appWindow.toggleMaximize().catch(() => {}); return; }
    appWindow.startDragging().catch(() => {});
  });
}

const opts = {
  headTools,
  device: 'pc',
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
  else { room = window.MorningRoom.mount(document.getElementById('room'), data, opts); makeHeadMove(room.head); }
  // A play command that came while this window was still loading.
  const player = w.room?.player;
  if (player && JSON.stringify(player) !== lastPlayer) {
    lastPlayer = JSON.stringify(player);
    room.command(player);
  }
}

listen('content-updated', load);
listen('room-cmd', ({ payload }) => {
  if (!room || !payload?.cmd) return;
  if (payload.cmd.action === 'play' || payload.cmd.action === 'offer') lastPlayer = JSON.stringify(payload.cmd);
  room.command(payload.cmd);
});

// The core (WebAssembly, a local file) cleans the data before the first drawing. If it
// cannot load, the room still draws (the server and the gate cleaned it already), without hand changes.
window.MorningCore.load()
  .catch((e) => toast(`Hand changes are off: ${e.message ?? e}`))
  .finally(load);
