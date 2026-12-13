/**
 * Rules for Dan's hands on the PC (Windows-MCP, docs/pc-control.md): what a
 * Windows-MCP Snapshot says is on screen, which apps Dan may touch, and which
 * clicks, typing and keys need a fresh yes on the orb even inside a session.
 * Pure functions, no DSH imports, so they are unit tested directly
 * (test/pc-policy.test.mjs). Written against Windows-MCP 0.9.1's text format.
 *
 * The PC adds its own walls before any of this: Windows-MCP runs with only the
 * phase-1 tools, and the processes in PC_HIDDEN_PROCESSES are left out of its
 * UI Automation tree altogether, so they never get a label Dan could click.
 */

/** One element from a Snapshot's UI tree, with the window it sits in. */
export interface PcElement {
  /** Windows-MCP's label for this snapshot (Click/Type take it). */
  label: number
  x: number
  y: number
  /** Control type, lower case: button, edit, menuitem, document... */
  ctrl: string
  name: string
  /** The innermost window (a dialog has its own). */
  window: string
  /** The top-level window it belongs to. */
  top: string
  password: boolean
  focused: boolean
  value?: string
}

export interface PcSnapshot {
  focused: string | undefined
  windows: string[]
  elements: PcElement[]
  truncated: boolean
}

/** Apps Dan may use in phase 1 (Start Menu names). JARVIS_PC_APPS replaces the list. */
export const DEFAULT_PC_APPS = ['Notepad', 'Calculator', 'Paint', 'Sticky Notes'] as const

/**
 * Processes the PC hides from Windows-MCP (WINDOWS_MCP_EXCLUDE_PROCESSES, set by the app):
 * Dan's own app (he must never click his own cards), shells, system tools, browsers and
 * password managers. Listed here too so the docs and the tests name one list.
 */
export const PC_HIDDEN_PROCESSES = [
  'dan.exe', 'jarvis.exe', 'msedgewebview2.exe',
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'WindowsTerminal.exe', 'OpenConsole.exe', 'conhost.exe', 'wsl.exe', 'bash.exe',
  'regedit.exe', 'mmc.exe', 'Taskmgr.exe', 'SecHealthUI.exe', 'SystemSettings.exe', 'control.exe', 'msconfig.exe', 'UserAccountControlSettings.exe',
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe',
  '1Password.exe', 'Bitwarden.exe', 'KeePass.exe', 'KeePassXC.exe', 'Dashlane.exe', 'LastPass.exe',
  'Tailscale-IPN.exe', 'tailscale-ipn.exe',
] as const

/** Window titles of dialogs where every action asks first (file pickers, confirmations). */
const DIALOG_TITLES = /^(save|save as|open|browse|select|choose|print|page setup|replace|confirm|delete|warning|security|user account control|properties|options|settings|export|import|upload|download)\b/i

/** Element names whose click always asks first. */
const RISKY_NAME = /\b(send|buy|pay|purchase|order|checkout|delete|remove|erase|clear all|sign ?in|log ?in|sign ?out|log ?out|submit|install|uninstall|update|allow|confirm|accept|agree|ok|yes|save|save as|open|browse|upload|download|share|publish|post|print|format (?:disk|drive)|reset|empty|discard|don'?t save|replace|overwrite|run|exit|close|quit|move to|copy to|rename)\b/i

/** Keys Dan may press inside a session without another card. */
export const SAFE_KEYS = new Set([
  'enter', 'tab', 'shift+tab', 'escape', 'esc', 'backspace', 'delete', 'space',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  'ctrl+home', 'ctrl+end', 'shift+up', 'shift+down', 'shift+left', 'shift+right', 'shift+home', 'shift+end',
  'ctrl+left', 'ctrl+right',
  'ctrl+a', 'ctrl+c', 'ctrl+x', 'ctrl+v', 'ctrl+z', 'ctrl+y', 'ctrl+b', 'ctrl+i', 'ctrl+u', 'ctrl+f', 'ctrl+n',
  'ctrl+plus', 'ctrl+minus', 'ctrl+0', 'f3',
])

/** Keys that ask first (they can save, print, close or open files). */
export const CARD_KEYS = new Set(['ctrl+s', 'ctrl+shift+s', 'ctrl+o', 'ctrl+p', 'ctrl+w', 'alt+f4', 'f12', 'ctrl+h'])

/** Never, even with a card: they leave the session's app or reach the system. */
const NEVER_KEY = /(^|\+)(win|meta|super|cmd)(\+|$)|ctrl\+alt|ctrl\+shift\+esc|alt\+tab|alt\+esc|ctrl\+esc|^alt$|^f10$/i

export type KeyVerdict = { ok: true; card: boolean; key: string } | { ok: false; reason: string }

/** Normalise a shortcut ("Ctrl + S" -> "ctrl+s") and say whether Dan may press it. */
export function checkKey(raw: string): KeyVerdict {
  const key = raw.toLowerCase().replace(/\s+/g, '').replace(/control/g, 'ctrl').replace(/return/g, 'enter')
  if (key === '' || key.length > 30) return { ok: false, reason: 'no key given' }
  if (NEVER_KEY.test(key)) return { ok: false, reason: `${raw} could leave the app or reach Windows itself, so it is never allowed` }
  if (SAFE_KEYS.has(key)) return { ok: true, card: false, key }
  if (CARD_KEYS.has(key)) return { ok: true, card: true, key }
  if (/^[a-z0-9]$/.test(key) || /^shift\+[a-z0-9]$/.test(key)) return { ok: true, card: false, key }
  return { ok: false, reason: `${raw} is not on the list of keys Dan may press` }
}

/** The apps Dan may use: JARVIS_PC_APPS (comma separated) or the default list. */
export function pcApps(raw: string | undefined): string[] {
  const list = (raw ?? '').split(',').map(s => s.trim()).filter(s => s !== '' && s.length <= 60)
  return list.length > 0 ? list : [...DEFAULT_PC_APPS]
}

/** Which allowed app a top-level window title belongs to ("Untitled - Notepad" -> Notepad). */
export function appOf(title: string, apps: readonly string[]): string | undefined {
  const t = title.trim().toLowerCase()
  for (const app of apps) {
    const a = app.toLowerCase()
    if (t === a || t.endsWith(` - ${a}`) || t.endsWith(` – ${a}`) || t.startsWith(`${a} - `) || t.startsWith(`${a} – `)) return app
  }
  return undefined
}

/** True for dialog windows where every action asks first. */
export function isDialog(title: string): boolean {
  return DIALOG_TITLES.test(title.trim())
}

/** True for a name whose click asks first. */
export function isRiskyName(name: string): boolean {
  return RISKY_NAME.test(name)
}

/** The first data row's Name column of a tabulate "simple" table that follows `heading`. */
function tableNames(text: string, heading: string): string[] {
  const at = text.indexOf(`${heading}\n`)
  if (at < 0) return []
  const all = text.slice(at + heading.length + 1).split('\n')
  // The table ends at the first blank line ("No active window found" is no table at all).
  const end = all.findIndex(l => l.trim() === '')
  const lines = end < 0 ? all : all.slice(0, end)
  const dash = lines.findIndex(l => /^-{2,}/.test(l.trim()))
  if (dash < 0) return []
  // The Name column is as wide as its run of dashes.
  const width = (/^-+/.exec(lines[dash]!.trimStart())?.[0].length) ?? 0
  const names: string[] = []
  for (const line of lines.slice(dash + 1)) {
    if (line.trim() === '') break
    names.push(line.slice(0, width).trim())
  }
  return names
}

const ELEMENT = /\[#(\d+)\] \((-?\d+),(-?\d+)\) (\S+) "(.*?)"  \[action: [^\]]*\](.*)$/
const WINDOW = /window "(.*)"\s*$/

/** Read a Windows-MCP Snapshot's text. */
export function parseSnapshot(text: string): PcSnapshot {
  const focusedRow = tableNames(text, 'Focused Window:')[0]
  const windows = tableNames(text, 'Opened Windows:')
  const elements: PcElement[] = []
  const treeAt = text.indexOf('UI Tree:\n')
  // Windows by indent: an element belongs to the nearest window above it with a smaller indent.
  const stack: Array<{ indent: number; name: string }> = []
  if (treeAt >= 0) {
    for (const line of text.slice(treeAt + 9).split('\n')) {
      const indent = line.search(/[^ │├└─]/)
      const win = WINDOW.exec(line)
      if (win !== null && !ELEMENT.test(line)) {
        while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
        stack.push({ indent, name: win[1]! })
        continue
      }
      const m = ELEMENT.exec(line)
      if (m === null) continue
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
      const meta = m[6] ?? ''
      const value = /\[value:"(.*?)"\]/.exec(meta)?.[1]
      elements.push({
        label: Number(m[1]), x: Number(m[2]), y: Number(m[3]), ctrl: m[4]!.toLowerCase(), name: m[5]!,
        window: stack[stack.length - 1]?.name ?? '', top: stack[0]?.name ?? '',
        password: meta.includes('[password]'), focused: meta.includes('[focused]'),
        ...(value === undefined ? {} : { value }),
      })
    }
  }
  return {
    focused: focusedRow === undefined || focusedRow === '' ? undefined : focusedRow,
    windows,
    elements,
    truncated: text.includes('[truncated:'),
  }
}

export type FindResult = { ok: true; element: PcElement } | { ok: false; reason: string }

/**
 * Find an element by its name in an allowed window: an exact name first, then one that
 * contains the words. `control` narrows it (button, edit, menuitem...). More than one
 * match is refused with the choices, never guessed.
 */
export function findElement(snap: PcSnapshot, name: string, apps: readonly string[], control?: string): FindResult {
  const want = name.trim().toLowerCase()
  if (want === '') return { ok: false, reason: 'no element name given' }
  const allowed = snap.elements.filter(e => appOf(e.top, apps) !== undefined)
  const typed = control === undefined || control.trim() === '' ? allowed : allowed.filter(e => e.ctrl === control.trim().toLowerCase())
  const exact = typed.filter(e => e.name.trim().toLowerCase() === want)
  const pool = exact.length > 0 ? exact : typed.filter(e => e.name.toLowerCase().includes(want))
  if (pool.length === 1) return { ok: true, element: pool[0]! }
  // Prefer the focused window when the name is in more than one.
  const inFocus = pool.filter(e => e.top === snap.focused || e.window === snap.focused)
  if (inFocus.length === 1) return { ok: true, element: inFocus[0]! }
  if (pool.length === 0) {
    const elsewhere = snap.elements.some(e => e.name.toLowerCase().includes(want))
    return { ok: false, reason: elsewhere ? `"${name}" is only in a window Dan may not use` : `no element called "${name}" is on screen` }
  }
  const choices = pool.slice(0, 6).map(e => `${e.ctrl} "${e.name}" in ${e.window}`).join('; ')
  return { ok: false, reason: `more than one element matches "${name}": ${choices}. Name it exactly, or give its control type` }
}

/** Why this action needs a fresh card even inside a session, or undefined. */
export function actionCardReason(kind: 'click' | 'type', el: PcElement): string | undefined {
  if (isDialog(el.window)) return `it is in the "${el.window}" dialog`
  if (kind === 'type' && el.password) return 'it is a password field'
  if (kind === 'click' && isRiskyName(el.name)) return `"${el.name}" can save, send, delete or open something`
  return undefined
}

/** A short view of the screen for Dan: the focused window's elements, the others by title. */
export function describeScreen(snap: PcSnapshot, apps: readonly string[], max = 80): string {
  const focusApp = snap.focused === undefined ? undefined : appOf(snap.focused, apps)
  const lines: string[] = []
  lines.push(snap.focused === undefined
    ? 'Focused window: none Dan may see.'
    : focusApp === undefined ? 'Focused window: an app Dan may not use.' : `Focused window: ${snap.focused} (${focusApp})`)
  const shown = snap.elements.filter(e => focusApp !== undefined && appOf(e.top, apps) === focusApp)
  if (shown.length > 0) {
    lines.push('Elements (name them to pc_click / pc_type):')
    for (const e of shown.slice(0, max)) {
      const bits = [`${e.ctrl} "${e.name}"`]
      if (e.window !== e.top) bits.push(`in ${e.window}`)
      if (e.focused) bits.push('[focused]')
      if (e.password) bits.push('[password]')
      if (e.value !== undefined && !e.password) bits.push(`value: "${e.value.slice(0, 200)}"`)
      lines.push(`- ${bits.join(' ')}`)
    }
    if (shown.length > max) lines.push(`… and ${shown.length - max} more.`)
  }
  // Other windows: titles only for apps Dan may use (a mail or document title can be private).
  const others = snap.windows.filter(w => w !== snap.focused)
  const mine = others.filter(w => appOf(w, apps) !== undefined).slice(0, 12)
  const rest = others.length - others.filter(w => appOf(w, apps) !== undefined).length
  if (mine.length > 0 || rest > 0) {
    lines.push(`Other windows: ${[...mine, ...(rest > 0 ? [`${rest} other window${rest === 1 ? '' : 's'} Dan may not use`] : [])].join('; ')}`)
  }
  if (snap.truncated) lines.push('(The screen has more elements than were read.)')
  return lines.join('\n')
}

/** Windows-MCP's answers that mean the user has the desktop (takeover or a refused consent). */
export function userTookOver(text: string): boolean {
  return /\bUSER_CONTROL\b|\bCONTROL_DENIED\b/.test(text)
}

/** A pc.control frame's address must be plain http to a tailnet (100.64/10) address on a high port. */
export function checkPcUrl(raw: string): boolean {
  const m = /^http:\/\/100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{4,5})\/mcp$/.exec(raw)
  if (m === null) return false
  const [b, c, d, port] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  return b >= 64 && b <= 127 && c <= 255 && d <= 255 && port >= 1024 && port <= 65535
}
