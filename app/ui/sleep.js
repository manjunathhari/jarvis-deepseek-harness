// Spoken sleep and wake (docs/voice-sleep.md): which words put Dan to sleep, how long for,
// and the lines he says. voice.js (shared by the PC orb and the phone) acts on them; this file
// holds the rules, so they can be tested without a browser.
//
// Sleep lives on the device: while asleep the microphone is closed, no sound is sent and no
// turn opens. The microphone button wakes him at once, with or without a network. A plain
// "sleep" lasts until woken or the app restarts (sleep is never saved: a restart comes back
// awake); "sleep for ten minutes" ends by itself.
//
// Only a whole sentence that is just the command counts ("sleep", "go to sleep", "mute",
// "stop listening", with "Dan", "please", "now" or "for <time>" around it). "I couldn't sleep
// last night" is an ordinary sentence and goes to Dan as usual.
(function (root) {
  const MAX_MINUTES = 720;   // 12 hours; the gate refuses more
  const LINES = { sleep: 'Going to sleep. Tap the microphone to wake me.', wake: "I'm listening." };

  const NUMBERS = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
    nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ninety: 90, couple: 2, few: 3,
  };

  // The words as speech recognition writes them: lower case, letters, digits and spaces.
  function clean(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // "ten", "10", "twenty five", "a couple of" -> a number; undefined when it is not one.
  function amount(words) {
    const w = words.filter((x) => x !== 'of');
    if (w.length === 0) return undefined;
    if (w.length === 1 && /^\d{1,4}$/.test(w[0])) return Number(w[0]);
    if (w.length === 1 && w[0] in NUMBERS) return NUMBERS[w[0]];
    if (w.length === 2 && w[0] === 'a' && (w[1] === 'couple' || w[1] === 'few')) return NUMBERS[w[1]];
    if (w.length === 2 && w[0] in NUMBERS && w[1] in NUMBERS && NUMBERS[w[0]] >= 20 && NUMBERS[w[1]] < 10) return NUMBERS[w[0]] + NUMBERS[w[1]];
    return undefined;
  }

  // "ten minutes", "an hour", "half an hour", "2 hours", "an hour and a half" -> minutes.
  function duration(text) {
    const t = clean(text);
    if (t === 'half an hour' || t === 'half hour' || t === 'a half hour') return 30;
    if (t === 'an hour and a half' || t === 'one and a half hours' || t === 'one hour and a half' || t === 'an hour and half') return 90;
    if (t === 'a minute') return 1;
    const m = /^(.+?) (minutes?|mins?|hours?|hrs?)$/.exec(t);
    if (!m) return undefined;
    const n = amount(m[1].split(' '));
    if (n === undefined || n <= 0) return undefined;
    const minutes = /^h/.test(m[2]) ? n * 60 : n;
    return minutes >= 1 && minutes <= MAX_MINUTES ? minutes : undefined;
  }

  const SLEEP_CORE = /^(?:go to sleep|go back to sleep|sleep|mute|mute yourself|stop listening|go quiet|go to sleep mode|sleep mode)$/;

  // What a heard sentence asks for: { action: 'sleep', minutes? } or null for anything else.
  function parse(text) {
    let t = clean(text);
    if (!t || t.split(' ').length > 12) return null;
    // Polite and addressed forms: "Dan, go to sleep please", "okay Dan sleep now".
    t = t.replace(/^(?:(?:ok|okay|alright|right|hey|now)\s+)*/, '');
    t = t.replace(/^(?:dan|jarvis)\s+/, '').replace(/\s+(?:dan|jarvis)$/, '');
    t = t.replace(/^(?:please|can you|could you|you can|time to)\s+/, '').replace(/\s+(?:please|now|then|thanks|thank you)$/, '');
    t = t.replace(/\s+(?:dan|jarvis)$/, '');
    let minutes;
    const f = /^(.+?) for (.+)$/.exec(t);
    if (f) {
      minutes = duration(f[2]);
      if (minutes === undefined) return null;   // "sleep for a bit": not a time he can keep; Dan hears it instead
      t = f[1];
    }
    t = t.replace(/\s+(?:please|now)$/, '');
    if (!SLEEP_CORE.test(t)) return null;
    return minutes === undefined ? { action: 'sleep' } : { action: 'sleep', minutes };
  }

  // The line under the orb while asleep, e.g. "Asleep since 19:20 (until 19:30). Tap the mic to wake me."
  function asleepText(state, fmt, { phrase = false } = {}) {
    if (!state) return '';
    const until = state.until ? ` until ${fmt(state.until)}` : '';
    const how = phrase ? 'Say "wake up Dan" or tap the mic.' : 'Tap the mic to wake me.';
    return `Asleep since ${fmt(state.since)}${until}. ${how}`;
  }

  // Minutes from Dan's voice.listen frame, checked again here.
  function minutesOf(v) {
    return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_MINUTES ? v : undefined;
  }

  root.DanSleep = Object.freeze({ parse, duration, asleepText, minutesOf, LINES, MAX_MINUTES });
})(typeof window !== 'undefined' ? window : globalThis);
