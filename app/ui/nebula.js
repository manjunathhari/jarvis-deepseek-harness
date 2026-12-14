// The orb's look: a nebula inside the orb (WebGL) and the voice line under it (2D canvas).
// Modelled on the butterfly nebula: two wings of blue gas stream out of a bright core.
// The nebula is small and slow when idle and opens up when Jarvis is busy. The voice line
// is calm when idle and swells with George's voice (or yours while listening).
//
// orb.js tells it the activity (jarvisVisuals.setActivity) and voice.js gives it a sound
// level source (jarvisVisuals.setLevelSource). Both are optional: without a level the
// line follows a stand-in voice shape.
(function () {
  const orbCanvas = document.getElementById('nebula');
  const waveCanvas = document.getElementById('wave');

  // How open the nebula is (k), how fast the gas flows and the beat period, per activity.
  const LOOK = {
    idle:      { k: 0.35, flow: 1,   period: 3.2 },
    asleep:    { k: 0.12, flow: 0.3, period: 6.5 },   // sleep and wake: barely glowing, slow
    listening: { k: 0.72, flow: 1,   period: 1.4 },
    thinking:  { k: 0.9,  flow: 2.2, period: 1.1 },
    speaking:  { k: 0.8,  flow: 1,   period: 2.0 },
    asking:    { k: 0.6,  flow: 0.8, period: 2.0 },
    offline:   { k: 0.25, flow: 0.3, period: 4.0 },
  };
  let activity = 'idle';
  let levelSource = null;

  // ── nebula (WebGL fragment shader) ─────────────────────────────────────
  const FRAG = [
'precision highp float;',
'uniform vec2 res; uniform float t, k, beat, R, cy, dpr;',
'float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}',
'float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}',
'float fbm(vec2 p){float v=0.,a=.5;mat2 m=mat2(1.6,1.2,-1.2,1.6);for(int i=0;i<5;i++){v+=a*n(p);p=m*p;a*=.5;}return v;}',
'vec3 neb(vec2 fq){float w=fbm(fq*2.2);float w2=fbm(fq*3.6+vec2(w*1.9,w*1.2));float rg=pow(1.-abs(2.*fbm(fq*5.+w2*2.)-1.),5.);return vec3(w,w2,rg);}',
'void main(){',
' vec2 px=vec2(gl_FragCoord.x,res.y-gl_FragCoord.y);',
' float Rs=R*(1.+beat);',
' vec2 p=(px-vec2(res.x*.5,cy))/Rs; float r=length(p);',
' vec3 col=vec3(0.);',
' float aa=clamp((1.-r)*Rs/1.5,0.,1.);',
' if(r<1.){',
'  vec2 d=vec2(.73,-.68); vec2 q=vec2(dot(p,d),dot(p,vec2(-d.y,d.x)));',
'  float ax=abs(q.x); float sd=sign(q.x);',
'  vec3 A=neb(vec2(q.x-t*(.06+.16*k),q.y*1.3));',
'  vec3 B=neb(vec2(-q.x-t*(.06+.16*k)+3.7,q.y*1.3));',
'  vec3 N=mix(B,A,smoothstep(-.12,.12,q.x)); float w=N.x,w2=N.y,rg=N.z;',
'  float width=.05+.75*ax*(.55+.45*k)*(.7+.6*w);',
'  float ext=.3+.75*k;',
'  float lobe=exp(-pow(q.y/width,2.))*smoothstep(ext,ext*.25,ax);',
'  float dn=lobe*(.25+1.1*w2)+rg*lobe*1.1;',
'  dn+=(.12+.3*k)*fbm(p*2.6+vec2(t*.02,0.))*smoothstep(1.05,.2,r)*smoothstep(.2,.7,w2);',
'  vec3 deep=vec3(.015,.035,.11);',
'  col=deep+vec3(.05,.22,.55)*smoothstep(.02,.5,dn)+vec3(.18,.62,.9)*smoothstep(.3,.95,dn)+vec3(.75,.9,1.)*smoothstep(.8,1.5,dn)*.75;\n  col+=vec3(.88,.84,1.)*lobe*exp(-ax*3.2)*(.35+.5*w2)*(.6+.4*k);',
'  float st=exp(-pow((q.y-.06*q.x-.04*sd*ax+.08*(w-.5))/(.02+.035*ax),2.))*smoothstep(ext*.9,.04,ax)*(.25+1.2*rg+.4*w2);',
'  col=mix(col,vec3(1.,.62,.45)*(.5+.6*dn),clamp(st*.7,0.,.7));',
'  float core=exp(-r*r/(.004+.01*k+.01*beat));',
'  col+=vec3(1.,.97,1.)*core*1.1+vec3(.85,.9,1.)*exp(-pow(q.y/.07,2.)-pow(ax/(.12+.12*k),2.))*.55;',
'  col*=1.-.3*exp(-pow(q.x/.03,2.)-pow(q.y/.1,2.));',
'  float s=h(floor(px/(2.*dpr))); col+=vec3(.9,.95,1.)*step(.993,s)*(.55+.45*sin(t*2.+s*80.))*(1.-lobe);',
'  col+=vec3(.2,.7,.97)*pow(smoothstep(.6,1.,r),2.)*.55;',
'  vec2 hp=p-vec2(-.38,-.5); col+=vec3(.9,.95,1.)*exp(-dot(hp,hp)/.03)*.12;',
'  col+=vec3(.5,.85,1.)*smoothstep(1.5/Rs*dpr*1.5,0.,1.-r)*.6;',
' }',
' float g=exp(-max(r-1.,0.)*(5.5-1.5*k))*(.28+.32*k+.25*beat*8.);',
' vec3 gc=vec3(.22,.74,.97);',
' gl_FragColor=vec4(col*aa+gc*g*(1.-aa),aa+g*(1.-aa));',
'}'].join('\n');

  function makeNebula(cv) {
    const gl = cv.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false });
    if (!gl) return null;
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, shader(gl.VERTEX_SHADER, 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
    gl.attachShader(pr, shader(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(pr); gl.useProgram(pr);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'a');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const U = {};
    for (const n of ['res', 't', 'k', 'beat', 'R', 'cy', 'dpr']) U[n] = gl.getUniformLocation(pr, n);
    return (o) => {
      gl.viewport(0, 0, cv.width, cv.height);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(U.res, cv.width, cv.height);
      gl.uniform1f(U.t, o.t); gl.uniform1f(U.k, o.k); gl.uniform1f(U.beat, o.beat);
      gl.uniform1f(U.R, cv.width / 2); gl.uniform1f(U.cy, cv.height / 2); gl.uniform1f(U.dpr, o.dpr);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
  }
  let drawNebula = null;
  try { drawNebula = makeNebula(orbCanvas); } catch (e) { console.warn('nebula: no WebGL, plain orb', e); }

  // Keep a canvas's pixels matched to its size on screen (the orb changes size per view).
  function fit(cv) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
    if (w && h && (cv.width !== w || cv.height !== h)) { cv.width = w; cv.height = h; }
    return dpr;
  }

  // ── sound level ────────────────────────────────────────────────────────
  // A stand-in voice shape (syllables and pauses) for when no real level is given,
  // e.g. while a typed reply streams in.
  function standIn(t) {
    const syl = Math.max(0, Math.sin(t * 8.5)) * (0.55 + 0.45 * Math.sin(t * 2.3));
    const phrase = Math.sin(t * 0.9) > -0.6 ? 1 : 0.15;
    return Math.min(1, (0.25 + syl * 0.85) * phrase);
  }
  function levelNow(t) {
    if (activity !== 'speaking' && activity !== 'listening') return 0;
    const real = levelSource ? levelSource() : null;
    if (typeof real === 'number') return Math.max(0, Math.min(1, real));
    return activity === 'speaking' ? standIn(t) : 0.2;
  }

  // ── voice line ─────────────────────────────────────────────────────────
  let waveAmp = 0.05;
  function drawWave(t, dt, lv) {
    if (!waveCanvas.clientWidth) return;
    fit(waveCanvas);
    const ctx = waveCanvas.getContext('2d'), W = waveCanvas.width, H = waveCanvas.height, cy = H / 2;
    const target = activity === 'speaking' ? 0.4 + 0.6 * lv : activity === 'listening' ? 0.08 + 0.5 * lv : 0.03;
    waveAmp += (target - waveAmp) * Math.min(1, dt * 8);
    ctx.clearRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';
    for (let w = 0; w < 7; w++) {
      const col = w % 2 ? '167,139,250' : '56,189,248';
      const g = ctx.createLinearGradient(0, 0, W, 0);
      g.addColorStop(0, `rgba(${col},0)`); g.addColorStop(0.5, `rgba(${col},${0.95 - w * 0.1})`); g.addColorStop(1, `rgba(${col},0)`);
      ctx.strokeStyle = g; ctx.shadowColor = `rgba(${col},.9)`; ctx.shadowBlur = 10; ctx.lineWidth = Math.max(1, 3 - w * 0.3);
      const A = H * 0.47 * waveAmp * (1 - w * 0.09), fr = Math.PI * 2 / (W * (0.27 - w * 0.02)), ph = t * (2.6 + w * 0.7) + w * 1.4;
      ctx.beginPath();
      for (let x = 0; x <= W; x += 4) {
        const win = Math.exp(-(((x - W / 2) / (W * 0.3)) ** 2));
        const y = cy + A * win * Math.sin(x * fr - ph) * (0.75 + 0.25 * Math.sin(t * 1.3 + w));
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
    for (let d = 0; d < 70; d++) {
      const dx = (d * 97.3 + t * 40) % W, wn = Math.exp(-(((dx - W / 2) / (W * 0.32)) ** 2));
      const dy = cy + Math.sin(dx * 0.031 - t * 2.6 + d) * H * 0.42 * waveAmp * wn + Math.sin(d * 12.9) * H * 0.12 * (0.3 + waveAmp);
      ctx.fillStyle = `rgba(186,230,253,${(0.25 + 0.5 * wn).toFixed(2)})`;
      ctx.fillRect(dx, dy, 2, 2);
    }
    // a soft light behind the mic in the middle of the line
    const rg = ctx.createRadialGradient(W / 2, cy, 0, W / 2, cy, H * 0.5);
    rg.addColorStop(0, `rgba(56,189,248,${(0.25 + 0.4 * waveAmp).toFixed(2)})`); rg.addColorStop(1, 'rgba(56,189,248,0)');
    ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(W / 2, cy, H * 0.5, 0, Math.PI * 2); ctx.fill();
    if (activity === 'thinking') {
      const pr = H * 0.35, px = ((t * 0.6) % 1) * W, pg = ctx.createRadialGradient(px, cy, 0, px, cy, pr);
      pg.addColorStop(0, 'rgba(224,242,254,.9)'); pg.addColorStop(1, 'rgba(56,189,248,0)');
      ctx.fillStyle = pg; ctx.beginPath(); ctx.arc(px, cy, pr, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  // ── one loop for both ──────────────────────────────────────────────────
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let k = LOOK.idle.k, flowT = 10, last = performance.now();
  function frame(now) {
    requestAnimationFrame(frame);
    if (document.hidden) { last = now; return; }
    const still = reduceMotion.matches;
    const dt = still ? 0 : Math.min(0.05, (now - last) / 1000); last = now;
    const t = still ? 3 : now / 1000;
    const look = LOOK[activity] || LOOK.idle, lv = levelNow(t);
    k += (look.k + lv * 0.18 - k) * Math.min(1, dt * 3);
    flowT += dt * look.flow * (1 + lv * 0.6);
    if (drawNebula && orbCanvas.clientWidth) {
      const dpr = fit(orbCanvas);
      const beat = (0.5 - 0.5 * Math.cos(2 * Math.PI * t / look.period)) * (activity === 'thinking' ? 0.012 : 0.006) + lv * 0.006;
      drawNebula({ t: flowT, k, beat, dpr });
    }
    drawWave(t, dt, lv);
  }
  requestAnimationFrame(frame);

  window.jarvisVisuals = Object.freeze({
    setActivity(a) { activity = LOOK[a] ? a : 'idle'; },
    // fn() returns the current sound level 0..1, or null when there is none.
    setLevelSource(fn) { levelSource = typeof fn === 'function' ? fn : null; },
  });
})();
