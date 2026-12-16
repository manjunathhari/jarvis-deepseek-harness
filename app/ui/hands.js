// Dan's hands on the phone (docs/phone-hands.md). The relay sends a `phone.call`
// (apps / look / open, and phase 2's tap / type / scroll / back); this hands it to the Android helper (DanHands.kt, through
// window.DanAndroid.handsCall) and sends the answer back as `phone.result`. It also tells the
// relay when the helper is on, with the folder's app names (`phone.control`), and owns the
// "Dan's apps" rows in Settings.
//
// The walls are on the Android side: only apps in the folder are read, the folder changes only
// through the native picker, password text never leaves the phone, nothing works while the phone
// is locked or after the user tapped the stop bar. This page only carries messages.
(() => {
  const native = window.DanAndroid;
  if (typeof native?.handsCall !== 'function') return;   // not the Android app, or an older one
  const { listen } = window.__TAURI__.event;
  const { invoke } = window.__TAURI__.core;
  const $ = (id) => document.getElementById(id);

  function state() {
    try { return JSON.parse(native.handsState()); } catch { return { enabled: false, stopped: false, apps: [] }; }
  }

  // ── on/off for the relay ─────────────────────────────────────────────────
  let lastControl = '';
  function sendControl(force = false) {
    const s = state();
    const apps = (s.apps ?? []).filter((a) => a.installed).map((a) => String(a.name)).filter((n) => n !== '');
    const on = s.enabled && !s.stopped && apps.length > 0;
    const reason = !s.enabled ? 'the app helper is switched off in Android'
      : s.stopped ? 'the user stopped Dan from the bar on the phone'
      : 'Dan\'s apps is empty';
    const key = JSON.stringify(on ? { on, apps } : { on, reason });
    if (!force && key === lastControl) return;
    lastControl = key;
    invoke('phone_control', on ? { on, apps, reason: null } : { on, apps: [], reason }).catch(() => { lastControl = ''; });
  }

  // ── calls from the relay ─────────────────────────────────────────────────
  const pending = new Set();
  window.danHandsDone = (id, json) => {
    if (!pending.delete(id)) return;
    let out;
    try { out = JSON.parse(json); } catch { out = { ok: false, error: 'BAD_CALL' }; }
    const ok = out.ok === true;
    invoke('phone_result', ok
      ? { requestId: id, ok, text: String(out.text ?? ''), error: null }
      : { requestId: id, ok, text: null, error: String(out.error || 'BAD_CALL') }).catch(() => {});
    if (!ok && (out.error === 'OFF' || out.error === 'STOPPED')) sendControl(true);
  };

  listen('jarvis-frame', ({ payload: f }) => {
    if (f === null || typeof f !== 'object') return;
    if (f.type === 'ready') { sendControl(true); return; }
    if (f.type !== 'phone.call') return;
    const id = String(f.requestId ?? '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    const a = f.args ?? {};
    const call = { tool: String(f.tool ?? '') };
    if (typeof a.app === 'string') call.app = a.app;
    if (Number.isInteger(a.ref)) call.ref = a.ref;
    if (typeof a.text === 'string') call.text = a.text;
    if (a.dir === 'up' || a.dir === 'down') call.dir = a.dir;
    if (typeof a.note === 'string') call.note = a.note;
    // A short plan (phone_run): at most five steps, each with only its own plain fields.
    if (Array.isArray(a.steps)) {
      call.steps = a.steps.slice(0, 5).map((st) => {
        const one = {};
        if (st === null || typeof st !== 'object') return one;
        if (typeof st.do === 'string') one.do = st.do;
        if (Number.isInteger(st.ref)) one.ref = st.ref;
        for (const k of ['find', 'text', 'expect']) if (typeof st[k] === 'string') one[k] = st[k];
        if (st.dir === 'up' || st.dir === 'down') one.dir = st.dir;
        return one;
      });
    }
    pending.add(id);
    try {
      native.handsCall(id, JSON.stringify(call));
    } catch {
      pending.delete(id);
      invoke('phone_result', { requestId: id, ok: false, text: null, error: 'BAD_CALL' }).catch(() => {});
    }
  });

  // ── Settings ─────────────────────────────────────────────────────────────
  function showSettings() {
    const box = $('hands-settings');
    if (!box) return;
    box.hidden = false;
    const s = state();
    const installed = (s.apps ?? []).filter((a) => a.installed);
    $('hands-status').textContent = !s.enabled
      ? 'The helper is off. Switch "Dan\'s apps" on in Android\'s Accessibility settings.'
      : s.stopped ? 'Stopped from the bar. Dan cannot look until you let him again.'
      : installed.length === 0 ? 'On. Choose the apps Dan may use.'
      : '✓ On. Dan may look, tap and type in the apps below when you ask. You press Book, Pay and Order yourself.';
    $('hands-apps').textContent = (s.apps ?? []).length === 0 ? 'No apps yet.'
      : 'Apps: ' + s.apps.map((a) => a.installed ? a.name : `${a.name} (not installed)`).join(', ');
    $('hands-android').textContent = s.enabled ? 'Switch off in Android' : 'Switch on in Android';
    $('hands-resume').hidden = !s.stopped;
  }
  $('hands-pick')?.addEventListener('click', () => native.handsPick());
  $('hands-android')?.addEventListener('click', () => native.handsOpenSettings());
  $('hands-resume')?.addEventListener('click', () => { native.handsResume(); refresh(); });

  function refresh() { showSettings(); sendControl(); }

  // The helper says when it connects, disconnects, is stopped or the folder changes.
  const before = window.danNative;
  window.danNative = (action) => {
    if (action === 'hands') { refresh(); return; }
    before?.(action);
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
  refresh();
})();
