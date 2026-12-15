// The voice layer: Jarvis listens and George answers out loud.
//
// The microphone and the speaker both live in this page, so the web view's echo
// cancellation hears George and keeps his voice out of the microphone. Hearing
// (streaming speech recognition) and George's voice (Kokoro) run on the server;
// Rust carries the audio over the voice link (`voice_*` commands). This file
// drives the orb only through window.jarvisOrb (see orb.js).
//
// The rules for cutting a reply into pieces, the short first piece and the
// filler come from web-assistant's widget.js, which is why that orb feels fast.
(() => {
  const { invoke, Channel } = window.__TAURI__.core;
  const orb = window.jarvisOrb;
  const $ = (id) => document.getElementById(id);

  // ── tuning ───────────────────────────────────────────────────────────────
  const Filler = window.DanFiller;   // filler.js: when a filler may play, and which one
  const Tone = window.DanTone;       // wait-tone.js: the waiting tone
  const Sleep = window.DanSleep;     // sleep.js: the sleep words, timed sleep, Dan's two lines
  // From the user's last word to the heard text arriving: the quiet the server waited
  // (heard.final ms.quiet: 800 ms, or 1.6 s after a word like "and") plus the link's lag.
  const HEARD_LAG_MS = 150;
  const QUIET_GUESS_MS = 800;     // an older server that does not say
  const DUCK = 0.3;               // George's volume while someone talks over him
  // Piece sizes grow: a short first piece so George starts at once, then each one a little
  // longer, so the next piece is made while this one plays (web-assistant widget.js).
  const PIECE_WORDS = [6, 9, 13, 18, 24, 32];
  const FIRST_PIECE_MAX = 8;      // a first sentence longer than this is cut at a comma (Kokoro on the VPS makes ~35 chars/s)
  const FILLERS = Filler.PHRASES;
  const Hold = window.DanHold;       // hold.js: Dan's holding line during long work (docs/hold-line.md)
  const STOP_WORDS = /^(stop|wait|cancel|hold on|pause|quiet|enough|shut up)$/;
  // Said while George talks, these mean "go on", not a new request (dsh-voice-mode's
  // backchannelYield idea): George dips, then carries on.
  const BACKCHANNEL = /^(yes|yeah|yep|ok|okay|right|sure|mm ?hmm|uh ?huh|i see|got it|alright|all right)$/;

  // ── state ────────────────────────────────────────────────────────────────
  let enabled = localStorage.getItem('jarvis.voice') === 'on';
  let linked = false;           // the voice link is open
  let linking = false;
  let retryMs = 2000, retryTimer = null;
  let micCtx = null, micStream = null, micNode = null;
  let outCtx = null, outGain = null, outMeter = null, meterBuf = null;
  let micLevel = 0;             // loudness of the last mic frame, 0..1 (drives the voice line)
  let ready = null;             // the server's ready frame
  let turn = null;              // { requestId, text, sentChars, pieces, ended, fence }
  let pieceSeq = 0;
  const pending = new Map();    // piece id -> { chunks: [] } while it arrives
  const fillerBufs = [];        // decoded filler AudioBuffers
  let fillerTimer = null, fillerLast = -1;
  const holdBufs = [];          // decoded holding lines (hold.js PHRASES), made once while idle
  let holdStart = 0;            // where this request's holding lines start in the list
  let holdWanted = null;        // { k, requestId }: a line asked for on the spot, played when it arrives
  let holdDeferred = null;      // { n, requestId }: a line due while the tone plays, said when the tone gives up
  let userTalking = false;      // the server heard speech start and no end yet
  let lastSpeechAt = NaN;       // Date.now() of the last speech start or partial heard
  let tone = null;              // the waiting tone while it plays ({ stop(fadeMs) })
  let awaitingReply = false;    // the user asked by voice and George has not spoken yet
  let replyTextSeen = false;    // this reply's first words have arrived: no filler may start now
  let playing = new Set();      // AudioBufferSourceNodes scheduled
  let playEnd = 0;              // outCtx time the last scheduled piece ends
  let spokenRecently = [];      // words George said lately (own-voice guard)
  let heardEl = null;
  let aecOn = true;             // the web view's echo cancellation is working on the mic
  let roomAt = 0;               // when the morning review last read a line here
  let nativePaused = false;     // the phone paused Dan for a call (DanService audio focus)
  let resting = false;          // the phone let Dan rest (screen off, idle): mic closed for now
  // Asleep on request ("sleep", "mute", "stop listening", or Dan's voice_listen): the mic is
  // closed, no sound is sent and no turn opens until the mic button (or Dan) wakes him, or a
  // timed sleep ends. Never saved: an app restart always comes back awake (docs/voice-sleep.md).
  let asleep = null;            // { since, until?, timer } while asleep
  let awakeSince = Date.now();
  const lineBufs = {};          // Dan's own sleep and wake lines, made once and kept, so waking needs no network

  // ── small helpers ────────────────────────────────────────────────────────
  const words = (t) => t.split(/\s+/).filter(Boolean);
  const norm = (t) => t.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
  function showHeard(text, cls = '') {
    if (!heardEl) return;
    heardEl.textContent = text;
    heardEl.className = 'heard' + (cls ? ' ' + cls : '');
  }
  function control(frame) { if (linked) invoke('voice_control', { frame }).catch(() => {}); }
  function setButtons() {
    for (const b of document.querySelectorAll('.mic, .chat-mic')) {
      b.classList.toggle('on', enabled && !asleep);
      b.classList.toggle('asleep', !!asleep);
      b.setAttribute('aria-pressed', String(enabled && !asleep));
      b.title = asleep ? 'Dan is asleep: tap to wake him'
        : enabled ? 'Voice on: Jarvis is listening (Ctrl+Shift+Space turns it off)' : 'Talk to Jarvis (Ctrl+Shift+Space)';
    }
    document.body.classList.toggle('dan-asleep', !!asleep);
  }
  function isSpeaking() { return playing.size > 0; }
  function refreshState() {
    if (!enabled) return orb.setVoiceState(null);
    if (isSpeaking()) return orb.setVoiceState('speaking');
    if (asleep) return orb.setVoiceState('asleep');
    if (turn && !turn.ended) return orb.setVoiceState(null);   // thinking: the orb shows it
    orb.setVoiceState(linked ? 'listening' : null);
  }

  // ── the link ─────────────────────────────────────────────────────────────
  async function connect() {
    if (!enabled || linked || linking) return;
    linking = true;
    const channel = new Channel();
    channel.onmessage = onMessage;
    try {
      await invoke('voice_start', { onEvent: channel });
      linked = true;
      retryMs = 2000;
      showHeard('');
      showSleep();
      ptt.open = false;
      // Asleep: the link stays up (for Dan's voice) but the server is told not to listen.
      control({ type: 'listen', on: !asleep });   // push-to-talk opens the gate once ready says it may
    } catch (error) {
      showHeard(String(error), 'error');
      scheduleRetry();
    } finally {
      linking = false;
      refreshState();
    }
  }
  function scheduleRetry() {
    if (!enabled || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }

  function onMessage(message) {
    if (message instanceof ArrayBuffer) return onAudio(message);
    const f = typeof message === 'string' ? JSON.parse(message) : message;
    switch (f.type) {
      case 'ready':
        ready = f;
        if (ptt.held) openGate(true);
        if (!f.hearing) showHeard('I can speak, but my hearing is off on the server.', 'error');
        prepareFillers();
        prepareLinesSoon();
        break;
      case 'speech.start':
        check.speech++;
        userTalking = true; lastSpeechAt = Date.now();
        if (isSpeaking()) duck(true);
        stopTone(300);            // the user is talking again: the room should be quiet
        showHeard('…');
        break;
      case 'heard.partial':
        check.speech++;
        lastSpeechAt = Date.now();
        showHeard(f.text);
        if (isSpeaking() && STOP_WORDS.test(norm(f.text).join(' '))) { hush(); orb.stop(); showHeard('Stopped.'); }
        break;
      case 'heard.none':
        userTalking = false;
        duck(false);
        showHeard('');
        break;
      case 'heard.final':
        userTalking = false;
        if (asleep) { showSleep(); break; }   // a turn that was already open as he fell asleep: dropped
        onHeard(f.text, f.ms);
        if (ptt.releasedAt) endPtt();
        break;
      case 'audio.start':
        pending.set(f.id, { chunks: [], rate: f.rate });
        currentPiece = f.id;
        break;
      case 'audio.end': {
        const p = pending.get(f.id);
        pending.delete(f.id);
        if (currentPiece === f.id) currentPiece = null;
        if (p) onPiece(f.id, p);
        break;
      }
      case 'audio.none':
        pending.delete(f.id);
        if (turn && f.id.startsWith(turn.prefix)) { turn.got++; roomDone(); }
        break;
      case 'error':
        if (f.code === 'VOICE_OFFLINE') showHeard('My voice is offline on the server. Retrying…', 'error');
        else { console.warn('voice:', f.code, f.message); check.serverError = `${f.code}: ${f.message}`; showHeard(`Voice: ${f.message}`, 'error'); }
        break;
      case 'closed':
        linked = false;
        ready = null;
        pending.clear();
        refreshState();
        if (enabled) { showHeard('Voice link lost. Reconnecting…', 'error'); scheduleRetry(); }
        break;
    }
  }
  let currentPiece = null;
  function onAudio(buffer) {
    const p = currentPiece && pending.get(currentPiece);
    if (p) p.chunks.push(buffer);
  }

  // ── hearing ──────────────────────────────────────────────────────────────
  function isOwnVoice(text) {
    const heard = norm(text);
    if (heard.length < 2 || !spokenRecently.length) return false;
    const said = new Set(spokenRecently);
    return heard.filter((w) => said.has(w)).length / heard.length >= 0.8;
  }

  function onHeard(text, ms) {
    duck(false);
    const cleaned = norm(text).join(' ');
    const sleepAsk = SLEEP_HERE ? Sleep.parse(text) : null;
    if (sleepAsk && !(isSpeaking() && isOwnVoice(text))) {
      // Caught here, on the device, so it takes effect at once and asks nothing of the brain.
      goToSleep({ minutes: sleepAsk.minutes, by: 'phrase', say: true });
      return;
    }
    if (STOP_WORDS.test(cleaned)) {
      hush(); orb.stop(); showHeard('Stopped.');
      // During the morning review, "stop" or "wait" also goes to the server, which stops
      // or pauses the review (otherwise it would read the next line).
      if (Date.now() - roomAt < 60_000) orb.say(text, { via: 'voice' });
      return;
    }
    if (isSpeaking() && isOwnVoice(text)) { showHeard(''); return; }   // George heard himself
    if (isSpeaking() && BACKCHANNEL.test(cleaned)) { showHeard(''); return; }
    if (isSpeaking() && !aecOn) { showHeard(''); return; }   // no echo cancellation: only stop words and Esc interrupt
    hush();                     // talked over: drop what George was saying
    showHeard('');
    const heardAt = performance.now();
    awaitingReply = true;
    replyTextSeen = false;
    orb.say(text, { via: 'voice' });
    // The tone or a filler covers a long wait only (Settings > While Dan thinks, filler.js).
    // The user stopped talking the server's quiet (plus the link's lag) before the text came.
    clearTimeout(fillerTimer);
    const quiet = Number.isFinite(ms?.quiet) ? ms.quiet : QUIET_GUESS_MS;
    const wait = Filler.delayMs(Filler.settings(localStorage), quiet + HEARD_LAG_MS + (performance.now() - heardAt));
    if (wait !== null) fillerTimer = setTimeout(playFiller, wait);
  }

  // ── microphone ───────────────────────────────────────────────────────────
  let micFailed = false;
  // A small health check, shown under the orb when sound goes in but nothing is heard.
  const check = { sent: 0, refused: 0, lastError: '', serverError: '', speech: 0, loudSince: 0, speechAtLoud: 0 };
  window.danVoiceCheck = () => ({ ...check, linked, enabled, rate: micCtx?.sampleRate, state: micCtx?.state, aec: aecOn });
  document.addEventListener('pointerdown', () => { if (micCtx && micCtx.state === 'suspended') micCtx.resume().catch(() => {}); }, true);
  let micGen = 0;               // counts stopMic calls: a start that a stop overtook gives up
  async function startMic() {
    if (micStream) return true;
    const gen = micGen;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      // Closed again while Android asked for the mic (asleep, resting): never leave it open.
      if (gen !== micGen) { stream.getTracks().forEach((t) => t.stop()); return false; }
      micStream = stream;
    } catch (error) {
      showHeard(error.name === 'NotAllowedError' ? 'Microphone access was refused. Allow it to talk to Jarvis.' : 'No microphone found.', 'error');
      return false;
    }
    // Without echo cancellation George would hear himself through the speakers and
    // interrupt himself; then only "stop", Esc or a click interrupts him (dsh-voice-mode does
    // the same check).
    aecOn = micStream.getAudioTracks()[0]?.getSettings().echoCancellation === true;
    if (!aecOn) console.warn('voice: echo cancellation is off; talk-over limited to stop words');
    const ctx = micCtx = new AudioContext({ sampleRate: 16000 });
    // A context made without a fresh tap (voice back on at start-up) can begin suspended,
    // which would leave the microphone silent: wake it now and on the next tap.
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    // The mic may be closed again while the worklet loads (Dan put to sleep, the screen off):
    // then this start is over, and a later one opens it afresh.
    try { await ctx.audioWorklet.addModule('mic-worklet.js'); } catch (error) { if (micCtx !== ctx) return false; throw error; }
    if (micCtx !== ctx) return false;
    micNode = new AudioWorkletNode(ctx, 'mic-capture');
    micNode.port.onmessage = ({ data }) => {
      micLevel = rms16(data);
      watchHearing();
      if (linked && !asleep) invoke('voice_audio', new Uint8Array(data)).then(() => { check.sent++; }, (error) => {
        check.refused++; check.lastError = String(error);
        if (!micFailed) { micFailed = true; console.warn('voice: microphone audio refused:', error); showHeard(`Microphone audio not sent: ${error}`, 'error'); }
      });
    };
    ctx.createMediaStreamSource(micStream).connect(micNode);
    return true;
  }
  function stopMic() {
    micGen++;
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    if (micCtx) micCtx.close().catch(() => {});
    micStream = micCtx = micNode = null;
  }

  // ── sound level for the voice line ───────────────────────────────────────
  // Loud for 4 s with no "speech started" from the server: say what the app sees.
  function watchHearing() {
    const now = performance.now();
    if (!enabled || isSpeaking() || micLevel < 0.12) { if (micLevel < 0.05 && now > check.loudSince) check.loudSince = 0; return; }
    if (!check.loudSince) { check.loudSince = now; check.speechAtLoud = check.speech; return; }
    if (now - check.loudSince > 4000 && check.speech === check.speechAtLoud) {
      check.loudSince = now + 6000;   // at most every 10 s
      showHeard(`I hear sound but the server hears nothing. Check: link ${linked ? 'up' : 'down'}, sent ${check.sent}, refused ${check.refused}, mic ${micCtx?.sampleRate} Hz ${micCtx?.state}${check.lastError ? `, error: ${check.lastError}` : ''}${check.serverError ? `, server: ${check.serverError}` : ''}`, 'error');
    }
  }
  function rms16(buffer) {
    const a = new Int16Array(buffer);
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * a[i];
    return Math.min(1, Math.sqrt(sum / a.length) / 32768 * 6);
  }
  function levelNow() {
    if (isSpeaking() && outMeter) {
      outMeter.getFloatTimeDomainData(meterBuf);
      let sum = 0;
      for (let i = 0; i < meterBuf.length; i++) sum += meterBuf[i] * meterBuf[i];
      return Math.min(1, Math.sqrt(sum / meterBuf.length) * 5);
    }
    return micStream ? micLevel : null;
  }

  // ── speaking ─────────────────────────────────────────────────────────────
  function out() {
    if (!outCtx) {
      outCtx = new AudioContext();
      outGain = outCtx.createGain();
      outGain.connect(outCtx.destination);
      Tone.preload(outCtx);       // the waiting tone's sound file, ready before the first wait
      // A meter on George's voice for the voice line under the orb.
      outMeter = outCtx.createAnalyser();
      outMeter.fftSize = 512;
      meterBuf = new Float32Array(outMeter.fftSize);
      outGain.connect(outMeter);
      // A suspended context would leave the last pieces silent: wake it whenever it stops
      // while George still has something to say.
      // (Not while the phone has paused him for a call.)
      outCtx.addEventListener('statechange', () => { if (outCtx.state === 'suspended' && playing.size && !nativePaused) outCtx.resume(); });
    }
    if (outCtx.state !== 'running' && !nativePaused) outCtx.resume();
    return outCtx;
  }
  function toBuffer(chunks, rate) {
    const total = chunks.reduce((n, c) => n + c.byteLength, 0) >> 1;
    const ctx = out();
    const buf = ctx.createBuffer(1, Math.max(1, total), rate);
    const data = buf.getChannelData(0);
    let at = 0;
    for (const c of chunks) {
      const s = new Int16Array(c, 0, c.byteLength >> 1);
      for (let i = 0; i < s.length; i++) data[at++] = s[i] / 32768;
    }
    return buf;
  }
  function schedule(buf, { filler = false, which = -1 } = {}) {
    const ctx = out();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (filler) {
      // Its own volume, so it can fade out alone when the answer is ready (cutFillers).
      src.fade = ctx.createGain();
      src.connect(src.fade);
      src.fade.connect(outGain);
    } else {
      src.connect(outGain);
    }
    const at = Math.max(ctx.currentTime + 0.02, playEnd);
    playEnd = at + buf.duration;
    src.endAt = playEnd;
    src.filler = filler;
    src.which = which;
    playing.add(src);
    src.onended = () => { playing.delete(src); refreshState(); if (!filler) roomDone(); };
    src.start(at);
    refreshState();
  }
  function onPiece(id, p) {
    const buf = toBuffer(p.chunks, p.rate || 24000);
    const filler = /^filler-(\d+)$/.exec(id);
    if (filler) { fillerBufs[Number(filler[1])] = buf; return; }
    const hold = /^hold-(\d+)(-now)?$/.exec(id);
    if (hold) {
      const k = Number(hold[1]);
      holdBufs[k] = buf;
      // Asked for because it was needed now: play it if the request still waits in silence.
      if (hold[2] && holdWanted && holdWanted.k === k && turn && turn.requestId === holdWanted.requestId) { holdWanted = null; playHoldBuf(k); }
      return;
    }
    const line = /^line-(sleep|wake)(-now)?$/.exec(id);
    if (line) {
      lineBufs[line[1]] = buf;
      // Asked for because it was needed now (not made yet): play it, if it still fits the state.
      if (line[2] && (line[1] === 'sleep') === !!asleep) playLine(line[1]);
      return;
    }
    if (!turn || !id.startsWith(turn.prefix)) return;   // an old turn's piece
    clearTimeout(fillerTimer);
    awaitingReply = false;
    cutFillers();
    stopTone();                 // fades out slowly while Dan's first words begin
    schedule(buf);
    turn.got++;
    roomDone();
  }
  // Dan's two sleep lines, made once per run while the link is up and kept on the device.
  // Only when the voice service is idle (it makes one piece at a time): asked for at once they
  // would queue ahead of the first reply and delay Dan's first word. Until they are made, a
  // sleep asks for its line on the spot, and a wake with no network has no line.
  const LINES_AFTER_MS = window.__danLinesAfterMs ?? 20_000;
  let linesTimer = null;
  function prepareLinesSoon() {
    clearTimeout(linesTimer);
    linesTimer = setTimeout(() => {
      linesTimer = null;
      if (!linked) return;
      if ((turn && !turn.ended) || isSpeaking() || awaitingReply || pending.size) { prepareLinesSoon(); return; }
      for (const kind of ['sleep', 'wake']) if (!lineBufs[kind]) control({ type: 'speak', id: `line-${kind}`, text: Sleep.LINES[kind] });
      Hold.PHRASES.forEach((text, k) => { if (!holdBufs[k]) control({ type: 'speak', id: `hold-${k}`, text }); });
    }, LINES_AFTER_MS);
  }
  function playLine(kind) {
    const buf = lineBufs[kind];
    if (!buf) { if (linked) control({ type: 'speak', id: `line-${kind}-now`, text: Sleep.LINES[kind] }); return; }
    spokenRecently = spokenRecently.concat(norm(Sleep.LINES[kind])).slice(-80);
    schedule(buf);
  }
  // A holding line (hold.js): the server says one is due; it plays only if the user still waits
  // in silence on a spoken request. Cut short like a filler when the answer's sound is ready.
  function holdAllowed() {
    return Hold.mayPlay({ on: enabled && Hold.settings(localStorage).on, awaitingReply, replyTextSeen, speaking: isSpeaking(), userTalking, lastSpeechAt, now: Date.now() });
  }
  // The waiting tune comes first: while it plays, a due line waits and is said only if the
  // tune gives up (Tone.MAX_S) with the request still silent.
  function playHold(n) {
    if (!holdAllowed()) return;
    if (tone && !tone.stopped) { holdDeferred = { n, requestId: turn.requestId }; return; }
    const k = Hold.pick(n, holdStart);
    if (!holdBufs[k]) { if (linked) { holdWanted = { k, requestId: turn.requestId }; control({ type: 'speak', id: `hold-${k}-now`, text: Hold.PHRASES[k] }); } return; }
    playHoldBuf(k);
  }
  function playHoldBuf(k) {
    if (!holdAllowed() || !holdBufs[k] || (tone && !tone.stopped)) return;
    spokenRecently = spokenRecently.concat(norm(Hold.PHRASES[k])).slice(-80);
    schedule(holdBufs[k], { filler: true });
  }
  function prepareFillers() {
    FILLERS.forEach((text, k) => { if (!fillerBufs[k]) control({ type: 'speak', id: `filler-${k}`, text }); });
  }
  function playFiller() {
    if (!Filler.mayStart({ on: enabled, awaitingReply, speaking: isSpeaking(), replyTextSeen })) return;
    const { mode } = Filler.settings(localStorage);
    if (mode === 'tone') { if (!tone) tone = Tone.start(out(), outGain, Tone.volume(localStorage), toneGaveUp); return; }
    if (mode !== 'words') return;
    const k = Filler.pick(FILLERS.map((_, i) => !!fillerBufs[i]), fillerLast);
    if (k < 0) return;
    fillerLast = k;
    schedule(fillerBufs[k], { filler: true, which: k });
  }
  // Dan's answer is ready: a filler still playing fades out at once, and the answer
  // starts where the filler stopped instead of waiting for it to finish.
  function cutFillers() {
    if (!outCtx) return;
    const t = outCtx.currentTime;
    const end = t + Filler.FADE_MS / 1000;
    let cut = false;
    for (const src of playing) {
      if (!src.filler) continue;
      cut = true;
      src.fade.gain.setValueAtTime(src.fade.gain.value, t);
      src.fade.gain.linearRampToValueAtTime(0, end);
      try { src.stop(end); } catch (e) { /* already ended */ }
      src.endAt = Math.min(src.endAt, end);
    }
    if (!cut) return;
    playEnd = Math.max(t, ...[...playing].map((src) => src.endAt));
  }
  // The tone stopped by itself on a long wait: a holding line that waited for it is said now.
  function toneGaveUp() {
    const d = holdDeferred;
    holdDeferred = null;
    if (d && turn && turn.requestId === d.requestId) playHold(d.n);
  }
  // The waiting tone fades out (Dan's voice is starting, or the wait is over).
  function stopTone(fadeMs) {
    if (!tone) return;
    tone.stop(fadeMs);
    tone = null;
  }
  function duck(on) {
    if (!outGain) return;
    const t = outCtx.currentTime;
    outGain.gain.cancelScheduledValues(t);
    outGain.gain.setTargetAtTime(on ? DUCK : 1, t, on ? 0.03 : 0.08);
  }
  // Stop George now and drop anything still being made.
  function hush() {
    clearTimeout(fillerTimer);
    awaitingReply = false;
    stopTone(150);
    control({ type: 'hush' });
    for (const src of playing) { try { src.onended = null; src.stop(); } catch (e) { /* already ended */ } }
    playing.clear();
    playEnd = 0;
    pending.clear();
    currentPiece = null;
    if (turn) turn.prefix = `x${Math.random()}`;   // late pieces of this turn are ignored
    duck(false);
    if (nativePaused) { nativePaused = false; outCtx?.resume().catch(() => {}); }
    refreshState();
  }

  // ── cutting a streamed reply into pieces ─────────────────────────────────
  const CLAUSE_END = /[,;:—–]["'”’)\]]*$/;
  const SENTENCE = /[^.!?\n]+(?:[.!?]+["'”’)\]]*(?=\s)|\n+)/g;

  // Text that is ready to speak: code blocks dropped, and nothing after an unclosed ``` fence.
  function speakableSoFar(text) {
    const parts = text.split('```');
    const closed = parts.length % 2 === 1 ? parts : parts.slice(0, -1);
    return closed.filter((_, i) => i % 2 === 0).join(' ');
  }
  function cutAt(w, max) {
    let i;
    for (i = Math.min(max, w.length - 3) - 1; i >= 2; i--) if (CLAUSE_END.test(w[i])) return i + 1;
    for (i = max; i < Math.min(max + 6, w.length - 3); i++) if (CLAUSE_END.test(w[i])) return i + 1;
    return Math.min(max, w.length);
  }
  // Whole sentences (and lines) not yet spoken; with `final`, the tail too.
  function takeSentences(final) {
    const text = speakableSoFar(turn.text);
    const fresh = text.slice(turn.sentChars);
    const out = [];
    let used = 0, m;
    SENTENCE.lastIndex = 0;
    while ((m = SENTENCE.exec(fresh)) !== null) { out.push(m[0]); used = SENTENCE.lastIndex; }
    if (final && used < fresh.length) { out.push(fresh.slice(used)); used = fresh.length; }
    turn.sentChars += used;
    return out.map((s) => s.trim()).filter((s) => /[\p{L}\p{N}]/u.test(s));
  }
  function sendPiece(text) {
    const id = `${turn.prefix}${pieceSeq++}`;
    turn.pieces++;
    spokenRecently = spokenRecently.concat(norm(text)).slice(-80);
    control({ type: 'speak', id, text });
  }
  function flushPieces(final) {
    for (const sentence of takeSentences(final)) {
      let w = words(sentence);
      if (turn.pieces === 0 && !turn.carry.length && w.length > FIRST_PIECE_MAX) {
        const n = cutAt(w, PIECE_WORDS[0]);
        sendPiece(w.slice(0, n).join(' '));
        w = w.slice(n);
      }
      turn.carry = turn.carry.concat(w);
      const budget = PIECE_WORDS[Math.min(turn.pieces, PIECE_WORDS.length - 1)];
      while (turn.carry.length > budget + 4) {
        const n = cutAt(turn.carry, budget);
        sendPiece(turn.carry.slice(0, n).join(' '));
        turn.carry = turn.carry.slice(n);
      }
      // The first piece goes as soon as its sentence is complete; later ones once they fill up.
      if (turn.pieces === 0 || turn.carry.length >= budget) { sendPiece(turn.carry.join(' ')); turn.carry = []; }
    }
    if (final && turn.carry.length) { sendPiece(turn.carry.join(' ')); turn.carry = []; }
    if (!final && turn.pieces === 0) firstPieceEarly();
  }
  // A long first sentence still being written: start on its first clause (or its first
  // words) instead of waiting for the full stop.
  function firstPieceEarly() {
    const fresh = speakableSoFar(turn.text).slice(turn.sentChars);
    const ws = [...fresh.matchAll(/\S+/g)];
    if (ws.length < FIRST_PIECE_MAX) return;
    let cut = -1;
    for (let i = FIRST_PIECE_MAX - 1; i >= 2; i--) if (CLAUSE_END.test(ws[i][0])) { cut = i; break; }
    if (cut < 0 && ws.length < FIRST_PIECE_MAX + 4) return;
    if (cut < 0) cut = PIECE_WORDS[1] - 1;
    const end = ws[cut].index + ws[cut][0].length;
    sendPiece(fresh.slice(0, end).trim());
    turn.sentChars += end;
  }

  // ── the morning review: say when a line has been read out ───────────────
  // The server reads the review a line at a time (turns of origin "room") and moves on
  // when this device says the line is finished: every piece made and played.
  // Reported when the last piece's sound ends (its "ended" event calls roomDone again), not
  // on a timer: with the screen off Android slows timers down, and a call can pause the
  // sound. A timer remains only as a safety net.
  let roomTimer = null;
  function roomDone() {
    if (!turn?.room || turn.reported || !turn.ended || turn.got < turn.pieces) return;
    clearTimeout(roomTimer);
    const t = turn;
    const report = () => {
      if (t !== turn || t.reported) return;
      t.reported = true;
      clearTimeout(roomTimer);
      invoke('review_spoken', { requestId: t.requestId }).catch(() => {});
    };
    if (![...playing].some((src) => !src.filler)) { report(); return; }
    if (nativePaused) return;   // carried on (or stopped) when the call ends
    const wait = Math.max(0, (playEnd - (outCtx?.currentTime ?? 0)) * 1000);
    roomTimer = setTimeout(() => { if (![...playing].some((src) => !src.filler)) report(); else roomDone(); }, wait + 3000);
  }

  orb.onFrame((f) => {
    if (!enabled) return;
    if (f.type === 'turn.start') {
      // Settings > "Speak updates with the screen off" off: a helper's or Alfred's news
      // waits in the chat instead of being read out to a dark room.
      if (f.origin === 'helper' && document.hidden && localStorage.getItem('dan.speakUpdates') === 'off') return;
      // A new reply: stop the last one, but leave a filler (it fades out when the answer is ready).
      if ([...playing].some((src) => !src.filler)) hush();
      turn = { requestId: f.requestId, text: '', sentChars: 0, pieces: 0, got: 0, carry: [], ended: false, prefix: `t${pieceSeq++}-`, room: f.origin === 'room' };
      holdStart = Math.floor(Math.random() * Hold.PHRASES.length);
      holdWanted = null;
      holdDeferred = null;
      if (turn.room) roomAt = Date.now();
      refreshState();
    } else if (f.type === 'hold' && turn && f.requestId === turn.requestId) {
      playHold(f.n);
    } else if (f.type === 'text' && turn && f.requestId === turn.requestId) {
      // Dan's first words are here; his sound follows in about a second, so no filler now.
      if (f.delta && /\S/.test(f.delta)) { replyTextSeen = true; clearTimeout(fillerTimer); }
      turn.text += f.delta;
      flushPieces(false);
    } else if ((f.type === 'turn.end' || (f.type === 'error' && f.requestId)) && turn && f.requestId === turn.requestId) {
      if (f.type === 'turn.end' && f.status === 'completed') flushPieces(true);
      turn.ended = true;
      if (!turn.pieces) { clearTimeout(fillerTimer); awaitingReply = false; stopTone(); }
      roomDone();
      refreshState();
    }
  });

  // ── Settings > While Dan thinks (on this device; read again at every request) ──
  (function waitSettings() {
    const mode = $('wait-sound'), after = $('filler-after'), vol = $('wait-volume');
    if (!mode || !after) return;
    for (const v of Filler.CHOICES_S) after.add(new Option(`${v} s`, String(v)));
    if (vol) for (const v of Tone.VOLUME_CHOICES) vol.add(new Option(`${v}%`, String(v)));
    const show = () => {
      const s = Filler.settings(localStorage);
      mode.value = s.mode;
      after.value = String(Filler.CHOICES_S.includes(s.afterS) ? s.afterS : Filler.DEFAULT_AFTER_S);
      after.disabled = !s.on;
      if (vol) {
        const v = Tone.volume(localStorage);
        vol.value = String(Tone.VOLUME_CHOICES.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a)));
        vol.disabled = s.mode !== 'tone';
      }
    };
    mode.addEventListener('change', () => {
      localStorage.setItem('dan.waitSound', mode.value);
      if (mode.value !== 'off' && localStorage.getItem('dan.fillerAfter') === '0') localStorage.removeItem('dan.fillerAfter');
      show();
    });
    after.addEventListener('change', () => { localStorage.setItem('dan.fillerAfter', after.value); show(); });
    // A new volume plays the tone for 3 s, so it can be heard and judged.
    if (vol) vol.addEventListener('change', () => {
      localStorage.setItem('dan.waitVolume', vol.value);
      show();
      const ctx = out();
      Tone.preload(ctx).then(() => {
        stopTone(150);
        tone = Tone.start(ctx, outGain, Tone.volume(localStorage));
        const mine = tone;
        setTimeout(() => { if (tone === mine) stopTone(); }, 3000);
      });
    });
    show();
    // During long work (hold.js): Dan's holding line on or off, on this device.
    const hold = $('hold-lines');
    if (hold) {
      hold.value = Hold.settings(localStorage).on ? 'on' : 'off';
      hold.addEventListener('change', () => localStorage.setItem('dan.holdLines', hold.value));
    }
  })();

  // ── on and off ───────────────────────────────────────────────────────────
  // One change at a time: a click and the "online" event at start-up must not open two
  // microphones or two voice links.
  let changing = Promise.resolve();
  function setEnabled(on) {
    changing = changing.then(() => applyEnabled(on), () => applyEnabled(on));
    return changing;
  }
  async function applyEnabled(on) {
    if (on && enabled && linked) return;
    enabled = on;
    localStorage.setItem('jarvis.voice', on ? 'on' : 'off');
    setButtons();
    if (on) {
      out();   // inside the click, so the page may play sound
      if (!(await startMic())) { enabled = false; setButtons(); refreshState(); return; }
      connect();
      report();
    } else {
      hush();
      if (asleep) { clearTimeout(asleep.timer); asleep = null; ear(false); awakeSince = Date.now(); }
      clearTimeout(retryTimer); retryTimer = null;
      control({ type: 'listen', on: false });
      invoke('voice_stop').catch(() => {});
      linked = false;
      stopMic();
      showHeard('');
      report('voice-off');
    }
    setButtons();
    refreshState();
  }

  // The mic button lives in the middle of the voice line under the orb (orb.html).
  // Tap: hands-free on or off (or, while Dan is talking, stop him). Hold: push-to-talk,
  // listening only while held; what was said is sent when you let go.
  const ptt = { timer: null, held: false, started: false, releasedAt: 0, endTimer: null, open: false };
  // While the mic is held, any speech starts a turn, however loud the room (the server's
  // loudness bar is for hands-free listening). Only servers that say so in ready (gate)
  // know the open flag; an older gate would refuse the frame.
  function openGate(on) {
    if (!linked || !ready?.gate || ptt.open === on) return;
    ptt.open = on;
    control({ type: 'listen', on: true, open: on });
  }
  function endPtt() {
    clearTimeout(ptt.endTimer); ptt.endTimer = null;
    ptt.releasedAt = 0;
    if (!ptt.started && enabled) openGate(false);   // hands-free carries on, with the bar back
    if (ptt.started) { ptt.started = false; setEnabled(false); }
    document.body.classList.remove('ptt');
  }
  function micTap() {
    if (asleep) { wakeUp({ by: 'button', say: true }); return; }
    if (isSpeaking()) { hush(); orb.stop?.(); showHeard('Stopped.'); return; }
    setEnabled(!enabled);
  }
  function wireMicButton(b) {
    b.addEventListener('click', (event) => {
      event.stopPropagation();
      if (ptt.held) { ptt.held = false; return; }   // the end of a hold, not a tap
      micTap();
    });
    b.addEventListener('pointerdown', (event) => {
      event.stopPropagation();   // not an orb drag
      clearTimeout(ptt.timer);
      if (asleep) return;        // asleep: the tap (click) wakes him; no push-to-talk until awake
      ptt.timer = setTimeout(() => {
        ptt.timer = null; ptt.held = true;
        if (isSpeaking()) hush();
        endPtt();
        document.body.classList.add('ptt');
        showHeard('Listening while you hold…');
        if (!enabled) { ptt.started = true; setEnabled(true); } else openGate(true);
      }, 350);
    });
    const release = () => {
      if (ptt.timer) { clearTimeout(ptt.timer); ptt.timer = null; return; }
      if (!ptt.held) return;
      document.body.classList.remove('ptt');
      if (!ptt.started && !ptt.open) return;   // hands-free was already on: leave it on
      ptt.releasedAt = performance.now();
      // Wait for the end of what was said (heard.final), at most 4 s; then hands-free (if it
      // was on before) carries on with the room's loudness bar back, or the mic closes.
      ptt.endTimer = setTimeout(endPtt, 4000);
    };
    b.addEventListener('pointerup', release);
    b.addEventListener('pointercancel', release);
    b.addEventListener('contextmenu', (event) => event.preventDefault());
    b.addEventListener('dblclick', (event) => event.stopPropagation());
  }
  // The chat panel keeps its own small mic, for when the chat fills the view.
  function addChatMic(form, input) {
    const b = $('mic').cloneNode(true);
    b.removeAttribute('id');
    b.className = 'chat-mic';
    b.addEventListener('click', () => (asleep ? wakeUp({ by: 'button', say: true }) : setEnabled(!enabled)));
    form.insertBefore(b, input.nextSibling);
  }

  // Esc while George is talking silences him (before orb.js shrinks the window); clicking
  // the orb does the same.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isSpeaking()) {
      hush();
      event.stopImmediatePropagation();
    } else if (event.ctrlKey && event.shiftKey && event.code === 'Space') {
      event.preventDefault();
      if (asleep) wakeUp({ by: 'button', say: true }); else setEnabled(!enabled);
    }
  }, true);
  $('orb').addEventListener('click', () => { if (isSpeaking()) hush(); }, true);

  // Read a window aloud ("read me the report", or its 🔊 button on the phone): the text goes
  // to the voice service in pieces, like a reply. Code blocks are skipped.
  let readSeq = 0;
  async function readAloud(text) {
    if (!enabled || !linked) {
      await setEnabled(true);
      for (let i = 0; i < 40 && !linked; i++) await new Promise((r) => setTimeout(r, 150));
      if (!linked) return false;
    }
    hush();
    turn = { requestId: `read-${++readSeq}`, text: String(text).slice(0, 12000), sentChars: 0, pieces: 0, got: 0, carry: [], ended: false, prefix: `r${pieceSeq++}-` };
    flushPieces(true);
    turn.ended = true;
    refreshState();
    return true;
  }
  // Stop speaking this reply (the phone's notification): the rest of it goes to the chat only.
  function stopTurn() {
    const room = turn?.room;
    hush();
    turn = null;
    refreshState();
    // The morning review waits for each line to be spoken: ask the brain to stop it instead.
    if (room) orb.say('Stop the morning review.', { via: 'voice' });
  }
  // What the phone's DanService tells the page (app/ui/awake.js passes it on).
  function nativeAction(action) {
    if (action === 'pause') {
      nativePaused = true;
      outCtx?.suspend().catch(() => {});
    } else if (action === 'resume') {
      nativePaused = false;
      outCtx?.resume().catch(() => {});
      roomDone();
    } else if (action === 'duck' || action === 'unduck') {
      duck(action === 'duck');
    }
  }
  // Resting (screen off and idle): close the microphone; open it again on waking.
  async function rest(on) {
    if (resting === on) return;
    resting = on;
    if (!enabled) return;
    if (on) { control({ type: 'listen', on: false }); stopMic(); ear(false); }
    else if (asleep) { ear(true); /* still asleep: the page's mic stays closed until he is woken */ }
    else if (await startMic()) { control({ type: 'listen', on: true }); }
  }

  // ── sleep and wake (docs/voice-sleep.md) ─────────────────────────────────
  // Only where the phone app runs this file for now; the PC orb keeps its old behaviour.
  const SLEEP_HERE = !!document.querySelector('main.app.phone') || document.body.dataset.sleep === 'on';
  let lastBy = 'start';
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  function showSleep() { if (asleep) showHeard(Sleep.asleepText(asleep, clock, { phrase: earOn }), 'asleep'); }
  // "Wake up Dan" while asleep: a small keyword spotter on the phone itself (DanWake.kt), only
  // while asleep, the screen idle time not yet over (resting stops it) and Settings has it on.
  // The page's own microphone is closed first; the spotter's audio never leaves the phone.
  let earOn = false;
  function phraseAllowed() {
    return SLEEP_HERE && typeof window.DanAndroid?.wakeListen === 'function' && localStorage.getItem('dan.wakePhrase') !== 'off';
  }
  function ear(on) {
    const want = on && phraseAllowed() && !!asleep && enabled && !resting;
    if (!want && !earOn) return;
    let ok = false;
    try { ok = window.DanAndroid?.wakeListen?.(want) === true; } catch { ok = false; }
    earOn = want && ok;
    showSleep();
  }
  // Tell the server (for health). Needs no answer: when the link is down it is said again on reconnect.
  function report(by, requestId) {
    if (by) lastBy = by;
    invoke('voice_state', {
      asleep: !!asleep, voice: enabled ? 'on' : 'off',
      since: asleep ? asleep.since : awakeSince, until: asleep?.until ?? null,
      by: by ?? null, requestId: requestId ?? null,
    }).catch(() => {});
  }
  // say: Dan's own short line (the phrase and the button); Dan's tool replies with his own words instead.
  function goToSleep({ minutes, by, say = false, requestId } = {}) {
    if (!enabled) { report(by, requestId); return false; }   // voice off: not listening anyway
    if (asleep) clearTimeout(asleep.timer);
    const now = Date.now();
    const m = Sleep.minutesOf(minutes);
    asleep = { since: asleep?.since ?? now, ...(m ? { until: now + m * 60_000 } : {}), timer: null };
    if (m) asleep.timer = setTimeout(checkTimedSleep, m * 60_000 + 50);
    // No sound leaves the device from here on: tell the server, then close the microphone.
    control({ type: 'listen', on: false });
    stopMic();
    clearTimeout(ptt.timer); ptt.timer = null; ptt.held = false; ptt.started = false; ptt.open = false;
    clearTimeout(ptt.endTimer); ptt.endTimer = null; ptt.releasedAt = 0;
    document.body.classList.remove('ptt');
    clearTimeout(fillerTimer); awaitingReply = false; stopTone(300);
    if (say) { hush(); playLine('sleep'); }
    setButtons();
    refreshState();
    // After the page's microphone has let go, so the two never hold it at once.
    setTimeout(() => ear(true), 300);
    showSleep();
    report(by, requestId);
    return true;
  }
  async function wakeUp({ by, say = false, requestId } = {}) {
    if (!asleep) { report(by, requestId); return true; }
    clearTimeout(asleep.timer);
    asleep = null;
    ear(false);   // before the page opens its own microphone
    awakeSince = Date.now();
    setButtons();
    showHeard('');
    refreshState();
    report(by, requestId);
    if (say) playLine('wake');
    if (!enabled || resting) return true;
    // The microphone opens on the device at once; the server listens again when the link is up.
    if (await startMic()) control({ type: 'listen', on: true });
    if (!linked) connect();
    return true;
  }
  // A timed sleep ends by itself (also checked when the screen comes back, as timers sleep with it).
  function checkTimedSleep() {
    if (asleep?.until && Date.now() >= asleep.until) wakeUp({ by: 'timer', say: true });
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkTimedSleep(); });
  // Dan's voice_listen: answered with voice.state and the same requestId.
  orb.onFrame?.((f) => {
    if (f?.type !== 'voice.listen' || typeof f.requestId !== 'string') return;
    if (f.action === 'sleep') goToSleep({ minutes: f.minutes, by: 'dan', requestId: f.requestId });
    else if (f.action === 'wake') wakeUp({ by: 'dan', requestId: f.requestId });
  });
  // The network came back: try the voice link now instead of waiting out the retry.
  function reconnect() {
    if (!enabled || linked) return;
    clearTimeout(retryTimer); retryTimer = null;
    retryMs = 2000;
    connect();
  }
  window.jarvisVoice = {
    read: readAloud, stop: () => { hush(); refreshState(); }, speaking: isSpeaking,
    enabled: () => enabled, setEnabled, stopTurn, native: nativeAction, rest, reconnect,
    asleep: () => (asleep ? { since: asleep.since, until: asleep.until ?? null } : null),
    sleep: (minutes) => goToSleep({ minutes, by: 'phrase', say: true }),
    wake: (by) => wakeUp({ by: by === 'wake-phrase' ? 'wake-phrase' : 'button', say: true }),
    listeningForPhrase: () => earOn,
    phraseSettingChanged: () => ear(true),
  };

  heardEl = $('heard');
  wireMicButton($('mic'));
  window.jarvisVisuals?.setLevelSource(levelNow);
  addChatMic($('chat-box'), $('chat-input'));
  setButtons();
  // Voice was on last time: listen again once the link to the brain is up.
  window.__TAURI__.event.listen('jarvis-status', ({ payload }) => {
    if (payload === 'online' && enabled && !linked) setEnabled(true);
    // The server forgets on a restart, and a new app run starts awake: say where things stand.
    if (payload === 'online') report(lastBy);
  });
  invoke('link_status').then((s) => { if (s === 'online' && enabled) setEnabled(true); });
})();
