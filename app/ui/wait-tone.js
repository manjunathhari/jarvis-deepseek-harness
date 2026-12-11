// Dan's waiting tone: a low, soft chord that says "I'm working on it" while his answer is
// being made, after Manj's sample (a D drone with its fifth and octave, slowly breathing).
//
// Made here with Web Audio rather than played from a file, so it loops without a seam,
// costs nothing to fetch, and can fade in and out smoothly at any moment. voice.js starts
// it (Settings > While Dan thinks: Tone) and fades it out when Dan's voice begins; Dan's
// first words start at once, under the fade, so the tone never delays him.
(function (root) {
  const FADE_IN_MS = 1500;
  const FADE_OUT_MS = 600;
  const LEVEL = 0.09;            // well under Dan's voice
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

  /**
   * Start the tone into `dest` (an AudioNode of `ctx`). Returns { stop(fadeMs) }; stopping
   * twice is harmless.
   */
  function start(ctx, dest) {
    const t = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0, t);
    // An ear hears loudness in steps of ratio, so a curve that starts slowly sounds even.
    master.gain.setTargetAtTime(LEVEL, t, FADE_IN_MS / 1000 / 3);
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
      setTimeout(() => { try { filter.disconnect(); } catch (e) { /* gone */ } }, (end - now) * 1000 + 200);
    };
    const cap = setTimeout(() => stop(2000), MAX_S * 1000);
    return { stop, get stopped() { return stopped; } };
  }

  root.DanTone = { FADE_IN_MS, FADE_OUT_MS, LEVEL, MAX_S, BREATH_HZ, VOICES, LOWPASS_HZ, start };
})(typeof window !== 'undefined' ? window : globalThis);
