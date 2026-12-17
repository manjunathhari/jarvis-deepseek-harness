// The orb page. It never sees the device token or the network: it calls a few
// Rust commands and listens for events. Rust owns the window (size, place,
// always on top, tray, Win+Shift+J); this page owns the look of each state,
// the chat panel and the conversation.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// Errors on this page go to the error book (errlog.rs keeps them until the brain has them).
function reportPageError(kind, message, detail) {
  invoke('report_error', { kind, message: String(message || 'unknown error').slice(0, 400), detail: detail ? String(detail).slice(0, 1000) : null }).catch(() => {});
}
window.addEventListener('error', (e) => reportPageError('page.error', e.message, `${e.filename || ''}:${e.lineno || 0}:${e.colno || 0}`));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  reportPageError('page.rejection', r && r.message ? r.message : r, r && r.stack ? r.stack : null);
});
const appWindow = window.__TAURI__.window.getCurrentWindow();

const $ = (id) => document.getElementById(id);
const app = $('app'), reply = $('reply'), statusEl = $('status'), orbEl = $('orb');
const chat = $('chat'), body = $('body'), log = $('log');

let currentRequest = null;
// The reply Dan is busy with when it is not this page's own (another device, a helper, a reload).
let blockedBy = null;
let pendingApproval = null;
/** A card came up during the running reply: a new message never stops that reply (docs/approval-cards.md). */
let turnHasCard = false;
let linkStatus = 'connecting';
let voiceState = null;         // set by the voice layer: listening / speaking / null
let mode = 'normal';
// How much taller the conversation is than the shipped normal view, logical px (the grip).
let replyExtra = 0;
let replyDragging = false;
let prefs = { chat: { dock: 'right', sideSize: 380, bottomSize: 300, state: 'open' }, userName: 'Manj', closeAction: null, alwaysOnTop: true };

const STATUS_TEXT = {
  'needs-setup': 'Not set up yet',
  connecting: 'Connecting…',
  online: 'Online',
  offline: 'Server unreachable, retrying…',
  refused: 'Device token refused. Open Settings to fix it',
};

// ── activity: idle / listening / thinking / speaking / asking / offline ──
// One place decides how the orb looks, so the voice layer and the text chat
// can both drive it without stepping on each other.
function refreshActivity() {
  let activity = 'idle';
  if (linkStatus === 'offline' || linkStatus === 'connecting' || linkStatus === 'refused') activity = 'offline';
  else if (pendingApproval) activity = 'asking';
  else if (voiceState === 'listening') activity = 'listening';
  else if (voiceState === 'speaking') activity = 'speaking';
  else if (currentRequest) activity = textStreaming ? 'speaking' : 'thinking';
  app.classList.remove('idle', 'listening', 'thinking', 'speaking', 'offline', 'asking');
  app.classList.add(activity);
  window.jarvisVisuals.setActivity(activity);
}
let textStreaming = false;
let settingsForLink = false;   // settings were opened because the link needs them

function showStatus(status) {
  linkStatus = status;
  statusEl.textContent = STATUS_TEXT[status] ?? status;
  $('link-state').textContent = STATUS_TEXT[status] ?? status;
  if (status === 'needs-setup' || status === 'refused') { openSettings(); settingsForLink = true; }
  else if (status === 'online' && settingsForLink) { $('setup').hidden = true; settingsForLink = false; }
  $('box').hidden = status === 'needs-setup';
  // Brain settings live on the server, so they can only change while connected.
  if (status !== 'online' && typeof note === 'function') { $('brain').disabled = true; note('Connect to change these.'); }
  if (typeof showOffline === 'function') showOffline();
  refreshActivity();
}

// ── the conversation ─────────────────────────────────────────────────────
// Kept on the PC between runs (chat-store.js) and synced from the server on every connect,
// so closing or restarting the app never empties the chat.
const saved = DanChat.load();
const messages = [];            // on screen: { id, who: 'me'|'jarvis', text, at, status, origin, requestId, keep, el }
const byRequest = new Map();    // requestId -> Jarvis message
const MAX_MESSAGES = DanChat.MAX;

const timeText = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function nearBottom() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 48;
}
function scrollToLatest() {
  log.scrollTop = log.scrollHeight;
  $('jump').hidden = true;
}
/** Keep the newest message in view unless the user has scrolled up. */
function afterChange(wasNearBottom) {
  if (wasNearBottom) scrollToLatest();
  else $('jump').hidden = false;
}

let chatSaveTimer = null;
function saveSoon() { clearTimeout(chatSaveTimer); chatSaveTimer = setTimeout(() => DanChat.save(saved), 400); }
window.addEventListener('beforeunload', () => { clearTimeout(chatSaveTimer); DanChat.save(saved); });
/** Keep a message in this PC's copy of the chat (only messages with an id; never notices). */
function remember(m) {
  if (!m.keep || !m.id || (m.who === 'jarvis' && !m.text && !m.status)) return;
  const kept = { id: m.id, who: m.who === 'me' ? 'me' : 'dan', text: m.text, at: m.at, ...(m.status ? { status: m.status } : {}), ...(m.origin ? { origin: m.origin } : {}), ...(m.actions ? { actions: m.actions } : {}), ...(m.files ? { files: m.files } : {}) };
  const had = saved.messages.find((x) => x.id === m.id);
  if (had) Object.assign(had, kept);
  else saved.messages = DanChat.merge(saved.messages, [kept]);
  saveSoon();
}

function addMessage(who, text, { requestId = null, pending = false, id = null, at = Date.now(), keep = true, status, origin, files } = {}) {
  const wasNear = nearBottom();
  const m = { id, who, text, at, requestId, keep: keep && !!id, ...(status ? { status } : {}), ...(origin ? { origin } : {}), ...(files?.length ? { files } : {}) };
  const li = document.createElement('li');
  li.className = `msg ${who}` + (pending ? ' pending' : '');
  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('b');
  name.textContent = who === 'me' ? prefs.userName : 'Dan';
  const time = document.createElement('time');
  time.textContent = timeText(m.at);
  meta.append(name, time);
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  li.append(meta, bubble);
  // The files the user attached (attach.js): chips under the words.
  if (m.files && window.DanAttach) li.append(window.DanAttach.chips(m.files));
  log.append(li);
  m.el = li;
  messages.push(m);
  if (requestId) byRequest.set(requestId, m);
  while (messages.length > MAX_MESSAGES) {
    const old = messages.shift();
    old.el.remove();
    if (old.requestId) byRequest.delete(old.requestId);
  }
  afterChange(wasNear);
  remember(m);
  return m;
}

function appendToMessage(m, delta) {
  const wasNear = nearBottom();
  m.text += delta;
  m.el.querySelector('.bubble').textContent = m.text;
  m.el.classList.remove('pending');
  afterChange(wasNear);
  remember(m);
}

function finishMessage(m, note, isError = false, status) {
  m.el.classList.remove('pending');
  if (isError) m.el.classList.add('error');
  if (note) {
    const n = document.createElement('div');
    n.className = 'note';
    n.textContent = note;
    m.el.append(n);
  }
  if (status) { m.status = status; remember(m); }
}
const STATUS_NOTE = { failed: 'Something went wrong', cancelled: 'Stopped' };

/** Draw the whole chat again from this PC's copy (on open, and after a sync brought news). */
function renderChat() {
  const live = currentRequest;
  log.replaceChildren();
  messages.length = 0;
  byRequest.clear();
  for (const s of saved.messages) {
    const requestId = s.who === 'dan' && s.id.endsWith(':dan') ? s.id.slice(0, -4) : null;
    const streaming = requestId !== null && requestId === live;
    const m = addMessage(s.who === 'me' ? 'me' : 'jarvis', s.text, {
      id: s.id, at: s.at, status: s.status, origin: s.origin, files: s.files, pending: streaming && !s.text,
      requestId: streaming ? requestId : null,
    });
    if (s.status) finishMessage(m, STATUS_NOTE[s.status], s.status === 'failed');
    if (s.actions && requestId) { m.actions = s.actions; window.danTray?.setActions(requestId, s.actions); }
  }
  window.danTray?.decorate();
  requestAnimationFrame(scrollToLatest);
  showOffline();
}

// Things still waiting for the user when the app (re)connects: an Alfred question, a plan to OK.
// The X hides a card on this device only: the question stays open for Alfred, and Dan and the
// jobs panel still have it. A new or changed question shows again.
const WAIT_HIDDEN_KEY = 'dan.waitingHidden';
const waitKey = (p) => `${p.id}\u0000${p.text}`;
function hiddenWaits() {
  try { return new Set(JSON.parse(localStorage.getItem(WAIT_HIDDEN_KEY) || '[]')); } catch { return new Set(); }
}
let lastWaiting = [];
function showWaiting(items) {
  lastWaiting = items;
  const hidden = hiddenWaits();
  // Forget hidden cards whose question is gone, so the list stays small.
  const live = new Set(items.map(waitKey));
  const kept = [...hidden].filter((k) => live.has(k));
  if (kept.length !== hidden.size) localStorage.setItem(WAIT_HIDDEN_KEY, JSON.stringify(kept));
  const shown = items.filter((p) => !hidden.has(waitKey(p)));
  const box = $('waiting');
  box.replaceChildren(...shown.map((p) => {
    const row = document.createElement('div');
    row.className = 'wait';
    const t = document.createElement('span');
    t.className = 'wait-text';
    t.tabIndex = 0;
    t.textContent = p.text;
    const actions = document.createElement('div');
    actions.className = 'wait-actions';
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'wait-close';
    x.title = 'Close for now (Alfred still waits; the Waiting tab brings it back)';
    x.setAttribute('aria-label', 'Hide this card');
    x.textContent = '\u00d7';
    x.addEventListener('click', () => {
      localStorage.setItem(WAIT_HIDDEN_KEY, JSON.stringify([...hiddenWaits(), waitKey(p)]));
      showWaiting(lastWaiting);
    });
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'wait-reply';
    b.textContent = 'Reply';
    b.addEventListener('click', () => {
      const input = $('chat-input');
      input.value = `About Alfred's ${p.id}: `;
      input.dispatchEvent(new Event('input'));
      input.focus();
    });
    actions.append(x, b);
    row.append(t, actions);
    return row;
  }));
  box.hidden = shown.length === 0;
  // The Waiting tab: questions closed with the X, still unanswered. Tapping it shows them again.
  const closed = items.length - shown.length;
  $('waiting-count').textContent = String(closed);
  $('waiting-btn').hidden = closed === 0;
}
$('waiting-btn').addEventListener('click', () => {
  localStorage.removeItem(WAIT_HIDDEN_KEY);
  showWaiting(lastWaiting);
  $('waiting').scrollIntoView({ block: 'nearest' });
});

function showOffline() {
  $('chat-offline').hidden = !(linkStatus === 'offline' || linkStatus === 'refused') || saved.messages.length === 0;
}

// Ask the server for this PC's chat after the last line we have (cheap on every reconnect).
let syncingWith = undefined;
function syncChat() {
  syncingWith = currentRequest;
  invoke('chat_history', { ...(saved.lastSeq > 0 ? { afterSeq: saved.lastSeq } : {}), ...(saved.conversationId ? { conversationId: saved.conversationId } : {}) }).catch(() => {});
}
/** The conversation changed (here or on the phone): this PC's chat starts over and fetches it whole. */
function switchConversation(id) {
  if (!DanChat.switchTo(saved, id)) return false;
  renderChat();
  DanChat.save(saved);
  return true;
}
function onHistory(f) {
  if (f.conversationId && f.conversationId !== saved.conversationId) {
    const fresh = saved.conversationId === null && saved.messages.length === 0;
    switchConversation(f.conversationId);
    // An answer about the conversation this PC had: ask again for the current one, whole.
    if (!f.reset && !fresh) { syncChat(); return; }
  }
  const changed = DanChat.applyHistory(saved, f);
  const pendingReply = (f.pending ?? []).find((p) => p.kind === 'reply');
  let redraw = changed.length > 0;
  if (pendingReply) {
    // Dan is still writing a reply for this PC: show what he has so far; the rest streams in.
    const id = `${pendingReply.requestId}:dan`;
    const had = saved.messages.find((x) => x.id === id);
    if (!had || had.text !== pendingReply.text) {
      saved.messages = DanChat.merge(saved.messages, [{ id, who: 'dan', text: pendingReply.text, at: had?.at ?? Date.now() }]);
      redraw = true;
    }
    if (currentRequest !== pendingReply.requestId) { currentRequest = pendingReply.requestId; redraw = true; }
    textStreaming = pendingReply.text !== '';
  } else if (currentRequest && currentRequest === syncingWith) {
    // The reply this page was waiting for finished while the link was down.
    currentRequest = null; turnHasCard = false;
    textStreaming = false;
    redraw = true;
  }
  syncingWith = undefined;
  if (redraw) renderChat();
  showWaiting((f.pending ?? []).filter((p) => p.kind === 'alfred'));
  DanChat.save(saved);
  refreshActivity();
}

// ── the tray (tray.js, docs/conversations.md) ────────────────────────────
// Full view: docked at the right edge, open unless the user folded it (remembered on this PC).
// Normal view: the button under ⚙ pulls it out beside the orb; Rust widens the window first
// (orb_side_tray), so the orb stays put, and narrows it again once the tray is back in.
let taskWindows = [];
const TRAY_DOCK_KEY = 'dan.trayDock';
const dockFolded = () => localStorage.getItem(TRAY_DOCK_KEY) === 'folded';
const tray = window.DanTray.create({
  findLine: (id) => messages.find((m) => m.id === id)?.el,
  // The chat shows only in the full view: go there first.
  beforeJump: async () => { if (mode !== 'max') { goMode('max'); await switching; await wait(150); } return true; },
  host: app, button: [$('tray-btn'), $('orb-tray-btn')], titleEl: $('conv-title'), invoke, shortcut: true,
  toast: (t) => note(t, true),
  onConversation: (id) => { if (switchConversation(id)) syncChat(); },
  // An artifact window already open comes to the front; the server brings it (or a new one) to the latest version.
  openArtifact: (item) => {
    const w = taskWindows.find((x) => x.artifactId === item.artifactId);
    if (w) invoke('orb_focus_window', { windowId: w.windowId }).catch(() => {});
    invoke('tray_action', { action: 'show', artifactId: item.artifactId }).catch((e) => note(String(e), true));
  },
  beforeOpen: async () => {
    if (mode === 'mini') return false;
    if (mode !== 'normal') return true;
    const side = await invoke('orb_side_tray', { open: true });
    if (!side) return false;
    tray.setLayout('side', side);
    return true;
  },
  afterClose: () => { if (tray.layout === 'side' && mode === 'normal') invoke('orb_side_tray', { open: false }).catch(() => {}); },
  onState: ({ layout, side, open }) => {
    app.classList.toggle('tray-docked', layout === 'dock' && open);
    app.classList.toggle('tray-folded', layout === 'dock' && !open);
    app.classList.toggle('tray-side-left', layout === 'side' && open && side === 'left');
    app.classList.toggle('tray-side-right', layout === 'side' && open && side === 'right');
    $('orb-tray-btn').classList.toggle('on', layout === 'side' && open);
    if (layout === 'dock') localStorage.setItem(TRAY_DOCK_KEY, open ? 'open' : 'folded');
    if (mode === 'max') requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  },
});
window.danTray = tray;

// ── the quick-access rail (rail.js, docs/quick-rail.md): a strip inside the chat column's right
// edge in the full view, the same buttons, badges and selected state as the phone. ──
const rail = window.DanRail.create({
  host: app, invoke, gutter: $('chat'), edge: $('chat'), top: $('chat-head'), bottom: $('chat-box'),
  settingsBox: $('rail-shown'), focusAgain: true,
  // The admin monitor's chip goes under the orb's status line.
  chipAfter: () => $('status')?.parentElement,
  toast: (t) => note(t, true),
  copy: (t) => navigator.clipboard.writeText(t).then(() => note('Address copied'), () => note('Copy did not work: select the address instead', true)),
  // Morning Room and Jeeves open in their own windows: selected while the window is open.
  showWindow: (id) => invoke('orb_focus_window', { windowId: id }).catch(() => {}),
  isShowing: (id) => taskWindows.some((w) => w.windowId === id),
});
window.danRail = rail;
/** The strip is there only while the chat column is (the full view, chat open). */
function railCover() {
  const open = mode === 'max' && (prefs.chat?.state === 'open' || prefs.chat?.state === 'expanded');
  rail.setCovered(open ? 'none' : 'all');
  requestAnimationFrame(() => rail.place());
}
/** Put the tray in the layout for this view. */
function trayForMode(next) {
  app.style.setProperty('--tray-top', `${document.querySelector('.topbar')?.getBoundingClientRect().height || 0}px`);
  if (next === 'max') {
    const folded = dockFolded();
    tray.setLayout('dock');
    if (!folded) tray.open();
  } else {
    // Rust pushes a pulled-out tray back in on any change of view; follow it quietly.
    if (tray.isOpen) tray.close(true);
    tray.setLayout('side', tray.side);
  }
}
trayForMode(mode);

$('chat-clear').addEventListener('click', () => {
  DanChat.clear(saved);
  DanChat.save(saved);
  renderChat();
  $('chat-clear-note').textContent = 'Cleared on this PC. Dan still remembers the conversation.';
});

function refreshNames() {
  for (const m of messages) if (m.who === 'me') m.el.querySelector('.meta b').textContent = prefs.userName;
}

log.addEventListener('scroll', () => { if (nearBottom()) $('jump').hidden = true; });
$('jump').addEventListener('click', scrollToLatest);

// ── talking to the brain ─────────────────────────────────────────────────
async function send(text, { via = 'text' } = {}) {
  // Files in the box go with whatever is sent next, typed or spoken (attach.js, docs/uploads.md).
  const box = activeAttach();
  if (!text.trim() && !(box && box.count() > 0)) return null;
  const att = box && box.count() > 0 ? await box.take() : { ids: [], files: [], failed: [] };
  if (att.failed.length > 0) reply.textContent = `Not sent: ${att.failed.join('; ')}`;
  if (!text.trim() && att.ids.length === 0) return null;
  if (att.ids.length > 0) return sendWithFiles(text, via, att);
  // Cards waiting: a yes or a no answers them here ("the second one, no", "yes to both"; a file
  // change needs this device's own yes), and nothing said stops the reply a card came up in
  // (docs/approval-cards.md). A yes that does not say which of several cards goes to the
  // server, which asks.
  const keepTurn = turnHasCard;
  if (cardList.count() > 0) {
    const said = window.DanCardVoice.readNamedReply(text, cardList.count());
    const which = said.answer ? window.DanCardVoice.cardsFor(said, cardList.count()) : undefined;
    if (which) {
      const ids = cardList.ids();
      for (const i of which) cardList.answer(ids[i], said.answer === 'yes');
      refreshActivity();
      if (!said.rest) {
        finishMessage(addMessage('me', text.trim()), null);
        finishMessage(addMessage('jarvis', said.answer === 'yes' ? 'Approved.' : 'Declined: it will not be done.'), null);
        return currentRequest;
      }
      text = said.rest;
    }
  }
  if (currentRequest && !keepTurn) await invoke('cancel', { requestId: currentRequest });
  reply.textContent = ''; reply.dataset.kind = 'reply';
  const mine = addMessage('me', text.trim());
  try {
    turnHasCard = false;
    currentRequest = await invoke('say', { text, via, ...(await contextNow()) });
    mine.id = `${currentRequest}:me`; mine.keep = true; remember(mine);
    textStreaming = false;
    addMessage('jarvis', '', { requestId: currentRequest, id: `${currentRequest}:dan`, pending: true });
    refreshActivity();
    return currentRequest;
  } catch (error) {
    const m = addMessage('jarvis', String(error));
    finishMessage(m, null, true);
    reply.textContent = String(error); reply.dataset.kind = 'notice';
    return null;
  }
}

/** A message with files: no card answers or quick replies, just the request and its files. */
async function sendWithFiles(text, via, att) {
  if (currentRequest && !turnHasCard) await invoke('cancel', { requestId: currentRequest });
  reply.textContent = ''; reply.dataset.kind = 'reply';
  const mine = addMessage('me', text.trim(), { files: att.files });
  try {
    turnHasCard = false;
    currentRequest = await invoke('say', { text: text.trim(), via, files: att.ids, ...(await contextNow()) });
    mine.id = `${currentRequest}:me`; mine.keep = true; remember(mine);
    textStreaming = false;
    addMessage('jarvis', '', { requestId: currentRequest, id: `${currentRequest}:dan`, pending: true });
    refreshActivity();
    return currentRequest;
  } catch (error) {
    finishMessage(addMessage('jarvis', String(error)), null, true);
    reply.textContent = String(error); reply.dataset.kind = 'notice';
    return null;
  }
}

// Files in the message box: one set of chips for the orb's box, one for the full view's chat.
const attachBox = window.DanAttach?.create({ form: $('box'), input: $('input'), invoke });
const attachChat = window.DanAttach?.create({ form: $('chat-box'), input: $('chat-input'), invoke });
/** The box the user is looking at: the chat's in the full view with the chat open, else the orb's. */
function activeAttach() {
  if (!attachBox) return null;
  const chatShown = app.classList.contains('mode-max') && app.classList.contains('chat-open');
  // A file waiting in the other box still goes (the view changed after it was added).
  const first = chatShown ? attachChat : attachBox;
  const other = chatShown ? attachBox : attachChat;
  return first.count() > 0 || other.count() === 0 ? first : other;
}
// Drop a file anywhere on the orb's window.
document.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); app.classList.add('att-drop'); } });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) app.classList.remove('att-drop'); });
document.addEventListener('drop', (e) => {
  app.classList.remove('att-drop');
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length === 0 || !attachBox) return;
  e.preventDefault();
  const chatShown = app.classList.contains('mode-max') && app.classList.contains('chat-open');
  (chatShown ? attachChat : attachBox).add(files);
});

$('box').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('input').value;
  $('input').value = '';
  send(text);
});

const chatInput = $('chat-input');
function growInput() {
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight + 2, 140) + 'px';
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

function stop() {
  const target = currentRequest ?? blockedBy;
  if (target) invoke('cancel', { requestId: target });
  blockedBy = null;
}

// Force stop: ends whatever reply Dan is stuck on, whichever device asked for it.
function forceStopButton() {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'force-stop';
  b.textContent = 'Force stop';
  b.addEventListener('click', () => { stop(); reply.textContent = 'Stopping Dan’s last reply…'; reply.dataset.kind = 'notice'; });
  return b;
}

function answer(approve) {
  if (!pendingApproval) return;
  cardList.answer(pendingApproval, approve);
  refreshActivity();
}
const cardList = window.DanCardVoice.makeCardList({ $, invoke, onChange: (top) => { pendingApproval = top; } });
$('approve').addEventListener('click', () => answer(true));
$('reject').addEventListener('click', () => answer(false));

listen('jarvis-status', (event) => showStatus(event.payload));

listen('jarvis-frame', ({ payload: f }) => {
  const m = f.requestId ? byRequest.get(f.requestId) : null;
  switch (f.type) {
    case 'ready':
      syncChat();
      break;
    case 'history':
      onHistory(f);
      break;
    case 'upload.done':
      attachBox?.onFrame(f); attachChat?.onFrame(f);
      break;
    case 'tray':
      tray.onFrame(f);
      break;
    case 'tray.found':
      tray.onFound(f);
      break;
    case 'tray.month':
      tray.onMonth(f);
      break;
    case 'tray.archived':
      tray.onArchived(f);
      break;
    case 'actions': {
      // What Dan did in this reply besides artefacts: chips under it, kept with the message.
      const acts = DanChat.cleanActions(f.actions);
      tray.setActions(f.requestId, acts);
      if (m && acts) { m.actions = acts; remember(m); }
      tray.decorate();
      break;
    }
    case 'rail':
    case 'rail.opened':
    case 'admin.jobs':
      rail.onFrame(f);
      break;
    case 'settings':
      showBrain(f);
      break;
    case 'turn.start':
      // Dan speaking up on his own (a helper finished): show it like a reply, unless the
      // user is already waiting on one of their own.
      if (f.origin === 'helper' && !currentRequest) {
        currentRequest = f.requestId;
        textStreaming = false;
        reply.textContent = '';
        addMessage('jarvis', '', { requestId: f.requestId, id: `${f.requestId}:dan`, origin: 'helper', pending: true });
      }
      if (f.requestId === currentRequest) refreshActivity();
      break;
    case 'helpers':
      showHelpers(f.helpers ?? []);
      break;
    case 'text':
      if (m) appendToMessage(m, f.delta);
      if (f.requestId !== currentRequest) break;
      textStreaming = true;
      if (reply.dataset.kind === 'notice') { reply.textContent = ''; reply.dataset.kind = 'reply'; }
      reply.textContent += f.delta;
      reply.scrollTop = reply.scrollHeight;
      refreshActivity();
      break;
    case 'turn.end':
      if (f.requestId === blockedBy) { blockedBy = null; if (!currentRequest) { reply.textContent = 'Stopped. You can talk to Dan again.'; reply.dataset.kind = 'notice'; } }
      if (m) {
        if (f.status === 'failed') finishMessage(m, `Something went wrong: ${f.error?.message ?? 'unknown error'}`, true, 'failed');
        else if (f.status === 'cancelled') finishMessage(m, 'Stopped', false, 'cancelled');
        else { finishMessage(m); remember(m); }
        byRequest.delete(f.requestId);
      }
      if (f.requestId !== currentRequest) break;
      currentRequest = null; turnHasCard = false;
      textStreaming = false;
      if (f.status === 'failed') reply.textContent += (reply.textContent ? '\n' : '') + `(Something went wrong: ${f.error?.message ?? 'unknown error'})`;
      if (f.status === 'cancelled') reply.textContent += ' …';
      refreshActivity();
      break;
    case 'approval.request':
      if (currentRequest) turnHasCard = true;
      cardList.add(f);
      // The card needs room: grow from the orb-only view.
      if (mode === 'mini') goMode('normal');
      refreshActivity();
      break;
    case 'approval.closed':
      cardList.remove(f.approvalId);
      refreshActivity();
      break;
    case 'busy':
      blockedBy = f.activeRequestId ?? null;
      reply.textContent = 'Dan is still busy with the last request. '; reply.dataset.kind = 'notice';
      if (blockedBy || currentRequest) reply.append(forceStopButton());
      break;
    case 'error':
      if (f.code === 'BAD_SETTINGS') { note(`Not saved: ${f.message}`, true); break; }
      reply.textContent = f.message; reply.dataset.kind = 'notice';
      if (m) { finishMessage(m, f.message, true); byRequest.delete(f.requestId); }
      else addMessage('jarvis', f.message).el.classList.add('error');
      if (f.requestId && f.requestId === currentRequest) { currentRequest = null; turnHasCard = false; textStreaming = false; refreshActivity(); }
      break;
  }
});

// ── Dan's helpers: badges under the orb, a card with Stop ─────────────────
const ROLE_ICON = { researcher: '🔎', writer: '✎', builder: '▣', files: '🗀', scholar: '🎓' };
const STATE_TEXT = { queued: 'waiting for a free slot', running: 'working', done: 'done', failed: 'failed', cancelled: 'stopped' };
let helperRows = [];
let helperShown = null;     // id of the helper whose card is open

function showHelpers(rows) {
  helperRows = rows;
  $('helpers').replaceChildren(...rows.map((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = h.state;
    b.title = `Helper ${h.id} (${h.role}): ${h.task} — ${STATE_TEXT[h.state] ?? h.state}`;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const label = document.createElement('span');
    label.textContent = `${ROLE_ICON[h.role] ?? ''} ${h.task}`;
    b.append(dot, label);
    b.addEventListener('click', () => openHelper(h.id));
    return b;
  }));
  if (helperShown) openHelper(helperShown, true);
}

function openHelper(id, refreshOnly = false) {
  const h = helperRows.find((r) => r.id === id);
  if (!h) { if (refreshOnly) { helperShown = null; $('helper-card').hidden = true; } return; }
  if (!refreshOnly && mode === 'mini') goMode('normal');
  helperShown = id;
  $('helper-card-title').textContent = `Helper ${h.id} · ${h.role}`;
  $('helper-card-task').textContent = h.task;
  const doing = h.state === 'running' ? `: ${h.note}` : '';
  $('helper-card-state').textContent = `${STATE_TEXT[h.state] ?? h.state}${doing} · ${h.elapsedS} s`;
  $('helper-stop').hidden = !(h.state === 'running' || h.state === 'queued');
  $('helper-card').hidden = false;
}

$('helper-card-x').addEventListener('click', () => { helperShown = null; $('helper-card').hidden = true; });
$('helper-stop').addEventListener('click', () => {
  if (helperShown) invoke('cancel_helper', { helperId: helperShown }).catch((e) => note(String(e), true));
});

// ── the three states ─────────────────────────────────────────────────────
let switching = Promise.resolve();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function applyMode(next) {
  mode = next;
  app.classList.remove('mode-mini', 'mode-normal', 'mode-max');
  app.classList.add(`mode-${next}`);
  orbEl.title = next === 'mini' ? 'Click to open, double-click to maximize, drag to move' : '';
  // The full view shows the chat beside the orb, as on the mock board: a chat closed
  // earlier comes back open (folding it to the side tab still sticks).
  if (next === 'max' && prefs.chat.state === 'hidden') prefs.chat = { ...prefs.chat, state: 'open' };
  if (next === 'max') applyChat();
  placeLog();
  trayForMode(next);
  railCover();
}

/** Fade out, let Rust resize and place the window, fade back in (~300 ms). */
function goMode(next) {
  switching = switching.then(async () => {
    if (next === mode) return;
    app.classList.add('fading');
    await wait(120);
    try {
      await invoke('orb_set_mode', { mode: next });
      applyMode(next);
    } catch (error) {
      console.error(error);
    }
    await wait(30);
    app.classList.remove('fading');
    if (next === 'max' && prefs.chat.state !== 'hidden' && prefs.chat.state !== 'collapsed') chatInput.focus();
    else if (next === 'normal') $('input').focus();
  });
  return switching;
}

function closeJarvis() {
  if (prefs.closeAction) return invoke('orb_close', { action: prefs.closeAction, remember: false });
  const ask = () => { $('confirm').hidden = false; $('confirm-tray').focus(); };
  if (mode === 'mini') goMode('normal').then(ask); else ask();
}
function closeConfirm(action) {
  $('confirm').hidden = true;
  if (!action) return;
  const remember = $('confirm-remember').checked;
  if (remember) prefs.closeAction = action;
  invoke('orb_close', { action, remember });
}
$('confirm-tray').addEventListener('click', () => closeConfirm('tray'));
$('confirm-quit').addEventListener('click', () => closeConfirm('quit'));
$('confirm-cancel').addEventListener('click', () => closeConfirm(null));

function openSettings() {
  if (mode === 'mini') goMode('normal');
  $('user-name').value = prefs.userName;
  $('on-top').checked = prefs.alwaysOnTop;
  showPlaceSettings();
  $('setup').hidden = false;
}
for (const id of ['setup-close', 'setup-x']) $(id).addEventListener('click', () => { $('setup').hidden = true; });
$('setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('setup-error').textContent = '';
  try {
    await invoke('save_settings', { serverUrl: $('server-url').value, deviceToken: $('device-token').value });
    $('device-token').value = '';
    $('setup').hidden = true;
  } catch (error) {
    $('setup-error').textContent = String(error);
  }
});
$('user-name').addEventListener('change', () => {
  prefs.userName = $('user-name').value.trim().slice(0, 32) || 'You';
  invoke('orb_save_prefs', { prefs: { userName: prefs.userName } });
  refreshNames();
});
$('on-top').addEventListener('change', () => invoke('orb_set_on_top', { on: $('on-top').checked }));

// ── brain settings (kept on the server; apply from the next request) ──────
let brain = null;          // the last 'settings' frame from the server
let personaDirty = false;  // the user is editing the prompt: don't overwrite it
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
  brain = f;
  $('brain').disabled = false;
  fillModels($('model-voice'), f.models, f.voiceModel);
  fillModels($('model-text'), f.models, f.textModel);
  if (!personaDirty) $('persona').value = f.persona;
  $('persona-reset').disabled = f.personaIsDefault;
  $('open-admin').hidden = !f.adminUrl;
}
async function changeBrain(change, done) {
  note('Saving…');
  try {
    await invoke('brain_settings', change);
    note(done);
  } catch (error) {
    note(String(error), true);
  }
}
for (const [id, key, who] of [['model-voice', 'voiceModel', 'spoken'], ['model-text', 'textModel', 'typed']]) {
  $(id).addEventListener('change', () => {
    const label = $(id).selectedOptions[0]?.textContent ?? $(id).value;
    changeBrain({ [key]: $(id).value }, `${label.replace(/ \(.*\)$/, '')} answers ${who} requests from now on.`);
  });
}
$('persona').addEventListener('input', () => { personaDirty = true; });
$('persona-save').addEventListener('click', () => {
  personaDirty = false;
  changeBrain({ persona: $('persona').value }, 'Saved. Dan uses it from the next request.');
});
$('persona-reset').addEventListener('click', () => {
  personaDirty = false;
  changeBrain({ persona: '' }, 'Back to the default prompt.');
});

// ── Dan's folder (kept on this PC) ───────────────────────────────────────
function showFiles(s) {
  $('files-root').value = s.root;
  $('files-root').placeholder = s.default;
  $('files-paused').checked = s.paused;
  $('files-sync').checked = !!s.sync;
  $('files-note').textContent = s.error ? `Not available: ${s.error}`
    : s.paused ? 'Paused: Dan cannot see or change any files, and sync stops.'
    : s.sync ? 'Sync is on here. It runs while the phone is connected and has sync on too. Deletes go to the Recycle Bin.' : '';
  $('files-note').style.color = s.error ? '#f87171' : '';
}
async function setFiles(change) {
  try { showFiles(await invoke('files_set', change)); }
  catch (error) { $('files-note').textContent = String(error); $('files-note').style.color = '#f87171'; }
}
$('files-save').addEventListener('click', () => setFiles({ root: $('files-root').value }));
$('files-default').addEventListener('click', () => setFiles({ root: '' }));
$('files-paused').addEventListener('change', () => setFiles({ paused: $('files-paused').checked }));
$('files-sync').addEventListener('change', () => setFiles({ sync: $('files-sync').checked }));
listen('files-changed', ({ payload }) => showFiles(payload));
invoke('files_settings').then(showFiles).catch(() => { $('files').hidden = true; });

$('open-admin').addEventListener('click', async () => {
  try { await invoke('open_admin'); note('Opening the admin screen in your browser…'); }
  catch (error) { note(String(error), true); }
});

// Every [data-action] button: window buttons, chat buttons, settings.
const ACTIONS = {
  minimize: () => goMode('mini'),
  maximize: () => goMode(mode === 'max' ? 'normal' : 'max'),
  restore: () => goMode('normal'),
  close: closeJarvis,
  settings: openSettings,
  'chat-open': () => setChat({ state: 'open' }),
  'chat-collapse': () => setChat({ state: 'collapsed' }),
  'chat-expand': () => setChat({ state: prefs.chat.state === 'expanded' ? 'open' : 'expanded' }),
  'chat-hide': () => setChat({ state: 'hidden' }),
};
document.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action]');
  if (el && ACTIONS[el.dataset.action]) { event.preventDefault(); ACTIONS[el.dataset.action](); }
});

// Right-click menu (native, so it also works around the small orb).
listen('orb-action', ({ payload }) => {
  if (payload.startsWith('dock:')) {
    setChat({ dock: payload.slice(5), state: prefs.chat.state === 'hidden' || prefs.chat.state === 'collapsed' ? 'open' : prefs.chat.state });
    if (mode !== 'max') goMode('max');
  } else if (ACTIONS[payload]) {
    ACTIONS[payload]();
  }
});
document.addEventListener('contextmenu', (event) => {
  if (event.target.closest('input, textarea, .log, .reply')) return; // keep copy/paste menus
  event.preventDefault();
  invoke('orb_menu');
});

// ── dragging and clicking the orb ────────────────────────────────────────
// Press and move = drag the window (Windows does the drag, Rust snaps and
// remembers the spot afterwards). Click: orb only -> open; otherwise stop a
// reply or focus the box. Double-click: maximize (or restore from maximized).
let press = null, dragged = false, clickTimer = null;
orbEl.addEventListener('pointerdown', (event) => {
  dragged = false;
  if (event.button !== 0 || mode === 'max') return;
  press = { x: event.screenX, y: event.screenY };
});
window.addEventListener('pointermove', (event) => {
  if (!press || !(event.buttons & 1)) { press = null; return; }
  if (Math.hypot(event.screenX - press.x, event.screenY - press.y) > 4) {
    press = null;
    dragged = true;
    appWindow.startDragging();
  }
});
window.addEventListener('pointerup', () => { press = null; });
orbEl.addEventListener('click', () => {
  if (dragged) { dragged = false; return; }
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    goMode(mode === 'max' ? 'normal' : 'max');
    return;
  }
  if (mode === 'mini') {
    // Wait to see if this is a double-click before the window grows.
    clickTimer = setTimeout(() => { clickTimer = null; goMode('normal'); }, 240);
  } else {
    clickTimer = setTimeout(() => { clickTimer = null; }, 240);
    if (currentRequest) stop(); else (mode === 'max' && chat.dataset.state !== 'hidden' ? chatInput : $('input')).focus();
  }
});

// ── keyboard ─────────────────────────────────────────────────────────────
// Esc: first closes the pulled-out tray, then stops a reply that is still coming, then shrinks to the orb.
// Ctrl+Shift+M: maximize or restore. (Win+Shift+J is global, in Rust.)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (event.defaultPrevented) return; // the pulled-out tray (or its menu) took it
    if (!$('confirm').hidden) return closeConfirm(null);
    if (!$('dockmenu').hidden) { $('dockmenu').hidden = true; return; }
    if (currentRequest || blockedBy) return stop();
    if (mode !== 'mini') goMode('mini');
  } else if (event.ctrlKey && event.shiftKey && (event.key === 'M' || event.key === 'm')) {
    event.preventDefault();
    goMode(mode === 'max' ? 'normal' : 'max');
  }
});

// ── chat panel: dock side, size, collapse / expand / hide ───────────────
function setChat(change, { save = true } = {}) {
  prefs.chat = { ...prefs.chat, ...change };
  applyChat();
  if (save) savePrefsSoon();
  if (prefs.chat.state === 'open' || prefs.chat.state === 'expanded') { scrollToLatest(); if (mode === 'max') chatInput.focus(); }
}

function maxChatSize(dock) {
  const r = body.getBoundingClientRect();
  return Math.max(220, (dock === 'bottom' ? r.height : r.width) * 0.75);
}

function applyChat() {
  const { dock, state } = prefs.chat;
  const size = dock === 'bottom' ? prefs.chat.bottomSize : prefs.chat.sideSize;
  chat.dataset.dock = dock;
  chat.dataset.state = state;
  body.dataset.dock = dock;
  body.classList.toggle('chat-expanded', state === 'expanded');
  app.classList.toggle('chat-open', state === 'open' || state === 'expanded');
  chat.style.setProperty('--chat-size', Math.min(size, maxChatSize(dock)) + 'px');
  $('chat-fab').hidden = state !== 'hidden';
  $('chat-expand').title = state === 'expanded' ? 'Back to the side' : 'Fill the view';
  for (const b of $('dockmenu').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.dock === dock));
  if (window.danRail) railCover();
  placeLog();
}

/**
 * Where the conversation shows. With the chat panel open (full view) it lives there; in the
 * normal view, and in the full view with the panel closed, the same list sits under the orb,
 * scrolling like the phone's chat, so older replies and their chips stay (the reply box then
 * shows only notices such as "Dan is still busy").
 */
function placeLog() {
  const state = prefs.chat.state;
  const inStage = mode === 'normal' || (mode === 'max' && (state === 'hidden' || state === 'collapsed'));
  const home = inStage ? reply.parentElement : chat;
  const before = inStage ? reply : $('jump');
  if (log.parentElement !== home || log.nextElementSibling !== before) home.insertBefore(log, before);
  app.classList.toggle('log-in-stage', inStage);
  requestAnimationFrame(scrollToLatest);
}
window.addEventListener('resize', () => { if (mode === 'max') applyChat(); });

let saveTimer = null;
function savePrefsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => invoke('orb_save_prefs', { prefs: { chat: prefs.chat } }), 300);
}

$('dock-btn').addEventListener('click', (event) => { event.stopPropagation(); $('dockmenu').hidden = !$('dockmenu').hidden; });
$('dockmenu').addEventListener('click', (event) => {
  const b = event.target.closest('button[data-dock]');
  if (!b) return;
  $('dockmenu').hidden = true;
  setChat({ dock: b.dataset.dock, state: prefs.chat.state === 'expanded' ? 'open' : prefs.chat.state });
});
document.addEventListener('pointerdown', (event) => { if (!event.target.closest('#dockmenu, #dock-btn')) $('dockmenu').hidden = true; });

// Resize by dragging the panel's inner edge.
const splitter = $('splitter');
splitter.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  splitter.setPointerCapture(event.pointerId);
  splitter.classList.add('active');
});
splitter.addEventListener('pointermove', (event) => {
  if (!splitter.hasPointerCapture(event.pointerId)) return;
  const r = body.getBoundingClientRect();
  const dock = prefs.chat.dock;
  const raw = dock === 'right' ? r.right - event.clientX : dock === 'left' ? event.clientX - r.left : r.bottom - event.clientY;
  const size = Math.round(Math.min(Math.max(raw, dock === 'bottom' ? 160 : 260), maxChatSize(dock)));
  setChat(dock === 'bottom' ? { bottomSize: size } : { sideSize: size }, { save: false });
});
const endResize = (event) => {
  if (!splitter.hasPointerCapture(event.pointerId)) return;
  splitter.releasePointerCapture(event.pointerId);
  splitter.classList.remove('active');
  savePrefsSoon();
};
splitter.addEventListener('pointerup', endResize);
splitter.addEventListener('pointercancel', endResize);

// Dock by dragging the panel's header to the left, right or bottom.
const head = $('chat-head'), zones = $('dropzones');
let dockDrag = null;
function zoneAt(x, y) {
  const r = body.getBoundingClientRect();
  const fx = (x - r.left) / r.width, fy = (y - r.top) / r.height;
  if (fy > 0.68 && fx > 0.25 && fx < 0.75) return 'bottom';
  if (fx < 0.3) return 'left';
  if (fx > 0.7) return 'right';
  if (fy > 0.68) return 'bottom';
  return null;
}
head.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.target.closest('button, .dockmenu, .conv-title, input')) return;
  dockDrag = { x: event.clientX, y: event.clientY, active: false, id: event.pointerId };
  head.setPointerCapture(event.pointerId);
});
head.addEventListener('pointermove', (event) => {
  if (!dockDrag) return;
  if (!dockDrag.active && Math.hypot(event.clientX - dockDrag.x, event.clientY - dockDrag.y) > 8) {
    dockDrag.active = true;
    zones.hidden = false;
    chat.classList.add('dragging');
  }
  if (!dockDrag.active) return;
  const z = zoneAt(event.clientX, event.clientY);
  for (const el of zones.children) el.classList.toggle('hot', el.dataset.zone === z);
});
const endDockDrag = (event) => {
  if (!dockDrag) return;
  const { active } = dockDrag;
  dockDrag = null;
  head.releasePointerCapture(event.pointerId);
  zones.hidden = true;
  chat.classList.remove('dragging');
  if (!active || event.type === 'pointercancel') return;
  const z = zoneAt(event.clientX, event.clientY);
  if (z) setChat({ dock: z, state: prefs.chat.state === 'expanded' ? 'open' : prefs.chat.state });
};
head.addEventListener('pointerup', endDockDrag);
head.addEventListener('pointercancel', endDockDrag);

// ── windows Jarvis opened, shown in the maximized view ───────────────────
function showWindows(list) {
  taskWindows = list;
  window.danRail?.refresh();
  const tasks = $('tasks');
  tasks.replaceChildren(...list.map((w) => {
    const b = document.createElement('button');
    b.textContent = w.title;
    b.title = `Bring “${w.title}” to the front`;
    b.addEventListener('click', () => invoke('orb_focus_window', { windowId: w.windowId }));
    return b;
  }));
}
listen('orb-windows', ({ payload }) => showWindows(payload));

// ── state from Rust ──────────────────────────────────────────────────────
function applyState(s) {
  prefs = { ...prefs, chat: s.chat, userName: s.userName, closeAction: s.closeAction, alwaysOnTop: s.alwaysOnTop };
  $('on-top').checked = s.alwaysOnTop;
  showWindows(s.windows);
  refreshNames();
  takeReplyExtra(s.replyExtra);
  if (s.mode !== mode) applyMode(s.mode);
  if (!s.sideTray && tray.layout === 'side' && tray.isOpen) tray.close(true);
  applyChat();
}
listen('orb-state', ({ payload }) => applyState(payload));

// ── the conversation's bottom edge (normal view) ─────────────────────────
// Pull it down and the window grows by the same amount: Rust owns the size, so the orb keeps
// its place and the height survives a restart. The reply's max-height follows it in CSS.
const REPLY_EXTRA_MAX = 600;
function applyReplyExtra() {
  document.documentElement.style.setProperty('--reply-extra', `${replyExtra}px`);
}
// From the saved settings. Ignored mid-drag so a late echo never pulls the grip back.
function takeReplyExtra(v) {
  if (replyDragging || typeof v !== 'number' || !Number.isFinite(v) || v === replyExtra) return;
  replyExtra = Math.max(0, Math.min(REPLY_EXTRA_MAX, Math.round(v)));
  applyReplyExtra();
}
applyReplyExtra();
{
  const grip = $('reply-grip');
  let drag = null;
  // One call at a time: while one is on its way the newest height waits, and goes when it
  // returns. Calls can never overtake each other, and a slow resize never piles up more.
  let inFlight = false;
  let pending = null; // { done } for the newest height not sent yet
  const send = (done) => {
    if (inFlight) {
      pending = { done: done || (pending?.done ?? false) };
      return;
    }
    inFlight = true;
    invoke('orb_reply_size', { height: replyExtra, done })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
        if (pending) { const p = pending; pending = null; send(p.done); }
      });
  };
  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || mode !== 'normal') return;
    drag = { y: event.screenY, start: replyExtra, moved: false };
    replyDragging = true;
    grip.classList.add('active');
    grip.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  grip.addEventListener('pointermove', (event) => {
    if (drag === null) return;
    const next = Math.max(0, Math.min(REPLY_EXTRA_MAX, Math.round(drag.start + (event.screenY - drag.y))));
    if (next === replyExtra) return;
    drag.moved = true;
    replyExtra = next;
    applyReplyExtra();
    send(false);
  });
  const end = (event) => {
    if (drag === null) return;
    const moved = drag.moved;
    drag = null;
    replyDragging = false;
    grip.classList.remove('active');
    if (grip.hasPointerCapture?.(event.pointerId)) grip.releasePointerCapture(event.pointerId);
    if (moved) send(true); // saved once, on release
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  // A double click puts it back the way it shipped.
  grip.addEventListener('dblclick', () => {
    if (mode !== 'normal' || replyExtra === 0) return;
    replyExtra = 0;
    applyReplyExtra();
    send(true);
  });
}
listen('orb-shown', () => { if (mode === 'normal') $('input').focus(); });

// ── hook for the voice layer ─────────────────────────────────────────────
// The voice code (mic, speech recognition, Kokoro) drives the orb through
// this and nothing else:
//   jarvisOrb.setVoiceState('listening' | 'speaking' | null)  orb animation
//   jarvisOrb.say(text, { via: 'voice' })   send what was heard; shows in chat
//   jarvisOrb.onFrame(fn)                   every frame from the brain (text deltas to speak)
//   jarvisOrb.stop()                        cancel the reply in flight
//   jarvisOrb.mode()                        'mini' | 'normal' | 'max'
const frameListeners = new Set();
listen('jarvis-frame', ({ payload }) => { for (const fn of frameListeners) { try { fn(payload); } catch (e) { console.error(e); } } });
window.jarvisOrb = Object.freeze({
  setVoiceState(state) { voiceState = state === 'listening' || state === 'speaking' ? state : null; refreshActivity(); },
  say: (text, opts) => send(text, opts),
  onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn); },
  stop,
  mode: () => mode,
});

// ── start ────────────────────────────────────────────────────────────────
invoke('orb_state').then(applyState).catch(console.error).finally(() => invoke('orb_ready'));
// The chat saved on this PC first, at once; the server's copy follows when the link is up.
renderChat();
invoke('link_status').then((status) => { showStatus(status); if (status === 'online') syncChat(); });

// ── local time and whereabouts (place.js), sent with every request ────────
// Windows location (Settings > Privacy > Location). Off or refused: the town typed below.
danPlace.usePosition((precise) => invoke('device_position', { precise }));
danPlace.onShared((shared) => { $('loc-pin').hidden = !shared; });
$('loc-mode').addEventListener('change', () => danPlace.setMode($('loc-mode').value));
$('loc-town').addEventListener('change', () => { danPlace.setTown($('loc-town').value); $('loc-town').value = danPlace.town(); });
function showPlaceSettings() { $('loc-mode').value = danPlace.mode(); $('loc-town').value = danPlace.town(); }
async function contextNow() {
  const place = await danPlace.placeNow();
  return { clock: danPlace.clockNow(), place };
}
danPlace.refresh();
