// The PC's artifact panel (a task window docked beside the orb's chat).
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event
const $ = (id) => document.getElementById(id)

let toastTimer
function toast(text, bad = false) {
  const t = $('toast')
  t.textContent = text
  t.classList.toggle('bad', bad)
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { t.hidden = true }, bad ? 6000 : 3500)
}

const view = new window.DanArtifact.View($('frame'), undefined, toast)

function renderBar() {
  const info = view.info
  if (!info) return
  $('title').textContent = info.title
  $('title').title = `${info.title} · ${view.typeLabel}`
  document.title = `Jarvis · ${info.title}`
  $('versions').hidden = view.versions.length <= 1
  $('vlabel').textContent = view.versionLabel()
  $('prev').disabled = view.index <= 0
  $('next').disabled = view.index >= view.versions.length - 1
  $('tab-preview').setAttribute('aria-selected', String(view.view === 'preview'))
  $('tab-code').setAttribute('aria-selected', String(view.view === 'code'))
  $('save').hidden = !info.canSave
  $('network').setAttribute('aria-pressed', String(info.network))
  $('network').title = info.network
    ? 'Network: ON for this artifact. Click to turn it off'
    : 'Network: off. Click to let this artifact use the internet'
}

async function load() {
  try {
    await view.refresh()
  } catch (e) {
    toast(String(e), true)
  }
  renderBar()
}

$('prev').addEventListener('click', () => { view.step(-1); renderBar() })
$('next').addEventListener('click', () => { view.step(1); renderBar() })
$('tab-preview').addEventListener('click', () => { view.setView('preview'); renderBar() })
$('tab-code').addEventListener('click', () => { view.setView('code'); renderBar() })
$('copy').addEventListener('click', () => view.copy())
$('download').addEventListener('click', () => view.download())
$('network').addEventListener('click', async () => { await view.toggleNetwork(); renderBar() })
$('save').addEventListener('click', async () => {
  try {
    await invoke('artifact_save', { version: view.version })
    toast('Approve the save on the orb.')
  } catch (e) {
    toast(String(e), true)
  }
})
$('dock').addEventListener('click', () => {
  document.body.classList.remove('full')
  invoke('artifact_dock').catch(e => toast(String(e), true))
})
async function fullScreen() {
  try {
    const on = await invoke('artifact_fullscreen')
    document.body.classList.toggle('full', on)
  } catch (e) {
    toast(String(e), true)
  }
}
$('full').addEventListener('click', fullScreen)

document.addEventListener('keydown', (e) => {
  if (e.key === 'F11') { e.preventDefault(); fullScreen() }
  if (e.key === 'Escape' && document.body.classList.contains('full')) fullScreen()
  if (e.altKey && e.key === 'ArrowLeft') { view.step(-1); renderBar() }
  if (e.altKey && e.key === 'ArrowRight') { view.step(1); renderBar() }
})

listen('artifact-saved', ({ payload }) => toast(payload.message, !payload.ok))
// Dan sent a new version (or a new title): show the newest.
listen('content-updated', load)
load()

// No Windows title bar: the bar moves the window and holds its buttons (../winctl.js).
{
  const bar = document.querySelector('header.bar')
  window.DanWindow.moveBy(bar)
  const ctl = window.DanWindow.controls()
  if (ctl) bar.append(ctl)
}
