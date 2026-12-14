// A task window. Content is shown as plain text only; this page has no access
// to the brain, the files on the PC, or the network. Web windows add a
// screenshot (a data: image, checked by the gate and the app) and the page's
// address as text; nothing here loads or opens the page itself.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

let copyText = '';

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
    // Copy takes the whole note; for a web window, its address and any text below it.
    copyText = isWeb ? [w.url, content.textContent].filter(Boolean).join('\n\n') : (w.content ?? '');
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

/** Copy the whole note to the clipboard; the button says how it went for a moment. */
async function copyAll(button) {
  const say = (t) => { button.title = t; button.classList.add('done'); setTimeout(() => { button.classList.remove('done'); button.title = 'Copy all'; }, 1400); };
  if (!copyText) { say('Nothing to copy'); return; }
  try {
    await navigator.clipboard.writeText(copyText);
    say('Copied');
  } catch {
    // Older WebViews: copy from a hidden text box instead.
    const box = document.createElement('textarea');
    box.value = copyText;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed'; box.style.opacity = '0';
    document.body.append(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    say(ok ? 'Copied' : 'Could not copy');
  }
}

function copyButton() {
  const NS = 'http://www.w3.org/2000/svg';
  const b = document.createElement('button');
  b.type = 'button';
  b.id = 'copy';
  b.className = 'win-btn win-copy';
  b.title = 'Copy all';
  b.setAttribute('aria-label', 'Copy all of this note');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ['M4.5 4.5h5v5.5h-5z', 'M2.5 7.5V2h5']) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  b.append(svg);
  b.addEventListener('click', () => { copyAll(b); });
  return b;
}

// No Windows title bar: the header moves the window and holds its buttons (winctl.js).
(() => {
  const head = document.getElementById('head');
  head.append(copyButton());
  window.DanWindow.moveBy(head);
  const ctl = window.DanWindow.controls();
  if (ctl) head.append(ctl);
})();
