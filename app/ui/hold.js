// Dan's holding line (Jeeves J-36, docs/hold-line.md): when a spoken request makes Dan run a
// long chain of tools before he can answer, the server sends a `hold` frame and this device
// says one short line, so the user knows he is still working. The server only says when; the
// words are fixed here, never written by the model, so a line never guesses the outcome. They
// only say that work is going on, and they are not part of the chat.
//
// A line plays only while the user is waiting on a spoken request and Dan has said nothing of
// his reply, never while the user is talking or Dan is speaking, and it is cut short (like a
// filler) when his answer's sound is ready. voice.js (shared by the PC orb and the phone) plays
// it; this file holds the rules, so they can be tested without a browser.
//
// Setting, kept on each device (localStorage):
//   dan.holdLines  'on' (default) / 'off'   (Settings > While Dan thinks > During long work)
(function (root) {
  const PHRASES = ['Still on it, sir.', 'A few more steps, bear with me.', 'Still working through it.'];
  // The user spoke this recently (speech start or a partial heard): they may be talking now.
  const TALK_QUIET_MS = 1500;

  function settings(store) {
    return { on: store.getItem('dan.holdLines') !== 'off' };
  }

  /** May a holding line start now? */
  function mayPlay({ on, awaitingReply, replyTextSeen, speaking, userTalking, lastSpeechAt, now }) {
    if (!on || !awaitingReply || replyTextSeen || speaking || userTalking) return false;
    return !(Number.isFinite(lastSpeechAt) && now - lastSpeechAt < TALK_QUIET_MS);
  }

  /**
   * Which line to play for the request's n-th hold (1, 2, ...): a different one each time in a
   * request, starting at a different place each request so the first is not always the same.
   */
  function pick(n, start) {
    const k = ((start + Math.max(1, n) - 1) % PHRASES.length + PHRASES.length) % PHRASES.length;
    return k;
  }

  root.DanHold = { PHRASES, TALK_QUIET_MS, settings, mayPlay, pick };
})(typeof window !== 'undefined' ? window : globalThis);
