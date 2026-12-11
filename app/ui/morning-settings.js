// The morning review's schedule in the Settings panel (orb and phone): time, days, length,
// what happens at that time, and which device. The settings live on the server; this page
// only shows the server's 'morning' frame and sends 'morning.set' changes.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const el = (id) => document.getElementById(id);
  const box = el('morning');
  if (!box) return;
  const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
  const row = el('morning-days');
  for (const [n, label] of DAYS) {
    const l = document.createElement('label');
    l.className = 'check day';
    const c = document.createElement('input');
    c.type = 'checkbox'; c.id = `morning-day-${n}`; c.value = String(n);
    c.addEventListener('change', () => {
      const days = DAYS.map(([d]) => d).filter((d) => el(`morning-day-${d}`).checked);
      change({ days }, `Days saved.`);
    });
    l.append(c, ` ${label}`);
    row.append(l);
  }
  const say = (text, error = false) => { el('morning-note').textContent = text; el('morning-note').style.color = error ? '#f87171' : ''; };
  let shown = null;
  function show(f) {
    shown = f;
    box.disabled = false;
    if (document.activeElement !== el('morning-time')) el('morning-time').value = f.time;
    for (const [n] of DAYS) el(`morning-day-${n}`).checked = (f.days ?? []).includes(n);
    el('morning-length').value = String(f.length);
    el('morning-mode').value = f.mode;
    el('morning-device').value = f.device;
    // Local LLM help: missing on an older server, so the switch hides.
    const help = el('morning-local-help');
    if (help) {
      help.closest('label').hidden = typeof f.localHelp !== 'boolean';
      help.checked = f.localHelp === true;
      el('morning-local-help-note').textContent = f.localHelpNote ?? '';
    }
    el('morning-when').textContent = f.mode === 'off' ? 'Off: Dan reads it only when you ask ("morning review").'
      : f.next ? `Next: ${f.next} (${f.zone}).` : 'No days chosen.';
    drawChannels(f.channels);
    if (el('morning-note').textContent === 'Connect to change these.') say('');
  }
  // The room's channels: yours first, each with a remove button (a built-in is hidden, not deleted).
  function drawChannels(list) {
    const ul = el('morning-channels');
    if (!ul || !Array.isArray(list)) return;
    const items = [...list].sort((a, b) => Number(b.mine) - Number(a.mine));
    ul.replaceChildren(...items.map((c) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = `${c.name}${c.mine ? '' : ' (built in)'}`;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'channel-x';
      x.textContent = '✕';
      x.title = c.mine ? `Remove ${c.name}` : `Hide ${c.name}`;
      x.setAttribute('aria-label', x.title);
      x.addEventListener('click', () => change({ removeChannel: c.key }, c.mine ? `Removed ${c.name}.` : `Hid ${c.name}.`));
      li.append(name, x);
      return li;
    }));
    if (!items.length) {
      const li = document.createElement('li');
      li.textContent = 'No channels.';
      ul.append(li);
    }
  }
  async function change(c, done) {
    say('Saving…');
    try { await invoke('morning_settings', { change: c }); say(done); }
    catch (error) { say(String(error), true); if (shown) show(shown); }
  }
  el('morning-time').addEventListener('change', () => change({ time: el('morning-time').value }, `Morning review at ${el('morning-time').value} from now on.`));
  el('morning-length').addEventListener('change', () => change({ length: Number(el('morning-length').value) }, 'Length saved.'));
  el('morning-mode').addEventListener('change', () => change({ mode: el('morning-mode').value }, el('morning-mode').value === 'off' ? 'The morning review is off.' : 'Saved.'));
  el('morning-device').addEventListener('change', () => change({ device: el('morning-device').value }, 'Saved.'));
  el('morning-local-help')?.addEventListener('change', () => {
    const on = el('morning-local-help').checked;
    change({ localHelp: on }, on ? 'Local LLM help is on.' : 'Local LLM help is off: plain headlines.');
  });
  listen('jarvis-frame', ({ payload: f }) => { if (f.type === 'morning') show(f); });
})();
