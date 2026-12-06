// What the PC panel (panel.js) and the phone card (phone.js) share: one artifact shown
// in a sandboxed <iframe>, its versions, Preview/Code, copy, download and the network
// switch. The frame's page comes from the app's artifact: scheme (artifact.rs); this
// script never puts artifact content into its own page.
window.DanArtifact = (() => {
  const { invoke, convertFileSrc } = window.__TAURI__.core
  // http://artifact.localhost/ on Windows and Android, artifact://localhost/ elsewhere.
  const base = (() => {
    const b = convertFileSrc('', 'artifact')
    return b.endsWith('/') ? b : `${b}/`
  })()
  const TYPE_LABEL = { html: 'HTML', react: 'React', markdown: 'Document', svg: 'SVG', mermaid: 'Diagram', code: 'Code' }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const t = document.createElement('textarea')
      t.value = text
      t.style.position = 'fixed'
      t.style.opacity = '0'
      document.body.append(t)
      t.select()
      document.execCommand('copy')
      t.remove()
    }
  }

  class View {
    /**
     * @param {HTMLIFrameElement} frame  must carry sandbox="allow-scripts" and nothing more
     * @param {string|undefined} windowId  the phone names its card; a PC panel is its own window
     * @param {(text: string, bad?: boolean) => void} toast
     */
    constructor(frame, windowId, toast) {
      if (frame.getAttribute('sandbox') !== 'allow-scripts') throw new Error('artifact frame must be sandboxed')
      this.frame = frame
      this.windowId = windowId
      this.toast = toast
      this.info = null
      this.version = 0
      this.view = 'preview'
      this.loads = 0
      this.nonce = 0
      // One load per page we ask for. Another means the artifact navigated its frame
      // somewhere else (a link, location = ...): put it back.
      frame.addEventListener('load', () => {
        this.loads += 1
        if (this.loads > 1 && this.info) {
          this.toast('The artifact tried to open another page. It was put back.', true)
          this.show()
        }
      })
    }

    args(extra = {}) {
      return this.windowId === undefined ? extra : { windowId: this.windowId, ...extra }
    }

    /** Read the artifact again (Dan sent a new version): show the newest. */
    async refresh() {
      const info = await invoke('artifact_info', this.args())
      const grew = !this.info || info.latest !== this.info.latest
      this.info = info
      if (grew || !info.versions.includes(this.version)) this.version = info.latest
      this.show()
      return info
    }

    show() {
      if (!this.info) return
      this.loads = 0
      this.nonce += 1
      this.frame.src = `${base}v/${encodeURIComponent(this.info.windowId)}/${this.version}/${this.view}?r=${this.nonce}`
    }

    get versions() { return this.info?.versions ?? [] }
    get index() { return this.versions.indexOf(this.version) }
    get typeLabel() { return TYPE_LABEL[this.info?.type] ?? 'Artifact' }
    versionLabel() {
      const n = this.versions.length
      return n <= 1 ? `v${this.version}` : `v${this.version} of ${this.info.latest}`
    }

    step(delta) {
      const i = this.index + delta
      if (i < 0 || i >= this.versions.length) return false
      this.version = this.versions[i]
      this.show()
      return true
    }

    setView(view) {
      this.view = view === 'code' ? 'code' : 'preview'
      this.show()
    }

    async copy() {
      try {
        await copyText(await invoke('artifact_source', this.args({ version: this.version })))
        this.toast(`Copied v${this.version}.`)
      } catch (e) {
        this.toast(String(e), true)
      }
    }

    async download() {
      try {
        const path = await invoke('artifact_download', this.args({ version: this.version }))
        this.toast(`Saved to ${path}`)
      } catch (e) {
        this.toast(String(e), true)
      }
    }

    async toggleNetwork() {
      try {
        const on = await invoke('artifact_network', this.args({ allow: !this.info.network }))
        this.info.network = on
        this.toast(on ? 'This artifact may now use the internet.' : 'Network off for this artifact.')
        this.show()
        return on
      } catch (e) {
        this.toast(String(e), true)
        return this.info.network
      }
    }
  }

  return { View, copyText, base }
})()
