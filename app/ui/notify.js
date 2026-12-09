// Notifications for the phone (docs/notifications.md): the relay sends a 'notify' frame when
// something is worth a buzz — an approval card waiting, Alfred needing a decision, Jeeves's
// brief, a helper with a result, a new fatal error — and this turns it into a real Android
// notification through the app's bridge (DanNotifications.kt).
//
// The relay does the choosing: dedupe, quiet hours and the queue all live on the server. This
// page acknowledges a frame (notify_ack) only once Android has it, or its card is already on the
// screen; anything else (a page still loading, notifications not allowed, an older app) is left
// unacknowledged and the relay sends it again later. On the PC there is no bridge: nothing here.
(() => {
  const { listen } = window.__TAURI__.event;
  const { invoke } = window.__TAURI__.core;
  /** The Android side, when this is the phone app (an older app may not have it). */
  function bridge() {
    const android = window.DanAndroid;
    return android && typeof android.showNotification === 'function' ? android : undefined;
  }
  const ack = (id) => invoke('notify_ack', { id }).catch(() => {});
  listen('jarvis-frame', ({ payload: frame }) => {
    if (frame === null || typeof frame !== 'object') return;
    const android = bridge();
    if (android === undefined) return;
    // A card answered or expired anywhere: its "waiting for your yes" leaves the shade.
    if (frame.type === 'approval.closed') {
      if (typeof frame.approvalId === 'string' && typeof android.cancelNotification === 'function') {
        try { android.cancelNotification(`approval:${frame.approvalId}`); } catch { /* nothing to clear */ }
      }
      return;
    }
    if (frame.type !== 'notify') return;
    const id = String(frame.id ?? '');
    if (id === '') return;
    // A card that is already on the screen (the app in front) needs no buzz; it counts as told.
    if (frame.kind === 'approval' && document.visibilityState === 'visible') { void ack(id); return; }
    const lines = Array.isArray(frame.lines) ? frame.lines.filter((line) => typeof line === 'string' && line !== '') : [];
    if (typeof frame.title !== 'string' || frame.title === '' || lines.length === 0) return;
    let shown = false;
    try {
      shown = android.showNotification(JSON.stringify({
        id,
        tag: typeof frame.tag === 'string' ? frame.tag : id,
        kind: String(frame.kind ?? 'helper'),
        title: frame.title,
        lines: lines.slice(0, 10),
      })) === true;
    } catch { shown = false; }
    if (shown) void ack(id);
  });
  console.info('dan: notifications ready');
})();
