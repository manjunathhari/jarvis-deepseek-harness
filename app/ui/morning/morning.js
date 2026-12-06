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

// The window has no Windows title bar: the room's header moves it (../winctl.js), and
// minimise / maximise / close show at its right end on hover.
const opts = {
  headTools: () => window.DanWindow.controls(),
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
  else { room = window.MorningRoom.mount(document.getElementById('room'), data, opts); window.DanWindow.moveBy(room.head); }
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
