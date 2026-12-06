// A task window. Content is shown as plain text only; this page has no access
// to the brain, the files on the PC, or the network. Web windows add a
// screenshot (a data: image, checked by the gate and the app) and the page's
// address as text; nothing here loads or opens the page itself.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

async function load() {
  try {
    const w = await invoke('window_content');
    document.getElementById('title').textContent = w.title;
    const content = document.getElementById('content');
    const isWeb = w.kind === 'web';
    const url = document.getElementById('url');
    url.textContent = isWeb && w.url ? w.url : '';
    url.hidden = !(isWeb && w.url);
    const shot = document.getElementById('shot');
    const image = isWeb && typeof w.image === 'string' && /^data:image\/(jpeg|png);base64,/.test(w.image) ? w.image : '';
    if (image) shot.src = image; else shot.removeAttribute('src');
    shot.hidden = !image;
    showShotNote(isWeb && !image ? 'No screenshot came with this page.' : '');
    // The address already says it all for a web window; any other text shows below the picture.
    content.textContent = isWeb && w.content === w.url ? '' : w.content;
    const style = w.style ?? {};
    content.style.fontSize = `${style.fontSize ?? 15}px`;
    content.classList.toggle('mono', style.monospace === true);
    content.classList.toggle('nowrap', style.wrap === false);
  } catch {
    document.getElementById('content').textContent = 'This window has no content.';
  }
}
function showShotNote(text) {
  const note = document.getElementById('shot-note');
  note.textContent = text;
  note.hidden = text === '';
}

// A picture that will not decode says so instead of leaving a blank window.
document.getElementById('shot').addEventListener('error', () => {
  document.getElementById('shot').hidden = true;
  showShotNote('The screenshot could not be shown.');
});

// Clicking the address opens that page in the default browser. The app opens the
// address it stored for this window, never one this page passes in.
document.getElementById('url').addEventListener('click', () => {
  invoke('open_window_url').catch((e) => showShotNote(String(e)));
});

listen('content-updated', load);
load();

// No Windows title bar: the header moves the window and holds its buttons (winctl.js).
(() => {
  const head = document.getElementById('head');
  window.DanWindow.moveBy(head);
  const ctl = window.DanWindow.controls();
  if (ctl) head.append(ctl);
})();
