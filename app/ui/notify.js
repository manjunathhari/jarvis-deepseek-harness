// Notifications for the phone (docs/notifications.md): the relay sends a 'notify' frame when
// something is worth a buzz — an approval card waiting, Alfred needing a decision, Jeeves's
// brief, a helper with a result, a new fatal error — and this turns it into a real Android
// notification through the app's bridge (DanNotifications.kt).
//
// The relay does the choosing: dedupe, quiet hours and the queue all live on the server, so a
// page that was asleep while the link dropped still gets what waited. On the PC there is no
// notification shade and no bridge: the orb shows the card itself, so this does nothing there.
(() => {
  const { listen } = window.__TAURI__.event;
  /** The Android side, when this is the phone app (an older app may not have it). */
  function bridge() {
    const android = window.DanAndroid;
    return android && typeof android.showNotification === 'function' ? android : undefined;
  }
  listen('jarvis-frame', ({ payload: frame }) => {
    if (frame === null || typeof frame !== 'object' || frame.type !== 'notify') return;
    const android = bridge();
    if (android === undefined) return;
    // A card that is already on the screen (the app in front) needs no buzz.
    if (frame.kind === 'approval' && document.visibilityState === 'visible') return;
    const lines = Array.isArray(frame.lines) ? frame.lines.filter((line) => typeof line === 'string' && line !== '') : [];
    if (typeof frame.title !== 'string' || frame.title === '' || lines.length === 0) return;
    try {
      android.showNotification(JSON.stringify({
        id: String(frame.id ?? ''),
        kind: String(frame.kind ?? 'helper'),
        title: frame.title,
        lines: lines.slice(0, 10),
      }));
    } catch { /* an older app: nothing to do, the card is still in the app */ }
  });
  console.info('dan: notifications ready');
})();
