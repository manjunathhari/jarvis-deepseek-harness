// The mini galaxy inside the orb: a slowly turning two-armed spiral of stars,
// in the Jarvis teal.
(function () {
  const canvas = document.getElementById('galaxy');
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height, N = 520;
  const stars = [];
  for (let i = 0; i < N; i++) {
    const r = Math.pow(Math.random(), 0.6) * 0.9;
    const arm = (i % 2) * Math.PI;
    stars.push({ r, a: arm + r * 4.2 + (Math.random() - 0.5) * 0.5, s: Math.random() < 0.08 ? 1.6 : 0.9, b: 150 + Math.random() * 105 });
  }
  let speed = 0.0025;
  window.jarvisGalaxySpeed = (v) => { speed = v; };
  let t = 0;
  function frame() {
    t += speed;
    ctx.clearRect(0, 0, W, H);
    const core = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.22);
    core.addColorStop(0, 'rgba(204,251,241,.55)'); core.addColorStop(1, 'rgba(20,184,166,0)');
    ctx.fillStyle = core; ctx.fillRect(0, 0, W, H);
    for (const s of stars) {
      const a = s.a + t;
      const x = W / 2 + Math.cos(a) * s.r * W * 0.5;
      const y = H / 2 + Math.sin(a) * s.r * H * 0.5 * 0.45;
      ctx.fillStyle = `rgba(${s.b - 60},255,${s.b + 10},.85)`;
      ctx.fillRect(x, y, s.s, s.s);
    }
    requestAnimationFrame(frame);
  }
  frame();
})();
