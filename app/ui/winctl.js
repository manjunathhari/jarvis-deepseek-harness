// A task window without a title bar: its header moves the window (a double click maximises),
// and DanWindow.controls() makes the minimise / maximise / close buttons for that header.
// Pages that are not in a Tauri desktop window (tests, the phone) get nothing.
window.DanWindow = (() => {
  const appWindow = window.__TAURI__?.window?.getCurrentWindow?.();
  let ctl = null;
  function controls() {
    if (!appWindow) return null;
    if (ctl) return ctl;
    ctl = document.createElement('div');
    ctl.className = 'win-ctl';
    const add = (cls, glyph, label, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `win-btn ${cls}`;
      b.textContent = glyph;
      b.title = label;
      b.setAttribute('aria-label', label);
      b.addEventListener('click', () => { fn().catch(() => {}); });
      ctl.append(b);
    };
    add('', '—', 'Minimise', () => appWindow.minimize());
    add('', '☐', 'Maximise', () => appWindow.toggleMaximize());
    add('win-close', '✕', 'Close', () => appWindow.close());
    return ctl;
  }
  /** Dragging `head` (not its buttons or fields) moves the window; a double click maximises, or calls onDouble. */
  function moveBy(head, onDouble) {
    head.classList.add('win-head');
    const skip = (e) => e.button !== 0 || !appWindow || e.target.closest('button, select, input, textarea, a, [role="tab"], .win-ctl');
    let doneAt = 0;
    const double = () => {
      if (Date.now() - doneAt < 600) return;
      doneAt = Date.now();
      if (onDouble) onDouble(); else appWindow.toggleMaximize().catch(() => {});
    };
    head.addEventListener('mousedown', (e) => {
      if (skip(e)) return;
      if (e.detail === 2) { double(); return; }
      appWindow.startDragging().catch(() => {});
    });
    // Windows can swallow the second mousedown into its own drag loop: a dblclick still comes.
    head.addEventListener('dblclick', (e) => { if (!skip(e)) double(); });
  }
  return { controls, moveBy, available: !!appWindow, label: appWindow?.label ?? '' };
})();
