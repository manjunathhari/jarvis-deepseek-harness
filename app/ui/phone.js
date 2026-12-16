// The phone page: the orb, the conversation, approval cards, notes and Settings on one
// screen. Like the PC's orb page it never sees the device token or the network: it calls
// the same Rust commands and listens for the same events. voice.js drives the orb through
// window.jarvisOrb, exactly as on the PC.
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

const $ = (id) => document.getElementById(id);
const app = $('app'), statusEl = $('status'), log = $('log');

let currentRequest = null;
// The reply Dan is busy with when it is not this phone's own (the PC, a helper, a reload).
let blockedBy = null;
let pendingApproval = null;
/** A card came up during the running reply: a new message never stops that reply (docs/approval-cards.md). */
let turnHasCard = false;
let linkStatus = 'connecting';
let voiceState = null;          // set by voice.js: listening / speaking / asleep / null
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
  else if (voiceState === 'asleep') activity = 'asleep';   // sleep and wake (docs/voice-sleep.md)
  app.classList.remove('idle', 'listening', 'thinking', 'speaking', 'offline', 'asking', 'asleep');
  app.classList.add(activity);
  window.jarvisVisuals?.setActivity(activity);
  window.danAwake?.report();   // the phone's "Dan is here" service follows (awake.js)
}

let settingsForLink = false;
function showStatus(status) {
  linkStatus = status;
  statusEl.textContent = STATUS_TEXT[status] ?? status;
  $('link-state').textContent = STATUS_TEXT[status] ?? status;
  if (status === 'needs-setup' || status === 'refused') { openSettings(); settingsForLink = true; }
  else if (status === 'online' && settingsForLink) { $('setup').hidden = true; settingsForLink = false; }
  if (status !== 'online') { $('brain').disabled = true; note('Connect to change these.'); }
  showOffline();
  refreshActivity();
}

// ── the conversation ─────────────────────────────────────────────────────
// Kept on the phone between runs (chat-store.js) and synced from the server on every connect,
// so closing the app, Android killing it, a reboot or an update never empties the chat.
const chat = DanChat.load();
const messages = [];            // on screen: { id, who: 'me'|'jarvis', text, at, status, origin, requestId, keep, el }
const byRequest = new Map();
const MAX_MESSAGES = DanChat.MAX;
const timeText = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 48;
function scrollToLatest() { log.scrollTop = log.scrollHeight; $('jump').hidden = true; }
function afterChange(wasNear) { if (wasNear) scrollToLatest(); else $('jump').hidden = false; }

let saveTimer = null;
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(() => DanChat.save(chat), 400); }
document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(saveTimer); DanChat.save(chat); } });
/** Keep a message in the phone's copy of the chat (only messages with an id; never notices). */
function remember(m) {
  if (!m.keep || !m.id || (m.who === 'jarvis' && !m.text && !m.status)) return;
  const kept = { id: m.id, who: m.who === 'me' ? 'me' : 'dan', text: m.text, at: m.at, ...(m.status ? { status: m.status } : {}), ...(m.origin ? { origin: m.origin } : {}), ...(m.actions ? { actions: m.actions } : {}), ...(m.files ? { files: m.files } : {}) };
  const had = chat.messages.find((x) => x.id === m.id);
  if (had) Object.assign(had, kept);
  else chat.messages = DanChat.merge(chat.messages, [kept]);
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
  name.textContent = who === 'me' ? userName : 'Dan';
  const time = document.createElement('time');
  time.textContent = timeText(at);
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
  app.classList.add('talked');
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
function finishMessage(m, noteText, isError = false, status) {
  m.el.classList.remove('pending');
  if (isError) m.el.classList.add('error');
  if (noteText) {
    const n = document.createElement('div');
    n.className = 'note';
    n.textContent = noteText;
    m.el.append(n);
  }
  if (status) { m.status = status; remember(m); }
}
const STATUS_NOTE = { failed: 'Something went wrong', cancelled: 'Stopped' };

/** Draw the whole chat again from the phone's copy (on open, and after a sync brought news). */
function renderChat() {
  const live = currentRequest;
  log.replaceChildren();
  messages.length = 0;
  byRequest.clear();
  for (const s of chat.messages) {
    const requestId = s.who === 'dan' && s.id.endsWith(':dan') ? s.id.slice(0, -4) : null;
    const streaming = requestId !== null && requestId === live;
    const m = addMessage(s.who === 'me' ? 'me' : 'jarvis', s.text, {
      id: s.id, at: s.at, status: s.status, origin: s.origin, files: s.files, pending: streaming && !s.text,
      requestId: streaming ? requestId : null,
    });
    if (s.status) finishMessage(m, STATUS_NOTE[s.status], s.status === 'failed');
    if (s.actions && requestId) { m.actions = s.actions; window.danTray?.setActions(requestId, s.actions); }
  }
  if (messages.length === 0) app.classList.remove('talked');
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
      chatInput.value = `About Alfred's ${p.id}: `;
      growInput();
      chatInput.focus();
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
  $('chat-offline').hidden = !(linkStatus === 'offline' || linkStatus === 'refused') || chat.messages.length === 0;
}

// Ask the server for this phone's chat after the last line we have (cheap on every reconnect).
let syncingWith = undefined;
function syncChat() {
  syncingWith = currentRequest;
  invoke('chat_history', { ...(chat.lastSeq > 0 ? { afterSeq: chat.lastSeq } : {}), ...(chat.conversationId ? { conversationId: chat.conversationId } : {}) }).catch(() => {});
}
/** The conversation changed (here or on the PC): this phone's chat starts over and fetches it whole. */
function switchConversation(id) {
  if (!DanChat.switchTo(chat, id)) return false;
  renderChat();
  DanChat.save(chat);
  return true;
}
function onHistory(f) {
  if (f.conversationId && f.conversationId !== chat.conversationId) {
    const fresh = chat.conversationId === null && chat.messages.length === 0;
    switchConversation(f.conversationId);
    // An answer about the conversation this phone had: ask again for the current one, whole.
    if (!f.reset && !fresh) { syncChat(); return; }
  }
  const changed = DanChat.applyHistory(chat, f);
  const reply = (f.pending ?? []).find((p) => p.kind === 'reply');
  let redraw = changed.length > 0;
  if (reply) {
    // Dan is still writing a reply for this phone: show what he has so far; the rest streams in.
    const id = `${reply.requestId}:dan`;
    const had = chat.messages.find((x) => x.id === id);
    if (!had || had.text !== reply.text) {
      chat.messages = DanChat.merge(chat.messages, [{ id, who: 'dan', text: reply.text, at: had?.at ?? Date.now() }]);
      redraw = true;
    }
    if (currentRequest !== reply.requestId) { currentRequest = reply.requestId; redraw = true; }
    textStreaming = reply.text !== '';
  } else if (currentRequest && currentRequest === syncingWith) {
    // The reply this page was waiting for finished while the link was down.
    currentRequest = null; turnHasCard = false;
    textStreaming = false;
    redraw = true;
  }
  syncingWith = undefined;
  if (redraw) renderChat();
  showWaiting((f.pending ?? []).filter((p) => p.kind === 'alfred'));
  DanChat.save(chat);
  refreshActivity();
}

// ── the tray (tray.js, docs/conversations.md) ──────────────────────────
const tray = window.DanTray.create({
  findLine: (id) => messages.find((m) => m.id === id)?.el,
  host: app, button: $('tray-btn'), titleEl: $('conv-title'), invoke, edgeSwipe: true,
  toast: (t) => toast(t),
  onState: () => railCover(),
  onConversation: (id) => { if (switchConversation(id)) syncChat(); },
  // A card already on this phone comes forward; the server brings it (or a new card) to the latest version.
  openArtifact: (item) => {
    for (const [id, n] of notes) if (n.kind === 'artifact' && n.view?.info?.artifactId === item.artifactId) { openSheet(id); break; }
    invoke('tray_action', { action: 'show', artifactId: item.artifactId }).catch((e) => toast(String(e)));
  },
});
window.danTray = tray;

// ── the quick-access rail (rail.js, docs/quick-rail.md): places to go, on the right ──
const rail = window.DanRail.create({
  host: app, invoke, longPress: true, gutter: app, edge: app, settingsBox: $('rail-shown'),
  // The admin monitor's chip goes under the orb's status line.
  chipAfter: () => $('status'),
  // Just under the header (the conversation's name), always above the message box.
  top: () => ($('conv-title').offsetHeight ? $('conv-title') : document.querySelector('.topbar')),
  bottom: $('chat-box'),
  toast: (t) => toast(t),
  copy: (t) => copyText(t, 'Address copied'),
  // Morning Room and Jeeves come up as full-screen cards; tapping the button again goes back to the chat.
  showWindow: (id) => { if (notes.has(id)) openSheet(id); },
  isShowing: (id) => sheetOpen && currentId === id && notes.has(id),
  hideWindow: () => hideSheet(),
});
window.danRail = rail;
/** A window card covers the chat (only the active button stays); Settings, the viewer or the tray hide the rail. */
function railCover() {
  const r = window.danRail;
  if (!r) return;
  const all = !$('setup').hidden || !$('viewer').hidden || window.danTray?.isOpen === true;
  r.setCovered(all ? 'all' : sheetOpen ? 'panel' : 'none');
  r.refresh();
}
new MutationObserver(railCover).observe($('setup'), { attributes: true, attributeFilter: ['hidden'] });
new MutationObserver(railCover).observe($('viewer'), { attributes: true, attributeFilter: ['hidden'] });

$('chat-clear').addEventListener('click', () => {
  DanChat.clear(chat);
  DanChat.save(chat);
  renderChat();
  $('chat-clear-note').textContent = 'Cleared on this phone. Dan still remembers the conversation.';
});

log.addEventListener('scroll', () => { if (nearBottom()) $('jump').hidden = true; });
$('jump').addEventListener('click', scrollToLatest);

// ── talking to the brain ─────────────────────────────────────────────────
// Sent with each request so Dan knows he is on the phone and how much room there is.
function screenNow() {
  return {
    width: Math.round(window.innerWidth),
    height: Math.round(window.innerHeight),
    orientation: matchMedia('(orientation: landscape)').matches ? 'landscape' : 'portrait',
  };
}
async function send(text, { via = 'text' } = {}) {
  // Files in the box go with whatever is sent next, typed or spoken (attach.js, docs/uploads.md).
  if (!text.trim() && !(attach && attach.count() > 0)) return null;
  const att = attach && attach.count() > 0 ? await attach.take() : { ids: [], files: [], failed: [] };
  if (att.failed.length > 0) finishMessage(addMessage('jarvis', `Not sent: ${att.failed.join('; ')}`, { keep: false }), null, true);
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
  const mine = addMessage('me', text.trim());
  try {
    turnHasCard = false;
    currentRequest = await invoke('say', { text, via, screen: screenNow(), ...(await contextNow()) });
    mine.id = `${currentRequest}:me`; mine.keep = true; remember(mine);
    textStreaming = false;
    addMessage('jarvis', '', { requestId: currentRequest, id: `${currentRequest}:dan`, pending: true });
    refreshActivity();
    return currentRequest;
  } catch (error) {
    finishMessage(addMessage('jarvis', String(error)), null, true);
    return null;
  }
}

/** A message with files: no card answers or quick replies, just the request and its files. */
async function sendWithFiles(text, via, att) {
  if (currentRequest && !turnHasCard) await invoke('cancel', { requestId: currentRequest });
  const mine = addMessage('me', text.trim(), { files: att.files });
  try {
    turnHasCard = false;
    currentRequest = await invoke('say', { text: text.trim(), via, files: att.ids, screen: screenNow(), ...(await contextNow()) });
    mine.id = `${currentRequest}:me`; mine.keep = true; remember(mine);
    textStreaming = false;
    addMessage('jarvis', '', { requestId: currentRequest, id: `${currentRequest}:dan`, pending: true });
    refreshActivity();
    return currentRequest;
  } catch (error) {
    finishMessage(addMessage('jarvis', String(error)), null, true);
    return null;
  }
}

const chatInput = $('chat-input');
// Files in the message box: the paperclip opens Android's picker (photos, camera, files).
const attach = window.DanAttach?.create({ form: $('chat-box'), input: chatInput, invoke });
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

// ── Dan's folder on this phone (kept in the app's private storage) ───────
function showFiles(s) {
  $('files-paused').checked = s.paused;
  $('files-sync').checked = !!s.sync;
  $('files-note').textContent = s.error ? `Not available: ${s.error}`
    : s.paused ? 'Paused: Dan cannot see or change any files here, and sync stops.'
    : s.sync ? "Sync is on here. It runs while the PC is connected and has sync on too. Deletes go to Dan's bin." : '';
  $('files-note').style.color = s.error ? '#f87171' : '';
}
$('files-paused').addEventListener('change', async () => {
  try { showFiles(await invoke('files_set', { paused: $('files-paused').checked })); }
  catch (error) { $('files-note').textContent = String(error); }
});
$('files-sync').addEventListener('change', async () => {
  try { showFiles(await invoke('files_set', { sync: $('files-sync').checked })); }
  catch (error) { $('files-note').textContent = String(error); }
});
listen('files-changed', ({ payload }) => showFiles(payload));
invoke('files_settings').then(showFiles).catch(() => {});

function stop() {
  const target = currentRequest ?? blockedBy;
  if (target) invoke('cancel', { requestId: target });
  blockedBy = null;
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

// Dan's helpers: one chip each; a tap on a working one asks to stop it.
const HELPER_ICON = { researcher: '🔎', writer: '✎', builder: '▣', files: '🗀', scholar: '🎓' };
let helperArmed = null;
let helperList = [];
function showHelpers(rows) {
  helperList = rows;
  if (helperArmed && !rows.some((h) => h.id === helperArmed && (h.state === 'running' || h.state === 'queued'))) helperArmed = null;
  $('helpers').replaceChildren(...rows.map((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = h.state;
    const working = h.state === 'running' || h.state === 'queued';
    b.textContent = helperArmed === h.id ? `Tap again to stop ${h.id}`
      : `${HELPER_ICON[h.role] ?? ''} ${h.task}${working ? ` · ${h.elapsedS}s` : h.state === 'done' ? ' ✓' : ' ✕'}`;
    b.title = `Helper ${h.id} (${h.role}): ${h.state}${h.state === 'running' ? `, ${h.note}` : ''}`;
    // Tap once to arm ("tap again to stop"), again within 3 s to stop: no pop-up dialogs in the app.
    b.addEventListener('click', () => {
      if (!working) return;
      if (helperArmed === h.id) { helperArmed = null; invoke('cancel_helper', { helperId: h.id }); return; }
      helperArmed = h.id;
      b.textContent = `Tap again to stop ${h.id}`;
      setTimeout(() => { if (helperArmed === h.id) { helperArmed = null; showHelpers(helperList); } }, 3000);
    });
    return b;
  }));
}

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
      attach?.onFrame(f);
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
      // Dan speaking up on his own because a helper finished.
      if (f.origin === 'helper' && !currentRequest) {
        currentRequest = f.requestId;
        textStreaming = false;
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
      refreshActivity();
      break;
    case 'turn.end':
      if (f.requestId === blockedBy) blockedBy = null;
      if (m) {
        if (f.status === 'failed') finishMessage(m, `Something went wrong: ${f.error?.message ?? 'unknown error'}`, true, 'failed');
        else if (f.status === 'cancelled') finishMessage(m, 'Stopped', false, 'cancelled');
        else { finishMessage(m); remember(m); }
        byRequest.delete(f.requestId);
      }
      if (f.requestId !== currentRequest) break;
      currentRequest = null; turnHasCard = false;
      textStreaming = false;
      refreshActivity();
      break;
    case 'approval.request':
      if (currentRequest) turnHasCard = true;
      cardList.add(f);
      navigator.vibrate?.(60);
      refreshActivity();
      break;
    case 'approval.closed':
      cardList.remove(f.approvalId);
      refreshActivity();
      break;
    case 'busy': {
      blockedBy = f.activeRequestId ?? null;
      const note = addMessage('jarvis', 'Dan is still busy with the last request. ', { keep: false }).el;
      note.classList.add('error');
      if (blockedBy || currentRequest) {
        // Force stop: ends whatever reply Dan is stuck on, whichever device asked for it.
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'force-stop';
        b.textContent = 'Force stop';
        b.addEventListener('click', () => { stop(); b.disabled = true; b.textContent = 'Stopping…'; });
        note.querySelector('.bubble').append(b);
      }
      break;
    }
    case 'error':
      if (f.code === 'BAD_SETTINGS') { note(`Not saved: ${f.message}`, true); break; }
      if (m) { finishMessage(m, f.message, true); byRequest.delete(f.requestId); }
      else addMessage('jarvis', f.message).el.classList.add('error');
      if (f.requestId && f.requestId === currentRequest) { currentRequest = null; turnHasCard = false; textStreaming = false; refreshActivity(); }
      break;
  }
});

// ── windows Dan opens: a stack of full-screen cards ──────────────────────
// Swipe left and right between cards (native scroll snapping), pull a card down to close
// it, "All" shows a grid of every window, "‹ Chat" goes back to the conversation in one tap.
// Text is shown in a proportional font; ``` blocks get a box with their own Copy button, and
// a heading's section is copied by long-pressing the heading (or its ⧉ button).
const notes = new Map();        // windowId -> { title, content, style, kind, url, image, el, sections }
const cards = $('cards');
let sheetOpen = false;
let currentId = null;

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 1600);
}
async function copyText(text, done = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older WebViews: the textarea trick still works inside a tap.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) { toast('Could not copy'); return; }
  }
  navigator.vibrate?.(20);
  toast(done);
}

/** A heading: markdown "# ...", an ALL-CAPS line (lower case allowed in brackets), or a line underlined with === / ---. */
function headingOf(line, next) {
  const t = line.trim();
  const md = /^#{1,6}\s+(.+)$/.exec(t);
  if (md) return { text: md[1].trim(), underlined: false };
  if (t.length < 3 || t.length > 90) return null;
  const head = t.split('(')[0];
  if (/[A-Z]/.test(head) && !/[a-z]/.test(head) && /^[A-Z0-9]/.test(t)) return { text: t, underlined: false };
  if (next !== undefined && /^\s*(={3,}|-{3,})\s*$/.test(next) && !/^\s*[-=_]{3,}\s*$/.test(line)) return { text: t, underlined: true };
  return null;
}

const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line ?? '') || /^[^|]+\|[^|]+/.test(line ?? '') && (line.match(/\|/g) ?? []).length >= 2;
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

/** Split a note into paragraphs, headings (each starting a section), code blocks and rules. */
function parseNote(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [], sections = [];
  let para = [], fence = null, section = null;
  const keep = (line) => { if (section) section.lines.push(line); };
  const flush = () => { if (para.length && para.some(l => l.trim())) blocks.push({ t: 'p', text: para.join('\n').replace(/^\n+|\n+$/g, '') }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (/^\s*```/.test(line)) { blocks.push({ t: 'code', text: fence.join('\n') }); fence = null; }
      else fence.push(line);
      keep(line);
      continue;
    }
    if (/^\s*```/.test(line)) { flush(); fence = []; keep(line); continue; }
    const h = headingOf(line, lines[i + 1]);
    if (h) {
      flush();
      section = { title: h.text, lines: [line] };
      sections.push(section);
      blocks.push({ t: 'h', text: h.text, sec: sections.length - 1 });
      if (h.underlined) section.lines.push(lines[++i]);
      continue;
    }
    if (/^\s*[-=_]{3,}\s*$/.test(line)) { flush(); blocks.push({ t: 'hr' }); continue; }
    // A Markdown table: a | row, a |---| row, then more | rows.
    if (isTableRow(line) && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      flush();
      const rows = [cellsOf(line)];
      keep(line); keep(lines[i + 1]);
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) { rows.push(cellsOf(lines[i])); keep(lines[i]); i++; }
      i--;
      blocks.push({ t: 'table', head: rows[0], rows: rows.slice(1) });
      continue;
    }
    para.push(line);
    keep(line);
  }
  if (fence) blocks.push({ t: 'code', text: fence.join('\n') });
  flush();
  return { blocks, sections: sections.map(s => ({ title: s.title, text: s.lines.join('\n').trim() })) };
}

function onLongPress(el, fn) {
  let timer = null, x = 0, y = 0;
  const cancel = () => { clearTimeout(timer); timer = null; };
  el.addEventListener('touchstart', (e) => {
    x = e.touches[0].clientX; y = e.touches[0].clientY;
    timer = setTimeout(() => { timer = null; fn(); }, 500);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (Math.hypot(e.touches[0].clientX - x, e.touches[0].clientY - y) > 10) cancel();
  }, { passive: true });
  el.addEventListener('touchend', cancel);
  el.addEventListener('touchcancel', cancel);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

function renderBody(n, body) {
  const isWeb = n.kind === 'web';
  const text = isWeb && n.content === n.url ? '' : n.content;
  const { blocks, sections } = parseNote(text);
  n.sections = sections;
  body.style.fontSize = `${n.style?.fontSize ?? 15}px`;
  body.replaceChildren(...blocks.map((b) => {
    if (b.t === 'hr') return document.createElement('hr');
    if (b.t === 'p') {
      const p = document.createElement('div');
      p.className = 'para';
      p.textContent = b.text;
      return p;
    }
    if (b.t === 'h') {
      const h = document.createElement('h3');
      h.className = 'sec';
      const label = document.createElement('span');
      label.textContent = b.text;
      const copy = document.createElement('button');
      copy.className = 'sec-copy';
      copy.textContent = '⧉';
      copy.setAttribute('aria-label', `Copy the section ${b.text}`);
      const copySection = () => copyText(sections[b.sec].text, 'Section copied');
      copy.addEventListener('click', copySection);
      onLongPress(h, copySection);
      h.append(label, copy);
      return h;
    }
    if (b.t === 'table') return renderTable(b);
    const box = document.createElement('div');
    box.className = 'code';
    const pre = document.createElement('pre');
    pre.textContent = b.text;
    const copy = document.createElement('button');
    copy.className = 'code-copy';
    copy.textContent = 'Copy';
    copy.addEventListener('click', () => copyText(b.text));
    box.append(copy, pre);
    return box;
  }));
}

/**
 * A table. Up to three columns it stays a table (scrolling sideways if it must); wider ones
 * become one small card per row, "Column: value" lines, which read better on a phone.
 */
function renderTable(b) {
  const cols = b.head.length;
  if (cols <= 3) {
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const table = document.createElement('table');
    const tr = table.createTHead().insertRow();
    for (const h of b.head) { const th = document.createElement('th'); th.textContent = h; tr.append(th); }
    const body = table.createTBody();
    for (const r of b.rows) {
      const row = body.insertRow();
      for (let c = 0; c < cols; c++) row.insertCell().textContent = r[c] ?? '';
    }
    wrap.append(table);
    return wrap;
  }
  const list = document.createElement('div');
  list.className = 'row-cards';
  for (const r of b.rows) {
    const card = document.createElement('div');
    card.className = 'row-card';
    const title = document.createElement('b');
    title.textContent = r[0] ?? '';
    card.append(title);
    for (let c = 1; c < cols; c++) {
      if (!r[c]) continue;
      const line = document.createElement('div');
      const k = document.createElement('span'); k.className = 'k'; k.textContent = `${b.head[c]}: `;
      line.append(k, document.createTextNode(r[c]));
      card.append(line);
    }
    list.append(card);
  }
  return list;
}

/**
 * An artifact card: Preview/Code tabs, versions, download and the network switch over a
 * sandboxed frame (panel-core.js). The frame swallows touches, so the bar and the thin
 * margins beside the frame are where you swipe to the next card or pull down to close.
 */
function buildArtifactCard(id, n) {
  if (n.el) { n.view.refresh().then(() => renderArtifactBar(n)).catch((e) => toast(String(e))); return n.el; }
  const card = document.createElement('article');
  card.className = 'card-page artifact-card';
  card.dataset.id = id;
  card.innerHTML = `
    <div class="art-bar">
      <div class="art-tabs" role="tablist">
        <button role="tab" data-view="preview" aria-selected="true">Preview</button>
        <button role="tab" data-view="code" aria-selected="false">Code</button>
      </div>
      <div class="art-versions">
        <button class="art-btn" data-act="prev" aria-label="Earlier version">‹</button>
        <span class="art-v">v1</span>
        <button class="art-btn" data-act="next" aria-label="Later version">›</button>
      </div>
      <span class="art-gap"></span>
      <button class="art-btn" data-act="download" aria-label="Download">⤓</button>
      <button class="art-btn art-net" data-act="network" aria-label="Network access" aria-pressed="false">🌐</button>
      <button class="art-btn" data-act="full" aria-label="Full screen">⛶</button>
    </div>
    <div class="art-stage"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="Artifact"></iframe></div>`;
  n.el = card;
  n.view = new window.DanArtifact.View(card.querySelector('iframe'), id, (text) => toast(text));
  card.querySelectorAll('.art-tabs button').forEach((b) => b.addEventListener('click', () => { n.view.setView(b.dataset.view); renderArtifactBar(n); }));
  card.querySelector('.art-bar').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'prev') n.view.step(-1);
    if (act === 'next') n.view.step(1);
    if (act === 'download') await n.view.download();
    if (act === 'network') await n.view.toggleNetwork();
    if (act === 'full') $('note-sheet').classList.toggle('art-full');
    renderArtifactBar(n);
  });
  pullToClose(card, card.querySelector('.art-bar'), id);
  n.view.refresh().then(() => renderArtifactBar(n)).catch((e) => toast(String(e)));
  return card;
}

function renderArtifactBar(n) {
  const v = n.view;
  if (!v?.info) return;
  const bar = n.el.querySelector('.art-bar');
  bar.querySelectorAll('.art-tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === v.view)));
  bar.querySelector('.art-versions').hidden = v.versions.length <= 1;
  bar.querySelector('.art-v').textContent = v.versionLabel();
  bar.querySelector('[data-act="prev"]').disabled = v.index <= 0;
  bar.querySelector('[data-act="next"]').disabled = v.index >= v.versions.length - 1;
  bar.querySelector('.art-net').setAttribute('aria-pressed', String(v.info.network));
  if (n.title !== v.info.title) { n.title = v.info.title; showHeader(); }
}

/**
 * A Morning Room card: the room's tiles in one column (morning/room.js). Headlines copy
 * their link here (open it from the PC); a video Dan cannot play inside the room opens
 * in the YouTube app.
 */
function buildMorningCard(id, n) {
  const data = n.room?.data ?? {};
  if (n.el && n.roomView) { n.roomView.update(data); return n.el; }
  const card = document.createElement('article');
  card.className = 'card-page morning-card';
  card.dataset.id = id;
  const host = document.createElement('div');
  host.className = 'morning-host';
  card.append(host);
  n.el = card;
  n.roomView = window.MorningRoom.mount(host, data, {
    device: 'phone',
    send: (event) => invoke('room_event', { windowId: id, event }),
    openLink: (url) => copyText(url, 'Link copied'),
    openVideo: (videoId) => {
      try { if (window.DanAndroid?.openYouTube) { window.DanAndroid.openYouTube(videoId); return; } } catch { /* fall back */ }
      copyText(`https://www.youtube.com/watch?v=${videoId}`, 'YouTube link copied');
    },
    toast,
  });
  // What each player was told while the card was loading.
  for (const cmd of Object.values(n.room?.players ?? {})) n.roomView.command(cmd);
  window.MorningCore.load('morning/').then(() => n.roomView?.update(n.room?.data ?? {})).catch(() => {});
  pullToClose(card, host.querySelector('.mr-grid'), id);
  return card;
}

function buildCard(id, n) {
  if (n.kind === 'artifact') return buildArtifactCard(id, n);
  if (n.kind === 'morning') return buildMorningCard(id, n);
  const card = n.el ?? document.createElement('article');
  card.className = 'card-page';
  card.dataset.id = id;
  const isWeb = n.kind === 'web';
  // Web windows (Dan's browser): the address as text and a screenshot (a data: image the
  // app has checked). Nothing here loads or opens the page itself.
  const image = isWeb && typeof n.image === 'string' && /^data:image\/(jpeg|png);base64,/.test(n.image) ? n.image : '';
  let scroll = card.querySelector('.note-scroll');
  if (!scroll) {
    scroll = document.createElement('div');
    scroll.className = 'note-scroll';
    const url = document.createElement('div'); url.className = 'note-url';
    const shot = document.createElement('img'); shot.className = 'note-shot'; shot.alt = 'What Dan sees on the page';
    shot.addEventListener('click', () => { if (shot.src) openViewer(shot.src); });
    const body = document.createElement('div'); body.className = 'note-body';
    scroll.append(url, shot, body);
    card.append(scroll);
    pullToClose(card, scroll, id);
  }
  const url = scroll.querySelector('.note-url');
  url.textContent = isWeb && n.url ? n.url : '';
  url.hidden = !(isWeb && n.url);
  const shot = scroll.querySelector('.note-shot');
  if (image) shot.src = image; else shot.removeAttribute('src');
  shot.hidden = !image;
  renderBody(n, scroll.querySelector('.note-body'));
  n.el = card;
  return card;
}

/** Pull a card down from the top of its text to close it. */
function pullToClose(card, scroll, id) {
  let y0 = null, x0 = 0, dy = 0;
  card.addEventListener('touchstart', (e) => {
    if (scroll.scrollTop > 0 || e.touches.length !== 1) { y0 = null; return; }
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX; dy = 0;
  }, { passive: true });
  card.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    const d = e.touches[0].clientY - y0, dx = e.touches[0].clientX - x0;
    if (dy === 0 && (d <= 8 || Math.abs(dx) > d)) {
      // A sideways swipe (to the next card) or an upward scroll: not a pull.
      if (Math.abs(dx) > 8 || d < -8) y0 = null;
      return;
    }
    dy = Math.max(1, d);
    card.style.transform = `translateY(${Math.min(d, 400)}px)`;
    card.style.opacity = String(Math.max(0.3, 1 - d / 400));
  }, { passive: true });
  const end = () => {
    if (y0 === null) return;
    y0 = null;
    if (dy > 120) { closeNote(id); return; }
    card.style.transform = ''; card.style.opacity = '';
    dy = 0;
  };
  card.addEventListener('touchend', end);
  card.addEventListener('touchcancel', end);
}

const ids = () => [...notes.keys()];
function indexOfCurrent() {
  const w = cards.clientWidth || 1;
  return Math.min(notes.size - 1, Math.max(0, Math.round(cards.scrollLeft / w)));
}
function showHeader() {
  const list = ids();
  if (list.length === 0) { $('note-title').textContent = ''; $('note-pos').textContent = '0/0'; return; }
  const i = Math.max(0, list.indexOf(currentId));
  $('note-title').textContent = notes.get(list[i])?.title ?? '';
  $('note-pos').textContent = `${i + 1}/${list.length}`;
  railCover();
}
function goTo(id, smooth = false) {
  const n = notes.get(id);
  if (!n?.el) return;
  currentId = id;
  // Wait a frame so a card just added has its place in the stack.
  requestAnimationFrame(() => cards.scrollTo({ left: n.el.offsetLeft, behavior: smooth ? 'smooth' : 'instant' }));
  showHeader();
}
cards.addEventListener('scroll', () => {
  clearTimeout(cards.settle);
  cards.settle = setTimeout(() => {
    const id = ids()[indexOfCurrent()];
    if (id && id !== currentId) { currentId = id; showHeader(); }
  }, 80);
}, { passive: true });

function renderChrome() {
  $('notes-btn').hidden = notes.size === 0;
  $('notes-count').textContent = String(notes.size);
  if (notes.size === 0) { sheetOpen = false; $('note-grid').hidden = true; }
  if (currentId && !notes.has(currentId)) currentId = ids()[0] ?? null;
  $('note-sheet').hidden = !sheetOpen;
  showHeader();
  railCover();
}
function openSheet(id = currentId ?? ids().at(-1)) {
  if (!id) return;
  sheetOpen = true;
  renderChrome();
  goTo(id);
}
function hideSheet() { sheetOpen = false; $('note-grid').hidden = true; $('note-sheet').classList.remove('art-full'); renderChrome(); }

function closeNote(id, tellPc = true) {
  const n = notes.get(id);
  if (!n) return;
  const list = ids();
  const next = list[list.indexOf(id) + 1] ?? list[list.indexOf(id) - 1] ?? null;
  n.el?.remove();
  n.roomView?.destroy();
  notes.delete(id);
  if (tellPc) invoke('note_closed', { windowId: id });
  if (currentId === id) currentId = next;
  renderChrome();
  if (currentId) goTo(currentId);
  if (!$('note-grid').hidden) renderGrid();
}

function renderGrid() {
  $('note-grid').replaceChildren(...ids().map((id) => {
    const n = notes.get(id);
    const tile = document.createElement('button');
    tile.className = 'tile' + (id === currentId ? ' on' : '');
    tile.setAttribute('role', 'option');
    const title = document.createElement('b');
    title.textContent = n.title;
    const peek = document.createElement('span');
    peek.textContent = n.kind === 'morning' ? 'Weather, news and live TV' : n.kind === 'artifact'
      ? `${n.view?.typeLabel ?? 'Artifact'}${n.view?.info ? ` · ${n.view.versionLabel()}` : ''}`
      : n.kind === 'web' && n.url ? n.url : String(n.content ?? '').slice(0, 160);
    tile.append(title, peek);
    tile.addEventListener('click', () => { $('note-grid').hidden = true; goTo(id); });
    return tile;
  }));
}

function upsertNote(id, data, { open = false } = {}) {
  const n = Object.assign(notes.get(id) ?? {}, data);
  notes.set(id, n);
  const card = buildCard(id, n);
  if (!card.isConnected) cards.append(card);
  if (open) {
    // A new window slides in at the end of the stack; the others stay behind it.
    const wasOpen = sheetOpen;
    sheetOpen = true;
    renderChrome();
    goTo(id, wasOpen);
  } else {
    renderChrome();
  }
  if (!$('note-grid').hidden) renderGrid();
}

function onNote(e) {
  if (e.op === 'close') { closeNote(e.windowId, false); return; }
  upsertNote(e.windowId, { title: e.title, content: e.content, style: e.style, kind: e.kind, url: e.url, image: e.image, room: e.room }, { open: e.op === 'open' });
}
listen('phone-note', ({ payload }) => onNote(payload));
// A player command for a Morning Room card.
// The Morning Room's core (WebAssembly), loaded early so a room card is cleaned before it is drawn.
window.MorningCore?.load('morning/').catch(() => {});
listen('phone-room-cmd', ({ payload }) => notes.get(payload?.windowId)?.roomView?.command(payload.cmd));
$('note-hide').addEventListener('click', hideSheet);
$('note-close').addEventListener('click', () => { if (currentId) closeNote(currentId); });
$('note-copy').addEventListener('click', () => {
  const n = notes.get(currentId);
  if (!n) return;
  // An artifact: the version on screen, exactly.
  if (n.kind === 'artifact' && n.view) { n.view.copy(); return; }
  if (n.kind === 'morning') { toast('Tap a headline to copy its link'); return; }
  const text = [n.kind === 'web' ? n.url : '', n.kind === 'web' && n.content === n.url ? '' : n.content].filter(Boolean).join('\n\n');
  copyText(text, 'Window copied');
});
$('note-all').addEventListener('click', () => {
  const grid = $('note-grid');
  if (grid.hidden) { renderGrid(); grid.hidden = false; } else grid.hidden = true;
});
$('notes-btn').addEventListener('click', () => openSheet());

// ── read a window aloud ──────────────────────────────────────────────────
function noteText(n) {
  if (!n) return '';
  return [n.title, n.kind === 'web' && n.content === n.url ? '' : n.content].filter(Boolean).join('.\n\n');
}
$('note-read').addEventListener('click', async () => {
  const v = window.jarvisVoice;
  if (!v) return;
  if (v.speaking()) { v.stop(); $('note-read').setAttribute('aria-pressed', 'false'); return; }
  const n = notes.get(currentId);
  if (n?.kind === 'artifact') { toast('Open the Code tab and copy it; apps are not read aloud'); return; }
  if (n?.kind === 'morning') { toast('Ask Dan to read you the headlines'); return; }
  $('note-read').setAttribute('aria-pressed', 'true');
  if (!(await v.read(noteText(n)))) { toast('Voice is not connected'); $('note-read').setAttribute('aria-pressed', 'false'); }
});
setInterval(() => { if (window.jarvisVoice && !window.jarvisVoice.speaking()) $('note-read').setAttribute('aria-pressed', 'false'); }, 1000);

// Keeping Dan running with the screen off (Android) lives in awake.js; it reads this.
window.danPhoneState = () => ({ busy: currentRequest !== null && currentRequest !== undefined });

// ── screenshot viewer ────────────────────────────────────────────────────
// A tall screenshot is cut into screen-shaped pages (like photos in a gallery); each page
// can be pinch-zoomed, dragged and double-tapped. Cutting happens here, from the image the
// window already holds; nothing is fetched.
async function openViewer(src) {
  const img = new Image();
  img.src = src;
  await img.decode().catch(() => {});
  const pages = $('viewer-pages');
  pages.replaceChildren();
  const ratio = Math.max(1.2, (window.innerHeight - 56) / window.innerWidth);
  const pageH = Math.round(img.naturalWidth * ratio);
  const count = img.naturalHeight > pageH * 1.15 ? Math.min(30, Math.ceil(img.naturalHeight / pageH)) : 1;
  for (let k = 0; k < count; k++) {
    let url = src;
    if (count > 1) {
      const h = Math.min(pageH, img.naturalHeight - k * pageH);
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = h;
      c.getContext('2d').drawImage(img, 0, k * pageH, img.naturalWidth, h, 0, 0, img.naturalWidth, h);
      url = c.toDataURL('image/jpeg', 0.9);
    }
    const page = document.createElement('div');
    page.className = 'viewer-page';
    const pic = document.createElement('img');
    pic.src = url;
    pic.alt = count > 1 ? `Screen ${k + 1} of ${count}` : 'Screenshot';
    page.append(pic);
    zoomable(page, pic);
    pages.append(page);
  }
  const pos = () => { $('viewer-pos').textContent = count > 1 ? `${Math.round(pages.scrollLeft / pages.clientWidth) + 1} / ${count}` : ''; };
  pages.onscroll = pos;
  $('viewer').hidden = false;
  pages.scrollLeft = 0;
  pos();
}
$('viewer-x').addEventListener('click', () => { $('viewer').hidden = true; $('viewer-pages').replaceChildren(); });

/** Pinch to zoom (1x to 5x), drag to pan when zoomed, double-tap to toggle 2.5x. */
function zoomable(page, pic) {
  let scale = 1, x = 0, y = 0, start = null, lastTap = 0;
  const apply = () => {
    const maxX = (scale - 1) * page.clientWidth / 2, maxY = Math.max(0, (pic.clientHeight * scale - page.clientHeight) / 2);
    x = Math.max(-maxX, Math.min(maxX, x)); y = Math.max(-maxY, Math.min(maxY, y));
    pic.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    page.classList.toggle('zoomed', scale > 1.01);
  };
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  page.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) start = { d: dist(e.touches), scale, x, y };
    else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) { scale = scale > 1.01 ? 1 : 2.5; x = 0; y = 0; apply(); lastTap = 0; e.preventDefault(); return; }
      lastTap = now;
      start = scale > 1.01 ? { px: e.touches[0].clientX, py: e.touches[0].clientY, x, y } : null;
    }
  }, { passive: false });
  page.addEventListener('touchmove', (e) => {
    if (!start) return;
    if (e.touches.length === 2 && start.d) {
      scale = Math.max(1, Math.min(5, start.scale * dist(e.touches) / start.d));
      if (scale <= 1.01) { x = 0; y = 0; }
      apply(); e.preventDefault();
    } else if (e.touches.length === 1 && start.px !== undefined) {
      x = start.x + e.touches[0].clientX - start.px; y = start.y + e.touches[0].clientY - start.py;
      apply(); e.preventDefault();   // zoomed: drag pans this page instead of swiping to the next
    }
  }, { passive: false });
  page.addEventListener('touchend', (e) => { if (e.touches.length === 0) start = null; });
}

// ── Settings ─────────────────────────────────────────────────────────────
function openSettings() {
  $('user-name').value = userName;
  showPlaceSettings();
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
  $('open-admin').hidden = !f.adminUrl;
}
$('open-admin').addEventListener('click', async () => {
  try { await invoke('open_admin'); note('Opening the admin screen in Chrome…'); }
  catch (error) { note(String(error), true); }
});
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
  else if (!$('note-grid').hidden) $('note-grid').hidden = true;
  else if (!$('note-sheet').hidden) hideSheet();
  if (open) history.pushState({ dan: true }, '');
});

// ── hook for the voice layer (same contract as the PC's orb.js) ──────────
const frameListeners = new Set();
listen('jarvis-frame', ({ payload }) => { for (const fn of frameListeners) { try { fn(payload); } catch (e) { console.error(e); } } });
window.jarvisOrb = Object.freeze({
  setVoiceState(state) { voiceState = state === 'listening' || state === 'speaking' || state === 'asleep' ? state : null; refreshActivity(); },
  say: (text, opts) => send(text, opts),
  onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn); },
  stop,
  mode: () => 'max',
});

// ── start ────────────────────────────────────────────────────────────────
// The chat saved on this phone first, at once; the server's copy follows when the link is up.
renderChat();
invoke('link_status').then((status) => { showStatus(status); if (status === 'online') syncChat(); });
invoke('phone_notes').then((list) => { for (const n of list) upsertNote(n.windowId, { title: n.title, content: n.content, style: n.style, kind: n.kind, url: n.url, image: n.image, room: n.room }); }).catch(() => {});
// Tapping the orb stops Dan: voice.js silences his voice, this cancels the reply in flight.
$('orb').addEventListener('click', stop);
// Read by the emulator smoke test in CI (app/android/emulator-check.sh).
console.info('dan: phone page ready');

// ── local time and whereabouts (place.js), sent with every request ────────
// The phone asks for location once (approximate unless Precise is chosen). If the answer
// was no, it doesn't ask again: Dan falls back to the town typed in Settings.
const geo = (cmd, args) => invoke(`plugin:geolocation|${cmd}`, args);
danPlace.usePosition(async (precise) => {
  const kind = precise ? 'location' : 'coarseLocation';
  let state = (await geo('check_permissions'))?.[kind];
  if (state !== 'granted') {
    const asked = localStorage.getItem(`dan.asked.${kind}`);
    if (state === 'denied' || asked) throw new Error('location permission not given');
    localStorage.setItem(`dan.asked.${kind}`, '1');
    state = (await geo('request_permissions', { permissions: [kind] }))?.[kind];
    if (state !== 'granted') throw new Error('location permission not given');
  }
  const p = await geo('get_current_position', { options: { enableHighAccuracy: precise, timeout: 10000, maximumAge: 10 * 60 * 1000 } });
  return { lat: p.coords.latitude, lon: p.coords.longitude };
});
danPlace.onShared((shared) => { $('loc-pin').hidden = !shared; });
$('loc-mode').addEventListener('change', () => danPlace.setMode($('loc-mode').value));
$('loc-town').addEventListener('change', () => { danPlace.setTown($('loc-town').value); $('loc-town').value = danPlace.town(); });
function showPlaceSettings() { $('loc-mode').value = danPlace.mode(); $('loc-town').value = danPlace.town(); }
async function contextNow() {
  const place = await danPlace.placeNow();
  return { clock: danPlace.clockNow(), place };
}
danPlace.refresh();
