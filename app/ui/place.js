// Local time and rough whereabouts, sent with each request so Dan can greet by the hour and
// answer "weather here" without asking. Shared by the orb (PC) and the phone page.
//
// The page always sends its clock (local time to the minute and the IANA zone). Where it is
// goes with it only as the Location setting allows:
//   off      nothing ("loc: unknown" for Dan)
//   city     approximate position, rounded to about 11 km before it leaves the device
//   precise  precise position, rounded to about 110 m
// When the position can't be had (permission refused, Windows location off), the town typed
// in Settings is sent instead, if there is one. Positions are kept in memory for 30 minutes
// only; nothing about them is stored on the device.
(function () {
  const MODE_KEY = 'dan.location', TOWN_KEY = 'dan.town';
  const KEEP_MS = 30 * 60 * 1000;
  let getPosition = null;        // set by the page: async (precise) => { lat, lon }
  let cached = null;             // { mode, lat, lon, at }
  let inflight = null;
  let lastShared = false;
  const listeners = [];

  const pad = (n) => String(n).padStart(2, '0');
  function clockNow(d = new Date()) {
    const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    let tz = 'UTC';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { /* old engine */ }
    return { local, tz };
  }

  function mode() {
    const m = localStorage.getItem(MODE_KEY);
    return m === 'off' || m === 'precise' ? m : 'city';
  }
  function town() { return (localStorage.getItem(TOWN_KEY) || '').trim().slice(0, 80); }

  function setMode(m) {
    localStorage.setItem(MODE_KEY, m);
    cached = null;
    if (m !== 'off') refresh();
    else notify(false);
  }
  function setTown(t) {
    const v = String(t || '').replace(/[\[\]\r\n\t]/g, ' ').trim().slice(0, 80);
    if (v) localStorage.setItem(TOWN_KEY, v); else localStorage.removeItem(TOWN_KEY);
    settle();
  }

  // Show the pin as soon as we know a place would go with the next request (a position, or
  // the typed town), not only after the first message: a fresh start used to hide it.
  function settle() {
    const m = mode();
    notify(m !== 'off' && ((cached && cached.mode === m) || !!town()));
  }

  function notify(shared) {
    lastShared = shared;
    for (const fn of listeners) { try { fn(shared); } catch { /* page bug, not ours */ } }
  }

  // Ask the device again (at most one ask at a time). Errors leave the cache empty.
  function refresh() {
    const m = mode();
    if (m === 'off' || !getPosition) { settle(); return Promise.resolve(null); }
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const p = await getPosition(m === 'precise');
        if (p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) cached = { mode: m, lat: p.lat, lon: p.lon, at: Date.now() };
      } catch (error) {
        cached = null;
        console.info('location not available:', String(error));
      } finally {
        inflight = null;
      }
      settle();
      return cached;
    })();
    return inflight;
  }

  // What to send with this request. Waits briefly (1.5 s) for a fresh position so the first
  // question of the day still gets an answer quickly; a late fix is used next time.
  async function placeNow() {
    const m = mode();
    if (m === 'off') { notify(false); return { mode: 'off' }; }
    const fresh = cached && cached.mode === m && Date.now() - cached.at < KEEP_MS;
    if (!fresh) {
      const ask = refresh();
      await Promise.race([ask, new Promise((r) => setTimeout(r, cached ? 0 : 1500))]);
    }
    if (cached && cached.mode === m) { notify(true); return { mode: m, lat: cached.lat, lon: cached.lon }; }
    const t = town();
    if (t) { notify(true); return { mode: 'set', city: t }; }
    notify(false);
    return { mode: 'off' };
  }

  // A fresh position when the page comes back to the front (old one may be from elsewhere).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && cached && Date.now() - cached.at > 5 * 60 * 1000) refresh();
  });

  window.danPlace = {
    clockNow,
    placeNow,
    refresh,
    mode,
    setMode,
    town,
    setTown,
    shared: () => lastShared,
    onShared: (fn) => { listeners.push(fn); fn(lastShared); },
    usePosition: (fn) => { getPosition = fn; },
  };
})();
