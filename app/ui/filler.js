// What plays while Dan thinks (Settings > While Dan thinks): the waiting tone (wait-tone.js),
// a filler line ("One moment."), or nothing. This file holds when one may play, and which
// filler line.
//
// A filler covers a long wait after the user stops talking. It never plays when Dan's
// first words arrive in time, never starts once his reply text has begun, is cut short
// when his answer's sound is ready, and never repeats the same line twice in a row.
// voice.js (shared by the PC orb and the phone) plays them; this file holds the rules,
// so they can be tested without a browser.
//
// Settings, kept on each device (localStorage):
//   dan.waitSound    'tone' (default) / 'words' / 'off'
//   dan.fillerAfter  seconds after the user stops talking (default 1.5; 0 = never)
// (dan.fillers, the old on/off switch for the lines, is no longer read: Manj chose the
// tone as the default for every device.)
(function (root) {
  // "Certainly" and "Right" are gone: they sound like answers, not like a pause.
  const PHRASES = ['One moment.', 'Let me see.', 'Just a second.'];
  const DEFAULT_AFTER_S = 1.5;
  const CHOICES_S = [1, 1.5, 2, 3];
  const FADE_MS = 80;            // a filler cut short fades out over this long

  const MODES = ['tone', 'words', 'off'];

  function settings(store) {
    const stored = store.getItem('dan.waitSound');
    const mode = MODES.includes(stored) ? stored : 'tone';
    const raw = store.getItem('dan.fillerAfter');
    const n = raw === null || raw === '' ? DEFAULT_AFTER_S : Number(raw);
    const afterS = Number.isFinite(n) && n >= 0 ? Math.min(n, 10) : DEFAULT_AFTER_S;
    const on = mode !== 'off' && afterS > 0;
    return { on, mode: on ? mode : 'off', afterS };
  }

  /**
   * Milliseconds from now until a filler may play, or null for none.
   * `sinceStopMs` is how long ago the user stopped talking (the heard text arrives
   * after the server's end-of-turn pause, so some of the wait has already passed).
   */
  function delayMs(s, sinceStopMs) {
    if (!s.on) return null;
    return Math.max(0, Math.round(s.afterS * 1000 - Math.max(0, sinceStopMs)));
  }

  /** May a filler start now? Only while Dan has said nothing at all of this reply. */
  function mayStart({ on, awaitingReply, speaking, replyTextSeen }) {
    return !!(on && awaitingReply && !speaking && !replyTextSeen);
  }

  /**
   * Which filler to play: one of the ready ones, never `last` when another is ready.
   * Returns -1 when none is ready. `rand` is Math.random-like.
   */
  function pick(ready, last, rand = Math.random) {
    const ok = [];
    ready.forEach((r, k) => { if (r) ok.push(k); });
    if (!ok.length) return -1;
    const fresh = ok.filter((k) => k !== last);
    const from = fresh.length ? fresh : ok;
    return from[Math.min(from.length - 1, Math.floor(rand() * from.length))];
  }

  root.DanFiller = { PHRASES, MODES, DEFAULT_AFTER_S, CHOICES_S, FADE_MS, settings, delayMs, mayStart, pick };
})(typeof window !== 'undefined' ? window : globalThis);
