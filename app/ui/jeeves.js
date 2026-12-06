// Jeeves's settings in the Settings panel (orb and phone): meeting time, daily time and
// money budget, topics, the scorecard day, and pause. They live on the server; this
// page only shows the server's 'jeeves' frame and sends 'jeeves.set' changes.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const el = (id) => document.getElementById(id);
  const box = el('jeeves');
  if (!box) return;
  const TOPICS = [
    ['models', 'New models and features'],
    ['harness', 'Harness, plugins and MCP'],
    ['voice', 'Speech and voice'],
    ['memory', 'Memory and planning'],
    ['safety', 'Safety and evaluation'],
  ];
  const topics = el('jeeves-topics');
  for (const [key, label] of TOPICS) {
    const l = document.createElement('label');
    l.className = 'check';
    const c = document.createElement('input');
    c.type = 'checkbox'; c.id = `jeeves-topic-${key}`;
    c.addEventListener('change', () => change({ topics: { [key]: c.checked } }, `${label}: ${c.checked ? 'on' : 'off'}.`));
    l.append(c, ` ${label}`);
    topics.append(l);
  }
  const say = (text, error = false) => { el('jeeves-note').textContent = text; el('jeeves-note').style.color = error ? '#f87171' : ''; };
  let shown = null;
  function show(f) {
    shown = f;
    box.disabled = false;
    if (document.activeElement !== el('jeeves-time')) el('jeeves-time').value = f.meetingTime;
    if (document.activeElement !== el('jeeves-minutes')) el('jeeves-minutes').value = f.budgetMinutes;
    if (document.activeElement !== el('jeeves-usd')) el('jeeves-usd').value = f.budgetUsd;
    el('jeeves-day').value = String(f.scorecardDay);
    el('jeeves-paused').checked = f.paused;
    for (const [key] of TOPICS) el(`jeeves-topic-${key}`).checked = f.topics?.[key] !== false;
    const when = f.paused ? 'Paused: no meetings until you resume.' : f.next ? `Next meeting ${f.next} (${f.zone}).` : '';
    el('jeeves-when').textContent = `${when}${f.last ? ` Last run ${f.last}.` : ''}`;
  }
  async function change(c, done) {
    say('Saving…');
    try { await invoke('jeeves_settings', { change: c }); say(done); }
    catch (error) { say(String(error), true); if (shown) show(shown); }
  }
  el('jeeves-time').addEventListener('change', () => change({ meetingTime: el('jeeves-time').value }, `Meetings at ${el('jeeves-time').value} from now on.`));
  el('jeeves-minutes').addEventListener('change', () => change({ budgetMinutes: Number(el('jeeves-minutes').value) }, 'Time budget saved.'));
  el('jeeves-usd').addEventListener('change', () => change({ budgetUsd: Number(el('jeeves-usd').value) }, 'Money budget saved.'));
  el('jeeves-day').addEventListener('change', () => change({ scorecardDay: Number(el('jeeves-day').value) }, 'Scorecard day saved.'));
  el('jeeves-paused').addEventListener('change', () => change({ paused: el('jeeves-paused').checked }, el('jeeves-paused').checked ? 'Jeeves is paused.' : 'Jeeves is back on.'));
  listen('jarvis-frame', ({ payload: f }) => { if (f.type === 'jeeves') show(f); });
})();
