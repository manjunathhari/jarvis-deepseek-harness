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
  /**
   * Dragging `head` (not its buttons or fields) moves the window; a double click maximises, or calls onDouble.
   * The native move starts only once the pointer has moved a few px with the button down: on
   * Windows the move loop takes the mouse, so starting it on mousedown ate the second click of a
   * double click (and could leave the window unresponsive).
   */
  function moveBy(head, onDouble) {
    head.classList.add('win-head');
    const skip = (e) => e.button !== 0 || !appWindow || e.target.closest('button, select, input, textarea, a, [role="tab"], .win-ctl');
    let doneAt = 0;
    let press = null;   // where the left button went down on the header, until it moves or lifts
    const double = () => {
      press = null;
      if (Date.now() - doneAt < 600) return;
      doneAt = Date.now();
      if (onDouble) onDouble(); else appWindow.toggleMaximize().catch(() => {});
    };
    head.addEventListener('mousedown', (e) => {
      if (skip(e)) return;
      if (e.detail >= 2) { double(); return; }
      press = { x: e.screenX, y: e.screenY };
    });
    head.addEventListener('mousemove', (e) => {
      if (!press) return;
      if (!(e.buttons & 1)) { press = null; return; }
      if (Math.abs(e.screenX - press.x) + Math.abs(e.screenY - press.y) < 4) return;
      press = null;
      appWindow.startDragging().catch(() => {});
    });
    const lift = () => { press = null; };
    head.addEventListener('mouseup', lift);
    head.addEventListener('mouseleave', lift);
    head.addEventListener('dblclick', (e) => { if (!skip(e)) double(); });
  }
  return { controls, moveBy, available: !!appWindow, label: appWindow?.label ?? '' };
})();
