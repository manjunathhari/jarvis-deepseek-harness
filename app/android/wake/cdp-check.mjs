// Emulator check of the wake phrase listener (DanWake.kt), through the debug build's web view:
// start it from the page as voice.js does, let it hear the emulator's (silent) microphone for a
// few seconds, read its stats, stop it. Proves the model loads from the app's assets and the
// native library runs on Android. Prints one line "wake: ..." and exits 1 when it did not work.
// Usage: node cdp-check.mjs <devtools http base, e.g. http://127.0.0.1:9222>
const base = process.argv[2] ?? 'http://127.0.0.1:9222';
const pages = await (await fetch(`${base}/json`)).json();
const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
if (!page) { console.log('wake: no page to talk to'); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
let id = 0;
const waiting = new Map();
ws.onmessage = (m) => { const r = JSON.parse(m.data); waiting.get(r.id)?.(r); waiting.delete(r.id); };
const run = (expression) => new Promise((ok) => {
  const n = ++id;
  waiting.set(n, (r) => ok(r.result?.result?.value));
  ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = await run("typeof window.DanAndroid?.wakeListen === 'function'");
if (!has) { console.log('wake: the app has no wake listener'); process.exit(1); }
const started = await run('window.DanAndroid.wakeListen(true)');
await sleep(6000);
const stats = JSON.parse(await run('window.DanAndroid.wakeStats()'));
await run('window.DanAndroid.wakeListen(false)');
const after = JSON.parse(await run('window.DanAndroid.wakeStats()'));
ws.close();
const ok = started === true && stats.on === true && stats.error === null && stats.audioMin > 0 && after.on === false;
console.log(`wake: started=${started} on=${stats.on} audioMin=${stats.audioMin} cpuPct=${stats.cpuPct} error=${stats.error} stopped=${after.on === false} -> ${ok ? 'ok' : 'FAILED'}`);
process.exit(ok ? 0 : 1);
