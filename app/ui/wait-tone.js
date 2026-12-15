// Dan's waiting tone: a soft sound that says "I'm working on it" while his answer is being
// made. voice.js starts it (Settings > While Dan thinks: Tone) and fades it out when Dan's
// voice begins; Dan's first words start at once, under the fade, so it never delays him.
//
// The sound is Manj's own "Pleasant, elite wait" (sounds/wait-tone.ogg, 30 s). Its first
// 6 s are a swell; after that it loops from LOOP_START_S to the end. The file was cut so the
// last 3 s already cross-fade into the sound at LOOP_START_S, so the jump has no seam.
// Volume: Settings > While Dan thinks > Volume (dan.waitVolume, 0-100, per device).
// Until the file has loaded (or if it cannot be read) a made-up chord plays instead: a D
// drone with its fifth and octave, slowly breathing.
(function (root) {
  const FADE_IN_MS = 1500;
  const FADE_OUT_MS = 600;
  const LEVEL = 0.09;            // the made-up chord: well under Dan's voice
  const SOUND_URL = 'sounds/wait-tone.ogg';
  const LOOP_START_S = 6.0;
  const DEFAULT_VOLUME = 60;     // of 100: about 9 dB under the file, a little under the old chord; 100 is about as loud as Dan
  const VOLUME_CHOICES = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  const MAX_S = 45;              // a reply that takes longer: the tone gives up quietly
  const BREATH_HZ = 0.5;         // one slow swell every two seconds
  // [frequency Hz, level, breathes: 0 steady, 1 with the swell, -1 against it]
  const VOICES = [
    [146.83, 0.50, 0],           // D3
    [147.60, 0.22, 0],           // D3, a hair sharp: a slow, warm beat
    [220.00, 0.16, 0],           // A3
    [293.66, 0.20, 1],           // D4
    [440.00, 0.10, -1],          // A4
  ];
  const LOWPASS_HZ = 1400;

  /** Volume 0-100 from Settings (localStorage-like `store`), the default if unset. */
  function volume(store) {
    const raw = store && store.getItem('dan.waitVolume');
    const v = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    return Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : DEFAULT_VOLUME;
  }
  // 0-100 to a gain, on a loudness curve: 100 = 1, 50 about -12 dB, 10 about -36 dB.
  const gainFor = (v) => (v <= 0 ? 0 : Math.pow(v / 100, 2));

  // The sound file, read once per AudioContext.
  const loaded = new WeakMap();  // ctx -> { buffer | null, promise }
  function preload(ctx) {
    let rec = loaded.get(ctx);
    if (rec) return rec.promise;
    rec = { buffer: null, failed: false, promise: null };
    loaded.set(ctx, rec);
    rec.promise = (async () => {
      try {
        const res = await fetch(SOUND_URL);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        rec.buffer = await ctx.decodeAudioData(await res.arrayBuffer());
      } catch (e) {
        rec.failed = true;
        console.warn('wait tone: the sound file could not be read, using the chord', e);
      }
      return rec.buffer;
    })();
    return rec.promise;
  }

  /**
   * Start the tone into `dest` (an AudioNode of `ctx`) at `vol` (0-100, default
   * DEFAULT_VOLUME). Returns { stop(fadeMs), stopped }; stopping twice is harmless.
   * `onGiveUp` runs once if the tone stops by itself after MAX_S (the reply is taking long).
   */
  function start(ctx, dest, vol = DEFAULT_VOLUME, onGiveUp = null) {
    const rec = loaded.get(ctx);
    if (!rec) preload(ctx);
    const t = rec && rec.buffer ? startFile(ctx, dest, rec.buffer, vol) : startChord(ctx, dest, vol);
    t.onGiveUp = onGiveUp;
    return t;
  }

  function startFile(ctx, dest, buffer, vol) {
    const t = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0, t);
    // An ear hears loudness in steps of ratio, so a curve that starts slowly sounds even.
    master.gain.setTargetAtTime(gainFor(vol), t, FADE_IN_MS / 1000 / 3);
    master.connect(dest);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.danTone = true;          // marks it as the tone, not Dan's voice
    src.loop = true;
    src.loopStart = Math.min(LOOP_START_S, buffer.duration / 2);
    src.loopEnd = buffer.duration;
    src.connect(master);
    src.start(t);
    return fader(ctx, master, [src], master);
  }

  function startChord(ctx, dest, vol) {
    const t = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0, t);
    master.gain.setTargetAtTime(LEVEL * gainFor(vol) / gainFor(DEFAULT_VOLUME), t, FADE_IN_MS / 1000 / 3);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = LOWPASS_HZ;
    filter.Q.value = 0.5;
    master.connect(filter);
    filter.connect(dest);

    const nodes = [];
    const lfo = ctx.createOscillator();
    lfo.frequency.value = BREATH_HZ;
    nodes.push(lfo);
    for (const [hz, level, breathes] of VOICES) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = hz;
      const g = ctx.createGain();
      g.gain.value = breathes ? level * 0.6 : level;
      if (breathes) {
        const depth = ctx.createGain();
        depth.gain.value = level * 0.4 * breathes;
        lfo.connect(depth);
        depth.connect(g.gain);
      }
      osc.connect(g);
      g.connect(master);
      nodes.push(osc);
    }
    for (const n of nodes) n.start(t);
    return fader(ctx, master, nodes, filter);
  }

  // Fade `master` out and stop `nodes`; `tail` is the node to disconnect afterwards.
  function fader(ctx, master, nodes, tail) {
    let stopped = false;
    const stop = (fadeMs = FADE_OUT_MS) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(cap);
      const now = ctx.currentTime;
      const end = now + Math.max(0.02, fadeMs / 1000);
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(0, end);
      for (const n of nodes) { try { n.stop(end + 0.05); } catch (e) { /* already stopped */ } }
      setTimeout(() => { try { tail.disconnect(); } catch (e) { /* gone */ } }, (end - now) * 1000 + 200);
    };
    const maxS = (typeof window !== 'undefined' && window.__danToneMaxS) || MAX_S;   // tests shorten it
    const cap = setTimeout(() => { stop(2000); if (handle.onGiveUp) handle.onGiveUp(); }, maxS * 1000);
    const handle = { stop, onGiveUp: null, get stopped() { return stopped; } };
    return handle;
  }

  root.DanTone = {
    FADE_IN_MS, FADE_OUT_MS, LEVEL, MAX_S, BREATH_HZ, VOICES, LOWPASS_HZ,
    SOUND_URL, LOOP_START_S, DEFAULT_VOLUME, VOLUME_CHOICES, volume, gainFor, preload, start,
  };
})(typeof window !== 'undefined' ? window : globalThis);
