// The Work window's brain on a canvas: every node of brain.json as a dot where the layout
// (Rust, as WebAssembly in a worker) put it, in one of six views (rings, circle, areas,
// links, timeline, orbit). This file only draws and answers the mouse:
// hover dims all but a dot and its neighbours, a click opens its card, the wheel zooms,
// a drag pans. Every string is drawn on the canvas or set as textContent, never as markup.
window.WorkBrain = (() => {
  const PALETTE = ['#8b9cff', '#2dd4bf', '#e879f9', '#fbbf24', '#a3e635', '#fb7185', '#38bdf8', '#a8b0cf', '#f97316', '#c084fc', '#4ade80', '#f472b6'];
  const SERVER = '#a5b4fc';
  const BAND_NAMES = { skills: 'SKILLS', memory: 'MEMORY', routines: 'ROUTINES', apps: 'APPS' };
  const BAND_COLOURS = { skills: '#c4b5fd', memory: '#c7d2fe', routines: '#fcd34d', apps: '#e0e7ff' };
  const MAX_LABELS = 400;

  function create(canvas, opts = {}) {
    const ctx = canvas.getContext('2d');
    let brain = { nodes: [], links: [], areas: [] };
    let placed = { xy: [], size: [], wedges: [], bands: [] };
    let mode = 'rings';
    let view = { view: 'rings', names: false, motion: true };
    let colour = new Map();
    let titles = new Map();
    let adj = [];
    let lit = null;          // Set of node indexes the search, area or kind leave bright (null: all)
    const cam = { x: 0, y: 0, scale: 1 };
    let rot = 0;
    let hover = -1;
    let focus = -1;
    let w = 0, h = 0, dpr = 1;
    let queued = false;
    let last = 0;
    let fly = null;

    // ── geometry ──
    // The timeline is wide, so it uses the width; the round views fit the smaller side.
    const R = () => mode === 'timeline' ? Math.min(w * 0.5, h * 0.48) : Math.min(w, h) * 0.46;
    const TILT = 0.38;
    /** A node's place in unit space after the view's turn: [x, y, depth -1..1]. */
    function world(i) {
      const x = placed.xy[i * 2] ?? 0, y = placed.xy[i * 2 + 1] ?? 0;
      if (mode === 'orbit') {
        const z = placed.z?.[i] ?? 0;
        const c = Math.cos(rot), s = Math.sin(rot);
        const x1 = x * c - z * s, z1 = x * s + z * c;
        const ct = Math.cos(TILT), st = Math.sin(TILT);
        const y2 = y * ct - z1 * st, z2 = y * st + z1 * ct;
        return [x1, y2, Math.max(-1, Math.min(1, z2))];
      }
      if (mode === 'rings' || mode === 'circle') {
        const c = Math.cos(rot), s = Math.sin(rot);
        return [x * c - y * s, x * s + y * c, 0];
      }
      return [x, y, 0];
    }
    function toScreen(i) {
      const [x, y] = world(i);
      const r = R() * cam.scale;
      return [w / 2 + x * r + cam.x, h / 2 + y * r + cam.y];
    }
    let depths = null;   // the globe's depth per dot, worked out once per frame
    const depthOf = (i) => mode !== 'orbit' ? 0 : depths ? depths[i] : world(i)[2];
    const dotR = (i) => Math.max(1.6, (placed.size[i] ?? 0.005) * R() * cam.scale * (mode === 'orbit' ? 0.75 + 0.45 * (depthOf(i) + 1) / 2 : 1));

    function resize() {
      const rect = canvas.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      w = Math.max(1, rect.width); h = Math.max(1, rect.height);
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      redraw();
    }

    // ── what is bright ──
    function computeLit() {
      const q = (view.search ?? '').trim().toLowerCase();
      if (!view.area && !view.kind && !q) { lit = null; return; }
      lit = new Set();
      brain.nodes.forEach((n, i) => {
        if (n.kind === 'root') { lit.add(i); return; }
        if (view.area && n.area !== view.area) return;
        if (view.kind && n.kind !== view.kind && !(n.kind === 'area' && !q)) return;
        if (q && !(`${n.label} ${n.path} ${n.note}`.toLowerCase().includes(q))) return;
        lit.add(i);
      });
    }
    function visibleCount() { return lit ? lit.size : brain.nodes.length; }

    // ── drawing ──
    function shape(kind, x, y, r) {
      ctx.beginPath();
      if (kind === 'skill') { ctx.moveTo(x, y - r * 1.3); ctx.lineTo(x + r * 1.3, y); ctx.lineTo(x, y + r * 1.3); ctx.lineTo(x - r * 1.3, y); ctx.closePath(); }
      else if (kind === 'app') { for (let k = 0; k < 6; k++) { const a = Math.PI / 6 + k * Math.PI / 3; ctx[k ? 'lineTo' : 'moveTo'](x + r * 1.2 * Math.cos(a), y + r * 1.2 * Math.sin(a)); } ctx.closePath(); }
      else ctx.arc(x, y, r, 0, Math.PI * 2);
    }

    function label(text, x, y, { size = 11, weight = 600, colour: c = '#eef0ff', align = 'left', halo = true } = {}) {
      ctx.font = `${weight} ${size}px Inter, "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = align; ctx.textBaseline = 'middle';
      if (halo) { ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.strokeStyle = 'rgba(3,4,36,.9)'; ctx.strokeText(text, x, y); }
      ctx.fillStyle = c; ctx.fillText(text, x, y);
    }

    function draw() {
      queued = false;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const n = brain.nodes.length;
      if (!n || placed.xy.length < n * 2) return;
      const r0 = R() * cam.scale;
      const cx = w / 2 + cam.x, cy = h / 2 + cam.y;
      const near = hover >= 0 ? new Set([hover, ...adj[hover]]) : focus >= 0 ? new Set([focus, ...adj[focus]]) : null;

      // Bands: a dashed ring each, named at the top (the names stay upright as the rings turn).
      ctx.setLineDash([3, 6]);
      for (const b of placed.bands) {
        ctx.beginPath(); ctx.arc(cx, cy, b.r * r0, 0, Math.PI * 2);
        ctx.strokeStyle = b.layer === 'routines' ? 'rgba(252,211,77,.22)' : 'rgba(165,180,252,.20)'; ctx.lineWidth = 1; ctx.stroke();
      }
      ctx.setLineDash([]);
      // Each band's name sits just outside its ring, at the top.
      for (const b of placed.bands) {
        if (!BAND_NAMES[b.layer]) continue;
        label(BAND_NAMES[b.layer], cx, cy - b.r * r0 - 10, { size: b.layer === 'skills' ? 9.5 : 10.5, weight: 700, colour: BAND_COLOURS[b.layer], align: 'center' });
      }

      // Links: the root to its hubs always, faintly; a dot's own links while it is hovered or in focus.
      const linkPass = (onlyNear) => {
        for (const l of brain.links) {
          const a = brain.nodes[l.s], b = brain.nodes[l.t];
          if (!a || !b) continue;
          const touch = near && (near.has(l.s) && near.has(l.t)) && (l.s === (hover >= 0 ? hover : focus) || l.t === (hover >= 0 ? hover : focus));
          if (onlyNear ? !touch : !(a.kind === 'root' && b.kind === 'area')) continue;
          const [x1, y1] = toScreen(l.s), [x2, y2] = toScreen(l.t);
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
          ctx.strokeStyle = onlyNear ? 'rgba(224,231,255,.55)' : 'rgba(165,180,252,.18)';
          ctx.lineWidth = onlyNear ? 1.1 : 1; ctx.stroke();
        }
      };
      linkPass(false);
      // The circle and links views draw every link, faintly: that is what they are for.
      if (mode === 'circle' || mode === 'links') {
        ctx.lineWidth = 0.7;
        const cap = Math.min(brain.links.length, 4000);
        for (let k = 0; k < cap; k++) {
          const l = brain.links[k];
          const a = brain.nodes[l.s], b = brain.nodes[l.t];
          if (!a || !b || a.kind === 'root') continue;
          if (lit && !(lit.has(l.s) && lit.has(l.t))) continue;
          const [x1, y1] = toScreen(l.s), [x2, y2] = toScreen(l.t);
          ctx.beginPath(); ctx.moveTo(x1, y1);
          if (mode === 'circle') ctx.quadraticCurveTo(cx, cy, x2, y2); else ctx.lineTo(x2, y2);
          ctx.strokeStyle = colour.get(b.area) ?? colour.get(a.area) ?? SERVER;
          ctx.globalAlpha = near ? 0.04 : 0.13; ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
      if (near) linkPass(true);

      // The timeline's axis and its words; a dim ring round the globe.
      if (mode === 'timeline') {
        ctx.beginPath(); ctx.moveTo(cx - 0.9 * r0, cy); ctx.lineTo(cx + 0.92 * r0, cy);
        ctx.strokeStyle = 'rgba(165,180,252,.35)'; ctx.lineWidth = 1; ctx.stroke();
      }
      if (mode === 'orbit') {
        ctx.beginPath(); ctx.ellipse(cx, cy, 0.92 * r0, 0.92 * r0 * Math.sin(TILT), 0, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(165,180,252,.22)'; ctx.lineWidth = 1; ctx.stroke();
        ctx.beginPath(); ctx.arc(cx, cy, 0.62 * r0, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(165,180,252,.10)'; ctx.stroke();
      }
      for (const m of placed.marks ?? []) {
        const mx = cx + m.x * r0, my = cy + m.y * r0;
        if (m.kind === 'title') label(m.text, mx, my, { size: 10, weight: 700, colour: '#a5b4fc', align: 'left' });
        else label(m.text, mx, my + 12, { size: 9.5, weight: 500, colour: '#8e96c8', align: 'center' });
      }

      // Dots (the globe back to front).
      depths = null;
      if (mode === 'orbit') { const d = new Float32Array(n); for (let i = 0; i < n; i++) d[i] = world(i)[2]; depths = d; }
      const order = depths ? [...Array(n).keys()].sort((a, b) => depths[a] - depths[b]) : null;
      const root = brain.nodes.findIndex(x => x.kind === 'root');
      let rootDrawn = false;
      const drawRoot = () => {
        rootDrawn = true;
        if (root < 0 || mode === 'timeline') return;
        const [x, y] = toScreen(root);
        const gr = (mode === 'orbit' ? 0.2 : 0.15) * r0;
        const g = ctx.createRadialGradient(x, y, 0, x, y, gr);
        g.addColorStop(0, 'rgba(199,210,254,.55)'); g.addColorStop(1, 'rgba(99,102,241,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, gr, 0, Math.PI * 2); ctx.fill();
        ctx.font = '600 12px Inter, "Segoe UI", system-ui, sans-serif';
        const tw = ctx.measureText(brain.nodes[root].label).width + 20;
        ctx.beginPath(); ctx.roundRect(x - tw / 2, y - 12, tw, 24, 12);
        ctx.fillStyle = 'rgba(10,12,70,.92)'; ctx.fill(); ctx.strokeStyle = 'rgba(224,231,255,.6)'; ctx.lineWidth = 1; ctx.stroke();
        label(brain.nodes[root].label, x, y, { size: 12, align: 'center' });
      };
      for (let k = 0; k < n; k++) {
        const i = order ? order[k] : k;
        const node = brain.nodes[i];
        if (order && !rootDrawn && depthOf(i) > 0) drawRoot();
        if (node.kind === 'root' || node.kind === 'area') continue;
        const [x, y] = toScreen(i);
        if (x < -20 || y < -20 || x > w + 20 || y > h + 20) continue;
        const dim = (lit && !lit.has(i)) || (near && !near.has(i));
        const c = colour.get(node.area) ?? SERVER;
        const r = dotR(i);
        const fade = order ? 0.3 + 0.7 * (depthOf(i) + 1) / 2 : 1;
        ctx.globalAlpha = (dim ? 0.12 : 1) * fade;
        shape(node.kind, x, y, r);
        if (node.kind === 'routine' || node.kind === 'app') {
          ctx.strokeStyle = c; ctx.lineWidth = 1.6; ctx.stroke();
          if (node.kind === 'routine') { ctx.beginPath(); ctx.arc(x, y, r * 0.4, 0, Math.PI * 2); ctx.fillStyle = c; ctx.fill(); }
        } else { ctx.fillStyle = c; ctx.fill(); }
        if (i === hover || i === focus) { ctx.beginPath(); ctx.arc(x, y, r + 4, 0, Math.PI * 2); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke(); }
      }
      ctx.globalAlpha = 1;

      // The core: a glow, MAP.md, and the area hubs with their names and counts. (The
      // timeline has no middle: the area chips are its key.)
      if (!rootDrawn) drawRoot();
      for (let i = 0; i < n; i++) {
        const node = brain.nodes[i];
        if (node.kind !== 'area' || mode === 'timeline') continue;
        const [x, y] = toScreen(i);
        const dim = (lit && !lit.has(i)) || (near && !near.has(i));
        ctx.globalAlpha = dim ? 0.25 : 1;
        const c = colour.get(node.area) ?? SERVER;
        const r = Math.max(7, dotR(i));
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = c; ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = 1; ctx.stroke();
        label((node.label[0] ?? '?').toUpperCase(), x, y + 0.5, { size: Math.min(11, r), weight: 700, colour: '#0b1040', align: 'center', halo: false });
        const count = brain.areas.find(a => a.slug === node.area)?.count ?? 0;
        const left = x < cx;
        label(`${node.label} ${count}`, left ? x - r - 5 : x + r + 5, y, { size: 11.5, align: left ? 'right' : 'left' });
      }
      ctx.globalAlpha = 1;

      // Names: on with "names", or once zoomed in far enough; never more than MAX_LABELS.
      if (view.names || cam.scale >= 2.2 || near) {
        let shown = 0;
        for (let i = 0; i < n && shown < MAX_LABELS; i++) {
          const node = brain.nodes[i];
          if (node.kind === 'root' || node.kind === 'area') continue;
          if ((lit && !lit.has(i)) || (near && !near.has(i))) continue;
          if (order && depthOf(i) < -0.2 && !near) continue;
          if (!view.names && !near && node.kind === 'file' && cam.scale < 3) continue;
          const [x, y] = toScreen(i);
          if (x < 0 || y < 0 || x > w || y > h) continue;
          label(node.label.slice(0, 40), x + dotR(i) + 4, y, { size: 10, weight: 500, colour: '#c7d2fe' });
          shown++;
        }
      }
    }
    function redraw() { if (!queued) { queued = true; requestAnimationFrame(draw); } }

    // ── motion: the rings turn slowly; a fly-to glides the camera ──
    function tick(t) {
      const dt = Math.min(100, t - (last || t)); last = t;
      let busy = false;
      // Only the round views turn: the globe faster, the rings slowly.
      if (view.motion && !document.hidden && hover < 0 && !drag && (mode === 'rings' || mode === 'circle' || mode === 'orbit')) {
        rot += dt * (mode === 'orbit' ? 0.00012 : 0.00003); busy = true;
      }
      if (fly) {
        const k = Math.min(1, (t - fly.t0) / 450), e = 1 - (1 - k) ** 3;
        cam.x = fly.from.x + (fly.to.x - fly.from.x) * e; cam.y = fly.from.y + (fly.to.y - fly.from.y) * e;
        cam.scale = fly.from.scale + (fly.to.scale - fly.from.scale) * e;
        if (k >= 1) fly = null;
        busy = true;
      }
      if (busy) draw();
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);

    function flyTo(i, scale = Math.max(cam.scale, 2.6)) {
      const [x, y] = world(i);
      const to = { scale, x: -x * R() * scale, y: -y * R() * scale };
      fly = { t0: performance.now(), from: { ...cam }, to };
    }
    function fit() { fly = { t0: performance.now(), from: { ...cam }, to: { x: 0, y: 0, scale: 1 } }; }

    // ── the mouse ──
    function hit(mx, my) {
      let best = -1, bestD = Infinity;
      for (let i = 0; i < brain.nodes.length; i++) {
        if (lit && !lit.has(i)) continue;
        const [x, y] = toScreen(i);
        const d = (x - mx) ** 2 + (y - my) ** 2;
        const r = Math.max(6, dotR(i) + 3) ** 2;
        if (d <= r && d < bestD) { best = i; bestD = d; }
      }
      return best;
    }
    const at = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    let drag = null;
    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const [x, y] = at(e);
      drag = { x, y, cx: cam.x, cy: cam.y, moved: false };
    });
    window.addEventListener('mousemove', (e) => {
      const [x, y] = at(e);
      if (drag) {
        if (Math.abs(x - drag.x) + Math.abs(y - drag.y) > 3) drag.moved = true;
        if (drag.moved) { cam.x = drag.cx + x - drag.x; cam.y = drag.cy + y - drag.y; fly = null; canvas.classList.add('drag'); redraw(); }
        return;
      }
      if (e.target !== canvas) { if (hover >= 0) { hover = -1; opts.onTip?.(null); redraw(); } return; }
      const i = hit(x, y);
      if (i !== hover) {
        hover = i;
        canvas.classList.toggle('over', i >= 0);
        opts.onTip?.(i >= 0 ? { node: brain.nodes[i], x, y } : null);
        redraw();
      } else if (i >= 0) opts.onTip?.({ node: brain.nodes[i], x, y });
    });
    window.addEventListener('mouseup', (e) => {
      if (!drag) return;
      const d = drag; drag = null; canvas.classList.remove('drag');
      if (d.moved) return;
      const [x, y] = at(e);
      const i = hit(x, y);
      view = { ...view }; if (i >= 0) view.focus = brain.nodes[i].id; else delete view.focus;
      setFocus(view.focus);
      opts.onFocus?.(i >= 0 ? brain.nodes[i] : null);
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [mx, my] = at(e);
      const k = Math.exp(-e.deltaY * 0.0015);
      const scale = Math.min(12, Math.max(0.5, cam.scale * k));
      const f = scale / cam.scale;
      // Zoom about the mouse.
      cam.x = (mx - w / 2) - (mx - w / 2 - cam.x) * f;
      cam.y = (my - h / 2) - (my - h / 2 - cam.y) * f;
      cam.scale = scale; fly = null;
      redraw();
    }, { passive: false });
    new ResizeObserver(resize).observe(canvas);

    function setFocus(id) {
      focus = id ? brain.nodes.findIndex(n => n.id === id) : -1;
      redraw();
      return focus >= 0 ? brain.nodes[focus] : null;
    }

    return {
      setBrain(b, p, m = 'rings') {
        brain = b; placed = p; mode = m; depths = null;
        colour = new Map(); titles = new Map();
        b.areas.forEach((a, i) => { colour.set(a.slug, PALETTE[i % PALETTE.length]); titles.set(a.slug, a.title); });
        adj = b.nodes.map(() => []);
        for (const l of b.links) { adj[l.s]?.push(l.t); adj[l.t]?.push(l.s); }
        hover = -1;
        computeLit();
        if (view.focus) setFocus(view.focus); else focus = -1;
        resize();
      },
      setView(v) {
        const before = view.focus;
        view = { ...v };
        computeLit();
        if (view.focus !== before) {
          const node = setFocus(view.focus);
          if (node) flyTo(focus);
          opts.onFocus?.(node);
        }
        redraw();
      },
      /** Another view of the same brain: new places, same dots, camera back to fit. */
      setPlaced(p, m) {
        placed = p; mode = m; hover = -1; depths = null;
        cam.x = 0; cam.y = 0; cam.scale = 1; fly = null;
        if (focus >= 0) flyTo(focus);
        redraw();
      },
      get mode() { return mode; },
      fit, redraw,
      flyTo(id) { const i = brain.nodes.findIndex(n => n.id === id); if (i >= 0) flyTo(i); },
      colourOf: (slug) => colour.get(slug) ?? SERVER,
      titleOf: (slug) => titles.get(slug) ?? '',
      visibleCount,
      neighbours: (id) => { const i = brain.nodes.findIndex(n => n.id === id); return i >= 0 ? adj[i].length : 0; },
      /** The nodes linked to one (hubs and things first, then files), at most `max`. */
      linked: (id, max = 12) => {
        const i = brain.nodes.findIndex(n => n.id === id);
        if (i < 0) return [];
        const rank = (n) => n.kind === 'root' ? 0 : n.kind === 'area' ? 1 : n.kind === 'file' ? 3 : 2;
        return [...new Set(adj[i])].map(j => brain.nodes[j]).sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label)).slice(0, max);
      },
      // For tests: where a node is on screen now.
      screenOf: (id) => { const i = brain.nodes.findIndex(n => n.id === id); return i >= 0 ? toScreen(i) : null; },
      get camera() { return { ...cam }; },
    };
  }
  return { create, PALETTE };
})();
