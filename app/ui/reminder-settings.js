// Reminders in the Settings panel (orb and phone): quiet hours, which device, speak or only
// show. The settings live on the server; this page only shows the server's 'reminders' frame
// and sends 'reminders.set' changes. On the phone it also turns a 'reminder' frame (one comes
// due) into a real Android notification, when the app has that bridge (DanAndroid.notifyReminder).
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const el = (id) => document.getElementById(id);
  const box = el('reminders');
  const say = (text, error = false) => { const n = el('reminders-note'); if (n) { n.textContent = text; n.style.color = error ? '#f87171' : ''; } };
  let shown = null;
  function show(f) {
    if (!box) return;
    shown = f;
    box.disabled = false;
    if (document.activeElement !== el('reminders-quiet-start')) el('reminders-quiet-start').value = f.quietStart;
    if (document.activeElement !== el('reminders-quiet-end')) el('reminders-quiet-end').value = f.quietEnd;
    el('reminders-device').value = f.device;
    el('reminders-mode').value = f.mode;
    if (el('reminders-note').textContent === 'Connect to change these.') say(`Times are ${f.zone}.`);
  }
  async function change(c, done) {
    say('Saving…');
    try { await invoke('reminder_settings', { change: c }); say(done); }
    catch (error) { say(String(error), true); if (shown) show(shown); }
  }
  if (box) {
    el('reminders-quiet-start').addEventListener('change', () => change({ quietStart: el('reminders-quiet-start').value }, 'Quiet hours saved.'));
    el('reminders-quiet-end').addEventListener('change', () => change({ quietEnd: el('reminders-quiet-end').value }, 'Quiet hours saved.'));
    el('reminders-device').addEventListener('change', () => change({ device: el('reminders-device').value }, 'Saved.'));
    el('reminders-mode').addEventListener('change', () => change({ mode: el('reminders-mode').value }, 'Saved.'));
  }
  // Only plain short lines reach Android: the gate already checked them.
  function notify(items) {
    const bridge = window.DanAndroid;
    if (!bridge || typeof bridge.notifyReminder !== 'function' || !Array.isArray(items)) return;
    const lines = items.slice(0, 10).map((r) => `${r.time} ${r.kind === 'todo' ? `${r.id}: ` : ''}${r.text}${r.late ? ` (late, ${r.late})` : ''}`);
    try { bridge.notifyReminder(JSON.stringify({ title: items.length > 1 ? `${items.length} reminders` : items[0].kind === 'todo' ? 'To-do due' : 'Reminder', lines })); }
    catch { /* an older app: the note window still shows */ }
  }
  listen('jarvis-frame', ({ payload: f }) => {
    if (f.type === 'reminders') show(f);
    else if (f.type === 'reminder') notify(f.items);
  });
})();
