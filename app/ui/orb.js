// The orb page. It never sees the device token or the network: it calls a few
// Rust commands and listens for events.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const wrap = $('wrap'), reply = $('reply'), statusEl = $('status');
let currentRequest = null;
let pendingApproval = null;

const STATUS_TEXT = {
  'needs-setup': 'Not set up yet',
  connecting: 'Connecting…',
  online: 'Online',
  offline: 'Server unreachable, retrying…',
  refused: 'Device token refused. Click ⚙ to fix it',
};

function setMode(mode) {
  wrap.classList.remove('idle', 'thinking', 'speaking', 'offline', 'asking');
  wrap.classList.add(mode);
  window.jarvisGalaxySpeed(mode === 'thinking' ? 0.012 : mode === 'speaking' ? 0.006 : 0.0025);
}

function showStatus(status) {
  statusEl.textContent = STATUS_TEXT[status] ?? status;
  $('setup').hidden = status !== 'needs-setup' && status !== 'refused';
  $('box').hidden = status === 'needs-setup';
  if (status === 'offline' || status === 'connecting' || status === 'refused') setMode('offline');
  else if (!currentRequest) setMode('idle');
}

async function send(text) {
  if (!text.trim()) return;
  if (currentRequest) await invoke('cancel', { requestId: currentRequest });
  reply.textContent = '';
  try {
    currentRequest = await invoke('say', { text });
    setMode('thinking');
  } catch (error) {
    reply.textContent = String(error);
  }
}

$('box').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('input').value;
  $('input').value = '';
  send(text);
});

// Esc (or a tap on the orb while it talks) stops Jarvis mid-sentence.
function stop() {
  if (currentRequest) invoke('cancel', { requestId: currentRequest });
}
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') stop(); });
$('orb').addEventListener('click', () => (currentRequest ? stop() : $('input').focus()));

function answer(approve) {
  if (!pendingApproval) return;
  invoke('answer_approval', { approvalId: pendingApproval, approve });
  pendingApproval = null;
  $('approval').hidden = true;
  setMode(currentRequest ? 'thinking' : 'idle');
}
$('approve').addEventListener('click', () => answer(true));
$('reject').addEventListener('click', () => answer(false));

$('setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('setup-error').textContent = '';
  try {
    await invoke('save_settings', { serverUrl: $('server-url').value, deviceToken: $('device-token').value });
    $('device-token').value = '';
  } catch (error) {
    $('setup-error').textContent = String(error);
  }
});
$('gear').addEventListener('click', () => { $('setup').hidden = !$('setup').hidden; });

listen('jarvis-status', (event) => showStatus(event.payload));

listen('jarvis-frame', ({ payload: f }) => {
  switch (f.type) {
    case 'turn.start':
      if (f.requestId === currentRequest) setMode('thinking');
      break;
    case 'text':
      if (f.requestId !== currentRequest) break;
      setMode('speaking');
      reply.textContent += f.delta;
      reply.scrollTop = reply.scrollHeight;
      break;
    case 'turn.end':
      if (f.requestId !== currentRequest) break;
      currentRequest = null;
      if (f.status === 'failed') reply.textContent += (reply.textContent ? '\n' : '') + `(Something went wrong: ${f.error?.message ?? 'unknown error'})`;
      if (f.status === 'cancelled') reply.textContent += ' …';
      setMode('idle');
      break;
    case 'approval.request':
      pendingApproval = f.approvalId;
      $('approval-reason').textContent = f.reason;
      $('approval').hidden = false;
      setMode('asking');
      break;
    case 'approval.closed':
      if (pendingApproval === f.approvalId) {
        pendingApproval = null;
        $('approval').hidden = true;
        setMode(currentRequest ? 'thinking' : 'idle');
      }
      break;
    case 'busy':
      reply.textContent = 'Still working on the last request. Press Esc to stop it.';
      break;
    case 'error':
      reply.textContent = f.message;
      if (f.requestId && f.requestId === currentRequest) { currentRequest = null; setMode('idle'); }
      break;
  }
});

invoke('link_status').then(showStatus);
