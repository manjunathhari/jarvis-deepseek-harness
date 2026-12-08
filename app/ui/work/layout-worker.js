// The Work window's layout worker: loads work.wasm (app/work-wasm, the same Rust as the
// server's jarvis-workmap) and answers {id, fn, args} with {id, ok, value|error}. Running here
// keeps the window's own thread free to draw, however big the brain.
let exports = null;
const enc = new TextEncoder();
const dec = new TextDecoder();
const ready = (async () => {
  const res = await fetch('work.wasm');
  if (!res.ok) throw new Error(`work.wasm: HTTP ${res.status}`);
  exports = (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports;
})();

function call(fn, args) {
  const bytes = enc.encode(JSON.stringify({ fn, ...args }));
  const ptr = exports.wm_alloc(bytes.length);
  new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  const packed = exports.wm_call(ptr, bytes.length);
  exports.wm_free(ptr, bytes.length);
  const outPtr = Number(packed >> 32n);
  const outLen = Number(packed & 0xffffffffn);
  const text = dec.decode(new Uint8Array(exports.memory.buffer, outPtr, outLen).slice());
  exports.wm_free(outPtr, outLen);
  return JSON.parse(text);
}

self.onmessage = async ({ data }) => {
  try {
    await ready;
    const a = call(data.fn, data.args ?? {});
    self.postMessage(a.ok ? { id: data.id, ok: true, value: a.value } : { id: data.id, ok: false, error: a.error });
  } catch (e) {
    self.postMessage({ id: data.id, ok: false, error: String(e?.message ?? e) });
  }
};
