// The Morning Room's rules as WebAssembly (app/morning-wasm, the same Rust core the
// server uses): clean a window's data before drawing it, and work out tile changes
// (a drag, a resize, expand...) instantly on this device. No generated glue: the module
// takes a JSON request and returns a JSON answer (see app/morning-wasm/src/lib.rs).
(function () {
  let exports = null;
  let loading = null;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  /** Load the module once. The page works without it (plain drawing, no hand changes). */
  function load(base = '') {
    loading ??= (async () => {
      const res = await fetch(`${base}morning.wasm`);
      if (!res.ok) throw new Error(`morning.wasm: HTTP ${res.status}`);
      const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
      exports = instance.exports;
    })();
    return loading;
  }

  /** One request: {fn, ...args} in, the value out (throws with the core's reason). */
  function call(fn, args = {}) {
    if (!exports) throw new Error('the Morning Room core is not loaded');
    const bytes = enc.encode(JSON.stringify({ fn, ...args }));
    const ptr = exports.mr_alloc(bytes.length);
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    const packed = exports.mr_call(ptr, bytes.length);
    exports.mr_free(ptr, bytes.length);
    const outPtr = Number(packed >> 32n);
    const outLen = Number(packed & 0xffffffffn);
    const text = dec.decode(new Uint8Array(exports.memory.buffer, outPtr, outLen).slice());
    exports.mr_free(outPtr, outLen);
    const answer = JSON.parse(text);
    if (!answer.ok) throw new Error(answer.error);
    return answer.value;
  }

  window.MorningCore = { load, call, get ready() { return exports !== null; } };
})();
