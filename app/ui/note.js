// A task window. Content is shown as plain text only; this page has no access
// to the brain, the files on the PC, or the network.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

async function load() {
  try {
    const w = await invoke('window_content');
    document.getElementById('title').textContent = w.title;
    document.getElementById('content').textContent = w.content;
  } catch {
    document.getElementById('content').textContent = 'This window has no content.';
  }
}
listen('content-updated', load);
load();
