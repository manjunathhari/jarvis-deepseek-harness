// The chat this device shows, kept between runs of the app, so closing it (or Android
// killing it, a reboot, an update) does not lose the conversation. Shared by the orb (PC)
// and the phone page.
//
// - The server is the source of truth: on every connect the page asks for this device's
//   lines after the last one it has (`history.get`, docs/relay-protocol.md) and merges
//   them in by id. Ids are `<requestId>:me` and `<requestId>:dan`, the same ids the page
//   gives the messages it shows live, so nothing shows twice.
// - The copy here is for speed and for offline: it is shown at once on open, before the
//   server answers. It lives in the webview's own storage (app-private on Android).
// - Only message text is kept: no tokens, settings or addresses. Text is redacted with the
//   same patterns as the server's logs. At most 200 messages; older ones roll off.
// - "Clear chat on this device" empties this copy only, and hides older server lines from
//   later syncs; the server's history and Dan's memory stay.
(function (root) {
  const KEY = 'dan.chat.v1';
  const MAX = 200;
  const MAX_TEXT = 20000;

  const SECRET_PATTERNS = [
    [/\b(sk-(?:ant-)?[A-Za-z0-9_-]{12,})/g, '[key]'],
    [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[token]'],
    [/\bAKIA[0-9A-Z]{16}\b/g, '[key]'],
    [/\bxox[abpr]-[A-Za-z0-9-]{10,}/g, '[token]'],
    [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [token]'],
    [/\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]'],
    [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[jwt]'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key]'],
    [/\b(?:\d[ -]?){13,19}\b/g, '[number]'],
    [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
    [/\b[A-Fa-f0-9]{40,}\b/g, '[hex]'],
    [/\b[A-Za-z0-9+/_-]{48,}={0,2}/g, '[blob]'],
  ];

  /** Remove anything that looks like a secret, a card number or an email address. */
  function redact(text) {
    let out = String(text ?? '');
    for (const [re, by] of SECRET_PATTERNS) out = out.replace(re, by);
    return out;
  }

  function empty() { return { v: 1, lastSeq: 0, clearedSeq: 0, clearedAt: 0, conversationId: null, messages: [] }; }
  const CONVERSATION_ID = /^c-\d{8}-[a-z0-9]{1,16}$/;

  const ACTION_KINDS = ['web', 'search', 'note', 'file', 'document', 'room', 'work', 'video', 'reminder', 'todo'];
  /** A reply's action chips (what Dan did besides artefacts): known kinds, short plain labels, at most 8. */
  function cleanActions(list) {
    if (!Array.isArray(list)) return null;
    const out = list.filter((a) => a && ACTION_KINDS.includes(a.kind) && typeof a.label === 'string' && a.label.trim())
      .slice(0, 8).map((a) => ({ kind: a.kind, label: a.label.slice(0, 60) }));
    return out.length ? out : null;
  }

  const FILE_KINDS = ['image', 'pdf', 'office', 'text', 'other'];
  /** The user's attached files on a line (docs/uploads.md): upload id, short name, kind; at most 10. */
  function cleanFiles(list) {
    if (!Array.isArray(list)) return null;
    const out = list.filter((f) => f && /^up-[0-9a-f]{32}$/.test(f.id) && typeof f.name === 'string' && f.name && FILE_KINDS.includes(f.kind))
      .slice(0, 10).map((f) => ({ id: f.id, name: f.name.slice(0, 200), kind: f.kind }));
    return out.length ? out : null;
  }

  /** One message as kept: only these fields, text capped. */
  function clean(m) {
    if (!m || typeof m.id !== 'string' || !m.id || (m.who !== 'me' && m.who !== 'dan')) return null;
    const out = { id: m.id.slice(0, 160), who: m.who, text: String(m.text ?? '').slice(0, MAX_TEXT), at: Number(m.at) || 0 };
    if (Number.isInteger(m.seq) && m.seq > 0) out.seq = m.seq;
    if (m.status === 'cancelled' || m.status === 'failed') out.status = m.status;
    if (m.origin === 'helper') out.origin = 'helper';
    const acts = cleanActions(m.actions);
    if (acts) out.actions = acts;
    const files = cleanFiles(m.files);
    if (files) out.files = files;
    return out;
  }

  const order = (a, b) => (a.at - b.at) || ((a.seq ?? Infinity) - (b.seq ?? Infinity)) || (a.who === b.who ? 0 : a.who === 'me' ? -1 : 1);

  /**
   * Merge server lines (or anything else) into the messages, by id: a line already here is
   * updated in place (the server's text, time and number win), a new one is added. The result
   * is in time order and holds at most MAX messages, the newest.
   */
  function merge(messages, lines) {
    const byId = new Map();
    for (const m of messages) { const c = clean(m); if (c) byId.set(c.id, c); }
    for (const l of lines) {
      const c = clean(l);
      if (!c) continue;
      const had = byId.get(c.id);
      // An empty line from the server does not wipe a reply this device already has.
      byId.set(c.id, had && !c.text && had.text ? { ...had, ...c, text: had.text } : { ...had, ...c });
    }
    return [...byId.values()].sort(order).slice(-MAX);
  }

  /** Whether a line is older than the last "Clear chat on this device". */
  function hidden(state, m) {
    // By number when this device knew the server's latest at the time; by time as well, for
    // lines it had not heard of yet (cleared while offline).
    if (m.seq && state.clearedSeq && m.seq <= state.clearedSeq) return true;
    return state.clearedAt > 0 && m.at <= state.clearedAt;
  }

  function load(storage = root.localStorage, key = KEY) {
    try {
      const raw = storage?.getItem(key);
      if (!raw) return empty();
      const s = JSON.parse(raw);
      const state = empty();
      state.lastSeq = Number.isInteger(s.lastSeq) && s.lastSeq > 0 ? s.lastSeq : 0;
      state.clearedSeq = Number.isInteger(s.clearedSeq) && s.clearedSeq > 0 ? s.clearedSeq : 0;
      state.clearedAt = Number(s.clearedAt) > 0 ? Number(s.clearedAt) : 0;
      state.conversationId = typeof s.conversationId === 'string' && CONVERSATION_ID.test(s.conversationId) ? s.conversationId : null;
      state.messages = merge([], Array.isArray(s.messages) ? s.messages : []);
      return state;
    } catch {
      return empty();
    }
  }

  function save(state, storage = root.localStorage, key = KEY) {
    const out = {
      v: 1, lastSeq: state.lastSeq, clearedSeq: state.clearedSeq, clearedAt: state.clearedAt, conversationId: state.conversationId ?? null,
      messages: merge([], state.messages).map((m) => ({ ...m, text: redact(m.text) })),
    };
    try { storage?.setItem(key, JSON.stringify(out)); return true; }
    catch { return false; }  // storage full or off: the chat still works, it just isn't kept
  }

  /**
   * Take in a `history` frame: merge its lines (minus those cleared on this device) and move
   * the cursor. Returns the lines that were new or changed, for the page to draw.
   */
  function applyHistory(state, frame) {
    if (frame.reset) { state.lastSeq = 0; state.clearedSeq = 0; }
    const lines = (Array.isArray(frame.lines) ? frame.lines : []).map(clean).filter((l) => l && !hidden(state, l));
    const before = new Map(state.messages.map((m) => [m.id, m]));
    state.messages = merge(state.messages, lines);
    if (Number.isInteger(frame.latestSeq) && frame.latestSeq >= 0) state.lastSeq = frame.latestSeq;
    return lines.filter((l) => {
      const was = before.get(l.id);
      return !was || was.text !== l.text || was.status !== l.status || was.seq !== l.seq
        || JSON.stringify(was.actions ?? null) !== JSON.stringify(l.actions ?? null)
        || JSON.stringify(was.files ?? null) !== JSON.stringify(l.files ?? null);
    });
  }

  /** Forget every message here; later syncs skip what the server had up to now. */
  function clear(state, now = Date.now()) {
    state.messages = [];
    state.clearedSeq = state.lastSeq;
    state.clearedAt = now;
  }

  /**
   * The conversation changed (New conversation, or an earlier one reopened, on this device or
   * the other): this device's copy starts over, and the next sync fetches that conversation whole.
   * Returns true when it was a change.
   */
  function switchTo(state, conversationId) {
    if (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId) || state.conversationId === conversationId) return false;
    state.conversationId = conversationId;
    state.messages = [];
    state.lastSeq = 0;
    state.clearedSeq = 0;
    state.clearedAt = 0;
    return true;
  }

  root.DanChat = { KEY, MAX, redact, cleanActions, merge, load, save, applyHistory, clear, empty, hidden, switchTo };
})(typeof window !== 'undefined' ? window : globalThis);
