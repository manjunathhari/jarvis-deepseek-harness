// Keeping Dan running with the screen off (Android phone only).
//
// The phone app's DanService (app/android/kotlin/DanService.kt, rules in DanAwake.kt) keeps
// the app alive under a "Dan is here" notification. This page tells it what Dan is doing
// (window.DanAndroid.report) and carries out what it says (window.danNative): Stop speaking,
// Mute, Unmute, Disconnect, pause/resume for a call, duck for a short sound, rest/wake when
// idle, and "network back" (reconnect now). It also owns the Settings rows for it and the
// one-time "let Dan run in the background" prompt.
//
// Settings (this phone only, localStorage):
//   dan.keepRunning   'on' (default) / 'off': with 'off' there is no service and no notification
//   dan.idleMin       minutes with nothing happening before Dan rests (default 30)
//   dan.speakUpdates  'on' (default) / 'off': read helper/Alfred updates aloud with the screen off
//   dan.wakePhrase    'on' (default) / 'off': listen for "wake up Dan" while asleep (voice.js, DanWake.kt)
(() => {
  const native = window.DanAndroid;
  if (!native?.report) return;   // not the Android app
  const { invoke } = window.__TAURI__.core;
  const $ = (id) => document.getElementById(id);

  const keep = () => localStorage.getItem('dan.keepRunning') !== 'off';
  const idleMin = () => Number(localStorage.getItem('dan.idleMin')) || 30;

  // ── what Dan is doing, for the service ──────────────────────────────────
  let last = '';
  function report(force = false) {
    const voice = window.jarvisVoice;
    const state = window.danPhoneState?.() ?? {};
    const msg = JSON.stringify({
      keep: keep(),
      idleMin: idleMin(),
      voiceOn: !!voice?.enabled?.(),
      speaking: !!voice?.speaking?.(),
      busy: !!state.busy,
      visible: !document.hidden,
    });
    if (!force && msg === last) return;
    last = msg;
    try { native.report(msg); } catch (e) { console.warn('dan: awake report', e); }
  }
  document.addEventListener('visibilitychange', () => {
    report();
    if (!document.hidden) kick();
  });
  // A heartbeat while hidden keeps the service's view fresh (and shows in the emulator test).
  setInterval(() => { report(true); if (document.hidden) console.info('dan: awake hidden'); }, 20_000);

  function kick() {
    invoke('link_kick').catch(() => {});
    window.jarvisVoice?.reconnect?.();
  }

  // ── what the service says ────────────────────────────────────────────────
  window.danNative = (action) => {
    const voice = window.jarvisVoice;
    switch (action) {
      case 'stop': voice?.stopTurn?.(); break;
      case 'mute': voice?.setEnabled?.(false); break;
      case 'unmute': voice?.setEnabled?.(true); break;
      case 'disconnect': voice?.setEnabled?.(false); break;
      case 'pause': case 'resume': case 'duck': case 'unduck': voice?.native?.(action); break;
      case 'rest': voice?.rest?.(true); break;
      case 'wake': voice?.rest?.(false); kick(); break;
      case 'network': kick(); break;
      case 'wake-phrase': voice?.wake?.('wake-phrase'); break;
      default:
        // "network:wifi" and so on (newer service): reconnect, and tell the app which network
        // it is now on, for the error book (net.switch) and the reason of a later drop.
        if (!action.startsWith('network:')) return;
        invoke('net_changed', { kind: action.slice(8) }).catch(() => {});
        kick();
        break;
    }
    console.info(`dan: native ${action}`);
    setTimeout(() => report(), 0);
  };

  // ── Settings ─────────────────────────────────────────────────────────────
  function showBattery() {
    let ok = true;
    try { ok = native.batteryExempt(); } catch { /* older app */ }
    $('battery-ok').hidden = !ok;
    $('battery-allow').hidden = ok;
    return ok;
  }
  function showSettings() {
    $('keep-running').checked = keep();
    $('idle-min').value = String(idleMin());
    $('speak-updates').checked = localStorage.getItem('dan.speakUpdates') !== 'off';
    $('awake-more').hidden = !keep();
    showBattery();
    showWakePhrase();
  }
  // What the wake phrase listener has cost on this phone so far (DanWake.kt measures its own thread).
  function showWakePhrase() {
    const box = $('wake-phrase');
    if (!box) return;
    const has = typeof native.wakeListen === 'function';
    box.disabled = !has;
    box.checked = has && localStorage.getItem('dan.wakePhrase') !== 'off';
    let line = has ? '' : 'This version of the app has no wake phrase listener.';
    try {
      const st = has ? JSON.parse(native.wakeStats()) : null;
      if (st) {
        const parts = [];
        if (st.on) parts.push('Listening now.');
        if (st.audioMin > 0 && st.cpuPct != null) parts.push(`So far: ${st.audioMin} min listened, ${st.cpuPct}% of one core while listening, heard ${st.heard} time${st.heard === 1 ? '' : 's'}.`);
        if (st.error) parts.push(`Last problem: ${st.error}.`);
        line = parts.join(' ');
      }
    } catch { /* older app */ }
    $('wake-phrase-cost').textContent = line;
  }
  $('awake-settings').hidden = false;
  $('keep-running').addEventListener('change', () => {
    localStorage.setItem('dan.keepRunning', $('keep-running').checked ? 'on' : 'off');
    showSettings();
    report();
    if (keep()) askOnce(true);
  });
  $('idle-min').addEventListener('change', () => { localStorage.setItem('dan.idleMin', $('idle-min').value); report(); });
  $('wake-phrase')?.addEventListener('change', () => {
    localStorage.setItem('dan.wakePhrase', $('wake-phrase').checked ? 'on' : 'off');
    // Already asleep: start or stop listening now.
    window.jarvisVoice?.phraseSettingChanged?.();
    showWakePhrase();
  });
  $('speak-updates').addEventListener('change', () => localStorage.setItem('dan.speakUpdates', $('speak-updates').checked ? 'on' : 'off'));
  $('battery-allow').addEventListener('click', () => native.askBatteryExemption());
  $('battery-phone').addEventListener('click', () => native.openAppSettings());
  $('gear').addEventListener('click', showSettings);

  // ── the one-time prompt ──────────────────────────────────────────────────
  // Android (and Oppo's battery manager on top of it) may stop Dan in the background to save
  // battery. Ask once, in plain words; Settings keeps the button for later.
  function askOnce(force = false) {
    if (!keep() || showBattery()) return;
    if (!force && localStorage.getItem('dan.askedBattery')) return;
    localStorage.setItem('dan.askedBattery', '1');
    $('battery-ask').hidden = false;
  }
  $('battery-ask-yes').addEventListener('click', () => { $('battery-ask').hidden = true; native.askBatteryExemption(); });
  $('battery-ask-no').addEventListener('click', () => { $('battery-ask').hidden = true; });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('setup').hidden) showBattery(); });

  window.danAwake = Object.freeze({ report });
  report(true);
  setTimeout(() => askOnce(), 4000);
})();
