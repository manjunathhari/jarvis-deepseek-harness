// Renders one version of one artifact inside the sandboxed frame.
//
// This page runs with an opaque origin (iframe sandbox="allow-scripts", no
// allow-same-origin) and a Content-Security-Policy from the app that blocks the
// network unless the user allowed it for this artifact. It has no Tauri API, no
// access to the panel around it, Dan's folder, memory or keys. Libraries come
// from the app itself (/lib/...), never from the internet.
(() => {
  'use strict'
  const data = JSON.parse(document.getElementById('artifact-data').textContent)
  const type = String(data.type || 'code')
  const content = String(data.content ?? '')
  const view = data.view === 'code' ? 'code' : 'preview'

  const root = () => document.getElementById('root')

  function load(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.src = src
      s.onload = resolve
      s.onerror = () => reject(new Error(`Could not load ${src}`))
      document.head.append(s)
    })
  }
  function stylesheet(href) {
    const l = document.createElement('link')
    l.rel = 'stylesheet'
    l.href = href
    document.head.append(l)
  }
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }

  function showError(title, error) {
    const box = document.createElement('div')
    box.className = 'artifact-error'
    const b = document.createElement('b')
    b.textContent = title
    box.append(b, document.createTextNode(error instanceof Error ? error.message : String(error)))
    const r = root()
    if (r) r.prepend(box)
    else document.body.prepend(box)
  }
  window.addEventListener('error', (e) => showError('The artifact hit an error', e.error ?? e.message))
  window.addEventListener('unhandledrejection', (e) => showError('The artifact hit an error', e.reason))

  const LANG = { react: 'javascript', html: 'xml', svg: 'xml', markdown: 'markdown', mermaid: 'plaintext' }

  function highlight(text, language) {
    const hljs = window.hljs
    if (!hljs) return escapeHtml(text)
    try {
      if (language && hljs.getLanguage(language)) return hljs.highlight(text, { language, ignoreIllegals: true }).value
      return hljs.highlightAuto(text).value
    } catch {
      return escapeHtml(text)
    }
  }

  async function renderCode(text, language) {
    await load('/lib/highlight.js')
    stylesheet('/lib/highlight.css')
    // Highlight the whole text, then split it into numbered lines (spans never cross a line:
    // close and reopen them at each line break).
    const html = highlight(text, language)
    const lines = []
    let open = []
    for (const raw of html.split('\n')) {
      const line = open.join('') + raw
      for (const m of raw.matchAll(/<span[^>]*>|<\/span>/g)) {
        if (m[0] === '</span>') open.pop()
        else open.push(m[0])
      }
      lines.push(line + '</span>'.repeat(open.length))
    }
    const rows = lines.map((l, i) => `<tr><td class="n">${i + 1}</td><td class="hljs-line">${l || ' '}</td></tr>`).join('')
    const pre = document.createElement('div')
    pre.className = 'code hljs wrap'
    pre.innerHTML = `<table>${rows}</table>`
    root().replaceChildren(pre)
  }

  async function renderMarkdown(text) {
    await Promise.all([load('/lib/marked.js'), load('/lib/highlight.js')])
    stylesheet('/lib/highlight.css')
    let diagrams = 0
    window.marked.use({
      gfm: true,
      renderer: {
        code({ text: code, lang }) {
          const language = (lang || '').trim().split(/\s+/)[0]
          if (language === 'mermaid') {
            diagrams++
            return `<pre class="mermaid">${escapeHtml(code)}</pre>`
          }
          return `<pre><code class="hljs">${highlight(code, language)}</code></pre>`
        },
      },
    })
    const doc = document.createElement('article')
    doc.className = 'doc'
    doc.innerHTML = window.marked.parse(text)
    root().replaceChildren(doc)
    if (diagrams > 0) {
      await load('/lib/mermaid.js')
      const mermaid = mermaidApi()
      mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' })
      await mermaid.run({ querySelector: '.doc pre.mermaid' })
    }
  }

  function mermaidApi() {
    const m = window.mermaid ?? window.__esbuild_esm_mermaid_nm?.mermaid
    return m?.default ?? m
  }

  async function renderMermaid(text) {
    await load('/lib/mermaid.js')
    const mermaid = mermaidApi()
    mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' })
    const { svg } = await mermaid.render('dan-diagram', text)
    const box = document.createElement('div')
    box.className = 'diagram'
    box.innerHTML = svg
    root().replaceChildren(box)
  }

  function renderSvg(text) {
    document.body.classList.add('light')
    const box = document.createElement('div')
    box.className = 'diagram'
    box.innerHTML = text
    root().replaceChildren(box)
  }

  async function renderReact(code) {
    document.body.classList.add('light')
    // Tailwind first, so its classes are ready when the component mounts.
    await load('/lib/tailwind.js')
    await load('/lib/react-runtime.js')
    const { modules, compile } = window.ArtifactRuntime
    const React = modules.react
    let compiled
    try {
      compiled = compile(code)
    } catch (error) {
      showError('The code does not compile', error)
      return
    }
    const module = { exports: {} }
    const require = (name) => {
      if (Object.prototype.hasOwnProperty.call(modules, name)) return modules[name]
      throw new Error(`"${name}" is not available here. Artifacts can import: ${Object.keys(modules).join(', ')}.`)
    }
    // eslint-disable-next-line no-new-func
    new Function('require', 'module', 'exports', 'React', compiled)(require, module, module.exports, React)
    const exported = module.exports
    const Component = exported.default ?? exported.App ?? Object.values(exported).find(v => typeof v === 'function')
    if (typeof Component !== 'function' && typeof Component !== 'object') {
      showError('Nothing to show', new Error('The code must export a React component, e.g. "export default function App() { ... }".'))
      return
    }
    class Boundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null } }
      static getDerivedStateFromError(error) { return { error } }
      render() {
        if (this.state.error) {
          return React.createElement('div', { className: 'artifact-error' },
            React.createElement('b', null, 'The component crashed'), String(this.state.error?.message ?? this.state.error))
        }
        return React.createElement(Component)
      }
    }
    modules['react-dom/client'].createRoot(root()).render(React.createElement(Boundary))
  }

  async function main() {
    document.documentElement.dataset.type = type
    if (view === 'code') {
      const language = type === 'code' ? (data.language || '') : LANG[type]
      return renderCode(content, language)
    }
    switch (type) {
      case 'markdown': return renderMarkdown(content)
      case 'mermaid': return renderMermaid(content)
      case 'svg': return renderSvg(content)
      case 'react': return renderReact(content)
      case 'code': return renderCode(content, data.language || '')
      default: return renderCode(content, '')
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    main().catch(error => showError(`Could not show this ${type} artifact`, error))
  })
})()
