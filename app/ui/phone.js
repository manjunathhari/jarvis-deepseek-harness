// The phone page: the orb, the conversation, approval cards, notes and Settings on one
// screen. Like the PC's orb page it never sees the device token or the network: it calls
// the same Rust commands and listens for the same events. voice.js drives the orb through
// window.jarvisOrb, exactly as on the PC.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const app = $('app'), statusEl = $('status'), log = $('log');

let currentRequest = null;
let pendingApproval = null;
let linkStatus = 'connecting';
let voiceState = null;          // set by voice.js: listening / speaking / null
let textStreaming = false;
let userName = localStorage.getItem('dan.userName') || 'Manj';

const STATUS_TEXT = {
  'needs-setup': 'Not set up yet',
  connecting: 'Connecting…',
  online: 'Online',
  offline: 'Server unreachable. Is Tailscale on?',
  refused: 'Device token refused. Open Settings to fix it',
};

// ── activity: idle / listening / thinking / speaking / asking / offline ──
function refreshActivity() {
  let activity = 'idle';
  if (linkStatus !== 'online') activity = 'offline';
  else if (pendingApproval) activity = 'asking';
  else if (voiceState === 'listening') activity = 'listening';
  else if (voiceState === 'speaking') activity = 'speaking';
  else if (currentRequest) activity = textStreaming ? 'speaking' : 'thinking';
  app.classList.remove('idle', 'listening', 'thinking', 'speaking', 'offline', 'asking');
  app.classList.add(activity);
  window.jarvisVisuals?.setActivity(activity);
}

let settingsForLink = false;
function showStatus(status) {
  linkStatus = status;
  statusEl.textContent = STATUS_TEXT[status] ?? status;
  $('link-state').textContent = STATUS_TEXT[status] ?? status;
  if (status === 'needs-setup' || status === 'refused') { openSettings(); settingsForLink = true; }
  else if (status === 'online' && settingsForLink) { $('setup').hidden = true; settingsForLink = false; }
  if (status !== 'online') { $('brain').disabled = true; note('Connect to change these.'); }
  refreshActivity();
}

// ── the conversation ─────────────────────────────────────────────────────
const messages = [];
const byRequest = new Map();
const MAX_MESSAGES = 300;
const timeText = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 48;
function scrollToLatest() { log.scrollTop = log.scrollHeight; $('jump').hidden = true; }
function afterChange(wasNear) { if (wasNear) scrollToLatest(); else $('jump').hidden = false; }

function addMessage(who, text, { requestId = null, pending = false } = {}) {
  const wasNear = nearBottom();
  const m = { who, text, requestId };
  const li = document.createElement('li');
  li.className = `msg ${who}` + (pending ? ' pending' : '');
  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('b');
  name.textContent = who === 'me' ? userName : 'Dan';
  const time = document.createElement('time');
  time.textContent = timeText(Date.now());
  meta.append(name, time);
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  li.append(meta, bubble);
  log.append(li);
  m.el = li;
  messages.push(m);
  if (requestId) byRequest.set(requestId, m);
  while (messages.length > MAX_MESSAGES) {
    const old = messages.shift();
    old.el.remove();
    if (old.requestId) byRequest.delete(old.requestId);
  }
  app.classList.add('talked');
  afterChange(wasNear);
  return m;
}
function appendToMessage(m, delta) {
  const wasNear = nearBottom();
  m.text += delta;
  m.el.querySelector('.bubble').textContent = m.text;
  m.el.classList.remove('pending');
  afterChange(wasNear);
}
function finishMessage(m, noteText, isError = false) {
  m.el.classList.remove('pending');
  if (isError) m.el.classList.add('error');
  if (noteText) {
    const n = document.createElement('div');
    n.className = 'note';
    n.textContent = noteText;
    m.el.append(n);
  }
}
log.addEventListener('scroll', () => { if (nearBottom()) $('jump').hidden = true; });
$('jump').addEventListener('click', scrollToLatest);

// ── talking to the brain ─────────────────────────────────────────────────
async function send(text, { via = 'text' } = {}) {
  if (!text.trim()) return null;
  if (currentRequest) await invoke('cancel', { requestId: currentRequest });
  addMessage('me', text.trim());
  try {
    currentRequest = await invoke('say', { text, via });
    textStreaming = false;
    addMessage('jarvis', '', { requestId: currentRequest, pending: true });
    refreshActivity();
    return currentRequest;
  } catch (error) {
    finishMessage(addMessage('jarvis', String(error)), null, true);
    return null;
  }
}

const chatInput = $('chat-input');
function growInput() {
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight + 2, 120) + 'px';
}
chatInput.addEventListener('input', growInput);
chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('chat-box').requestSubmit();
  }
});
$('chat-box').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = chatInput.value;
  chatInput.value = '';
  growInput();
  send(text);
});

function stop() { if (currentRequest) invoke('cancel', { requestId: currentRequest }); }

function answer(approve) {
  if (!pendingApproval) return;
  invoke('answer_approval', { approvalId: pendingApproval, approve });
  pendingApproval = null;
  $('approval').hidden = true;
  refreshActivity();
}
$('approve').addEventListener('click', () => answer(true));
$('reject').addEventListener('click', () => answer(false));

listen('jarvis-status', (event) => showStatus(event.payload));

listen('jarvis-frame', ({ payload: f }) => {
  const m = f.requestId ? byRequest.get(f.requestId) : null;
  switch (f.type) {
    case 'settings':
      showBrain(f);
      break;
    case 'turn.start':
      if (f.requestId === currentRequest) refreshActivity();
      break;
    case 'text':
      if (m) appendToMessage(m, f.delta);
      if (f.requestId !== currentRequest) break;
      textStreaming = true;
      refreshActivity();
      break;
    case 'turn.end':
      if (m) {
        if (f.status === 'failed') finishMessage(m, `Something went wrong: ${f.error?.message ?? 'unknown error'}`, true);
        else if (f.status === 'cancelled') finishMessage(m, 'Stopped');
        else finishMessage(m);
        byRequest.delete(f.requestId);
      }
      if (f.requestId !== currentRequest) break;
      currentRequest = null;
      textStreaming = false;
      refreshActivity();
      break;
    case 'approval.request':
      pendingApproval = f.approvalId;
      $('approval-reason').textContent = f.reason;
      $('approval').hidden = false;
      navigator.vibrate?.(60);
      refreshActivity();
      break;
    case 'approval.closed':
      if (pendingApproval === f.approvalId) {
        pendingApproval = null;
        $('approval').hidden = true;
        refreshActivity();
      }
      break;
    case 'busy':
      addMessage('jarvis', 'Still working on the last request. Tap the orb or say "stop" to stop it.').el.classList.add('error');
      break;
    case 'error':
      if (f.code === 'BAD_SETTINGS') { note(`Not saved: ${f.message}`, true); break; }
      if (m) { finishMessage(m, f.message, true); byRequest.delete(f.requestId); }
      else addMessage('jarvis', f.message).el.classList.add('error');
      if (f.requestId && f.requestId === currentRequest) { currentRequest = null; textStreaming = false; refreshActivity(); }
      break;
  }
});

// ── notes Dan opens: full-screen sheets ──────────────────────────────────
const notes = new Map();        // windowId -> { title, content, style }
let shownNote = null;
function renderNotes() {
  $('notes-btn').hidden = notes.size === 0;
  $('notes-count').textContent = String(notes.size);
  if (shownNote && !notes.has(shownNote)) shownNote = null;
  if (!shownNote) { $('note-sheet').hidden = true; return; }
  const n = notes.get(shownNote);
  $('note-title').textContent = n.title;
  const body = $('note-body');
  // Web windows (Dan's browser): the address as text and a screenshot (a data: image the
  // app has checked). Nothing here loads or opens the page itself.
  const isWeb = n.kind === 'web';
  $('note-url').textContent = isWeb && n.url ? n.url : '';
  $('note-url').hidden = !(isWeb && n.url);
  const image = isWeb && typeof n.image === 'string' && /^data:image\/(jpeg|png);base64,/.test(n.image) ? n.image : '';
  if (image) $('note-shot').src = image; else $('note-shot').removeAttribute('src');
  $('note-shot').hidden = !image;
  body.textContent = isWeb && n.content === n.url ? '' : n.content;
  body.style.fontSize = `${n.style?.fontSize ?? 15}px`;
  body.classList.toggle('mono', !!n.style?.monospace);
  body.classList.toggle('nowrap', n.style?.wrap === false);
  $('note-tabs').replaceChildren(...[...notes].map(([id, x]) => {
    const b = document.createElement('button');
    b.textContent = x.title;
    b.className = id === shownNote ? 'on' : '';
    b.addEventListener('click', () => { shownNote = id; renderNotes(); });
    return b;
  }));
  $('note-tabs').hidden = notes.size < 2;
  $('note-sheet').hidden = false;
}
function onNote(e) {
  if (e.op === 'close') { notes.delete(e.windowId); renderNotes(); return; }
  notes.set(e.windowId, { title: e.title, content: e.content, style: e.style, kind: e.kind, url: e.url, image: e.image });
  if (e.op === 'open') shownNote = e.windowId;
  renderNotes();
}
listen('phone-note', ({ payload }) => onNote(payload));
$('note-hide').addEventListener('click', () => { shownNote = null; renderNotes(); });
$('note-close').addEventListener('click', () => {
  const id = shownNote;
  if (!id) return;
  notes.delete(id);
  shownNote = notes.keys().next().value ?? null;
  invoke('note_closed', { windowId: id });
  renderNotes();
});
$('notes-btn').addEventListener('click', () => { shownNote = shownNote ?? [...notes.keys()].at(-1) ?? null; renderNotes(); });

// ── Settings ─────────────────────────────────────────────────────────────
function openSettings() {
  $('user-name').value = userName;
  $('setup').hidden = false;
}
$('gear').addEventListener('click', openSettings);
$('setup-x').addEventListener('click', () => { $('setup').hidden = true; });
$('setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('setup-error').textContent = '';
  try {
    await invoke('save_settings', { serverUrl: $('server-url').value, deviceToken: $('device-token').value });
    $('device-token').value = '';
    localStorage.setItem('dan.serverUrl', $('server-url').value.trim());
    $('setup-error').textContent = 'Saved. Connecting…';
  } catch (error) {
    $('setup-error').textContent = String(error);
  }
});
$('server-url').value = localStorage.getItem('dan.serverUrl') || '';
$('user-name').addEventListener('change', () => {
  userName = $('user-name').value.trim().slice(0, 32) || 'You';
  localStorage.setItem('dan.userName', userName);
  for (const m of messages) if (m.who === 'me') m.el.querySelector('.meta b').textContent = userName;
});

let personaDirty = false;
function note(text, error = false) {
  $('brain-note').textContent = text;
  $('brain-note').style.color = error ? '#f87171' : '';
}
function fillModels(select, models, value) {
  select.replaceChildren(...models.map((m) => {
    const o = document.createElement('option');
    o.value = m.id; o.textContent = m.label; o.selected = m.id === value;
    return o;
  }));
}
function showBrain(f) {
  $('brain').disabled = false;
  fillModels($('model-voice'), f.models, f.voiceModel);
  fillModels($('model-text'), f.models, f.textModel);
  if (!personaDirty) $('persona').value = f.persona;
  $('persona-reset').disabled = f.personaIsDefault;
  if ($('brain-note').textContent === 'Connect to change these.') note('');
}
async function changeBrain(change, done) {
  note('Saving…');
  try { await invoke('brain_settings', change); note(done); }
  catch (error) { note(String(error), true); }
}
for (const [id, key, who] of [['model-voice', 'voiceModel', 'spoken'], ['model-text', 'textModel', 'typed']]) {
  $(id).addEventListener('change', () => {
    const label = $(id).selectedOptions[0]?.textContent ?? $(id).value;
    changeBrain({ [key]: $(id).value }, `${label.replace(/ \(.*\)$/, '')} answers ${who} requests from now on.`);
  });
}
$('persona').addEventListener('input', () => { personaDirty = true; });
$('persona-save').addEventListener('click', () => { personaDirty = false; changeBrain({ persona: $('persona').value }, 'Saved. Dan uses it from the next request.'); });
$('persona-reset').addEventListener('click', () => { personaDirty = false; changeBrain({ persona: '' }, 'Back to the default prompt.'); });

// Android's back button: close a sheet before leaving the app.
history.pushState({ dan: true }, '');
window.addEventListener('popstate', () => {
  const open = !$('setup').hidden || !$('note-sheet').hidden;
  if (!$('setup').hidden) $('setup').hidden = true;
  else if (!$('note-sheet').hidden) { shownNote = null; renderNotes(); }
  if (open) history.pushState({ dan: true }, '');
});

// ── hook for the voice layer (same contract as the PC's orb.js) ──────────
const frameListeners = new Set();
listen('jarvis-frame', ({ payload }) => { for (const fn of frameListeners) { try { fn(payload); } catch (e) { console.error(e); } } });
window.jarvisOrb = Object.freeze({
  setVoiceState(state) { voiceState = state === 'listening' || state === 'speaking' ? state : null; refreshActivity(); },
  say: (text, opts) => send(text, opts),
  onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn); },
  stop,
  mode: () => 'max',
});

// ── start ────────────────────────────────────────────────────────────────
invoke('link_status').then(showStatus);
invoke('phone_notes').then((list) => { for (const n of list) notes.set(n.windowId, { title: n.title, content: n.content, style: n.style, kind: n.kind, url: n.url, image: n.image }); renderNotes(); }).catch(() => {});
// Tapping the orb stops Dan: voice.js silences his voice, this cancels the reply in flight.
$('orb').addEventListener('click', stop);
// Read by the emulator smoke test in CI (app/android/emulator-check.sh).
console.info('dan: phone page ready');
