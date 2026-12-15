/**
 * Rules for Dan's hands on the PC (agent-desktop, docs/pc-control.md): which
 * apps Dan may touch, what the PC's trimmed answers say is on screen, and which
 * clicks and typing need a fresh yes on the orb even inside a session.
 * Pure functions, no DSH imports, so they are unit tested directly
 * (test/pc-policy.test.mjs). Written against agent-desktop 1.4.1 as the PC's
 * guard (app/dan-desk) trims it.
 *
 * The PC adds its own wall before any of this (dan-desk Guard): only the listed
 * tools and arguments, never headed input, only the four apps it knows (APPS there,
 * KNOWN_PC_APPS here) started from Windows' own folders, never the processes in
 * PC_HIDDEN_PROCESSES, window ids only from its latest list, and refs only as it
 * sent them, used up by any action.
 */

/** An app Dan may use: the name Dan and the card use, how to start it, and its process names. */
export interface PcApp { name: string; launch: string; processes: string[] }

/** One window from the PC's window list (hidden apps already dropped by the PC). */
export interface PcWindow {
  id: string
  /** Process name, e.g. notepad.exe. */
  process: string
  title: string
  focused: boolean
  minimized: boolean
  area: number
}

/** One element from a snapshot, flattened by the PC. */
export interface PcElement {
  /** agent-desktop's ref, `@<snapshot>:e<N>`; only elements with one can be acted on. */
  ref?: string
  role: string
  name: string
  value?: string
  actions: string[]
  states: string[]
  depth: number
}

export interface PcSnapshot {
  snapshot: string
  window: string
  process: string
  elements: PcElement[]
  complete: boolean
  /** Elements the PC left out to fit the frame. */
  more: number
}

/** Apps Dan may ever use, by the name Dan uses. The PC's guard has the same table (dan-desk APPS)
 *  and refuses any other app, so JARVIS_PC_APPS can only narrow this list. */
export const KNOWN_PC_APPS: readonly PcApp[] = [
  { name: 'Notepad', launch: 'notepad', processes: ['notepad.exe'] },
  { name: 'Calculator', launch: 'calc', processes: ['calculatorapp.exe', 'calc.exe', 'win32calc.exe'] },
  { name: 'Paint', launch: 'mspaint', processes: ['mspaint.exe'] },
]

/** Apps Dan may use in phase 1. JARVIS_PC_APPS (known names only) replaces the list. */
export const DEFAULT_PC_APPS = ['Notepad', 'Calculator', 'Paint'] as const

/**
 * Processes the PC never shows or touches (app/dan-desk HIDDEN_PROCESSES, the same list):
 * Dan's own app (he must never click his own cards), shells, system tools, File Explorer,
 * browsers and password managers.
 */
export const PC_HIDDEN_PROCESSES = [
  'dan.exe', 'jarvis.exe', 'msedgewebview2.exe', 'agent-desktop.exe',
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'windowsterminal.exe', 'wt.exe', 'openconsole.exe', 'conhost.exe', 'wsl.exe', 'bash.exe',
  'explorer.exe', 'regedit.exe', 'mmc.exe', 'taskmgr.exe', 'sechealthui.exe', 'systemsettings.exe', 'control.exe', 'msconfig.exe',
  'useraccountcontrolsettings.exe', 'consent.exe', 'credentialuibroker.exe', 'logonui.exe', 'lockapp.exe', 'mstsc.exe',
  'searchhost.exe', 'startmenuexperiencehost.exe', 'shellexperiencehost.exe',
  'mshta.exe', 'rundll32.exe', 'wscript.exe', 'cscript.exe', 'msiexec.exe', 'schtasks.exe', 'certutil.exe', 'reg.exe',
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'iexplore.exe',
  '1password.exe', 'bitwarden.exe', 'keepass.exe', 'keepassxc.exe', 'dashlane.exe', 'lastpass.exe', 'enpass.exe', 'protonpass.exe',
  'tailscale-ipn.exe', 'tailscale.exe',
] as const

const HIDDEN = new Set<string>(PC_HIDDEN_PROCESSES)

/**
 * Words are compared as Unicode tokens, not with `\b` (which is ASCII-only in JavaScript, so
 * "Öffnen" or "Schließen" would never match). Scripts without spaces (Chinese, Japanese, Korean)
 * are compared by containment for terms of two or more characters, and only whole for one.
 */
const tokens = (s: string): string[] => s.normalize('NFC').toLowerCase().replace(/[’`]/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean)
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/** A compiled list of terms: does a text contain one (or, anchored, start with one)? */
function terms(list: readonly string[]): (text: string, anchored?: boolean) => boolean {
  const spaced = list.filter(t => !CJK.test(t)).map(tokens).filter(t => t.length > 0)
  const cjk = list.filter(t => CJK.test(t)).map(t => t.normalize('NFC').replace(/\s+/g, ''))
  return (text, anchored = false) => {
    const words = tokens(text)
    const hit = spaced.some(t => {
      const last = anchored ? 0 : words.length - t.length
      for (let i = 0; i <= last; i++) if (t.every((w, k) => words[i + k] === w)) return true
      return false
    })
    if (hit) return true
    // "是(Y)", "예(&Y)", "保存（S）": the access-key suffix is not part of the word.
    const flat = text.normalize('NFC').replace(/\s+/g, '').replace(/[(（]&?[A-Za-z0-9][)）]/g, '').replace(/[&_]/g, '')
    return cjk.some(t => (t.length === 1 ? flat === t : anchored ? flat.startsWith(t) : flat.includes(t)))
  }
}

/**
 * Window titles of dialogs where every action asks first (file pickers, confirmations), in the
 * Windows display languages Dan expects. Titles are only one sign: a smaller second window of the
 * app and a snapshot with a dialog near its top count too (dialogIds, isDialogSnapshot).
 * The same list as the PC's DIALOG_TITLES (app/dan-desk); a test keeps them equal.
 */
export const DIALOG_TITLE_TERMS: readonly string[] = [
  // English
  'save', 'save as', 'open', 'browse', 'select', 'choose', 'print', 'page setup', 'replace', 'find', 'font', 'confirm', 'delete', 'warning', 'security', 'user account control', 'properties', 'options', 'settings', 'export', 'import', 'upload', 'download',
  // German
  'speichern', 'speichern unter', 'öffnen', 'drucken', 'ersetzen', 'suchen', 'löschen', 'durchsuchen', 'schriftart',
  // French
  'enregistrer', 'enregistrer sous', 'ouvrir', 'imprimer', 'remplacer', 'rechercher', 'supprimer', 'parcourir', 'police',
  // Spanish
  'guardar', 'guardar como', 'abrir', 'imprimir', 'reemplazar', 'buscar', 'eliminar', 'examinar', 'fuente',
  // Italian
  'salva', 'salva con nome', 'apri', 'stampa', 'sostituisci', 'trova', 'elimina', 'sfoglia', 'carattere',
  // Dutch
  'opslaan', 'opslaan als', 'openen', 'afdrukken', 'vervangen', 'zoeken', 'verwijderen', 'bladeren', 'lettertype',
  // Portuguese
  'salvar', 'salvar como', 'substituir', 'localizar', 'excluir', 'fonte',
  // Russian
  'сохранить', 'сохранить как', 'сохранение', 'открыть', 'открытие', 'печать', 'заменить', 'найти', 'шрифт', 'обзор',
  // Polish
  'zapisz', 'zapisz jako', 'zapisywanie', 'otwórz', 'otwieranie', 'drukuj', 'drukowanie', 'zamień', 'znajdź', 'czcionka',
  // Turkish
  'kaydet', 'farklı kaydet', 'aç', 'yazdır', 'değiştir', 'bul', 'yazı tipi',
  // Chinese
  '另存为', '打开', '保存', '打印', '替换', '查找', '字体', '浏览', '另存新檔', '開啟', '儲存', '列印', '取代', '尋找',
  // Japanese
  '名前を付けて保存', '開く', '印刷', '置換', '検索', 'フォント', '参照',
  // Korean
  '다른 이름으로 저장', '열기', '저장', '인쇄', '바꾸기', '찾기', '글꼴',
]
const DIALOG_TERMS_FLAT = DIALOG_TITLE_TERMS.map(d => d.normalize('NFC').toLowerCase())


/**
 * Is this a dialog's title? It is one of the terms, or starts with one followed by a space.
 * A main window's title ("Open.txt - Notepad", "Save - Notepad") names a document and its
 * app, so it is never one.
 */
export function isDialogTitle(title: string): boolean {
  const t = title.normalize('NFC').toLowerCase().replace(/[’`]/g, "'").replace(/[&_]/g, '').replace(/\s+/g, ' ').trim()
  if (/ [-–—] /.test(t)) return false
  return DIALOG_TERMS_FLAT.some(d => t.startsWith(d) && (t.length === d.length || t[d.length] === ' '))
}

/** Element names whose click always asks first: English, then the same words in the languages above. */
const RISKY_EN = /\b(paste|paste special|clear|select folder|send|buy|pay|purchase|order|checkout|delete|remove|erase|clear all|sign ?in|log ?in|sign ?out|log ?out|submit|install|uninstall|update|allow|confirm|accept|agree|ok|yes|save|save as|open|browse|upload|download|share|publish|post|print|format (?:disk|drive)|reset|empty|discard|don'?t save|replace|overwrite|run|exit|close|quit|move to|copy to|rename)\b/i
const RISKY_WORD = terms([
  // German
  'einfügen', 'inhalte einfügen', 'speichern', 'speichern unter', 'öffnen', 'löschen', 'entfernen', 'schließen', 'beenden', 'ja',
  'drucken', 'ersetzen', 'senden', 'nicht speichern', 'leeren', 'installieren', 'anmelden', 'abmelden', 'bestätigen', 'akzeptieren',
  'verwerfen', 'überschreiben', 'umbenennen', 'zulassen', 'hochladen', 'herunterladen', 'teilen', 'veröffentlichen', 'zurücksetzen', 'ausführen', 'durchsuchen',
  // French
  'coller', 'collage spécial', 'enregistrer', 'enregistrer sous', 'ouvrir', 'supprimer', 'effacer', 'fermer', 'quitter', 'oui',
  'imprimer', 'remplacer', 'envoyer', 'ne pas enregistrer', 'installer', 'se connecter', 'connexion', 'déconnexion', 'confirmer', 'accepter',
  'écraser', 'renommer', 'autoriser', 'télécharger', 'partager', 'publier', 'réinitialiser', 'exécuter', 'parcourir',
  // Spanish
  'pegar', 'pegado especial', 'guardar', 'guardar como', 'abrir', 'eliminar', 'borrar', 'cerrar', 'salir', 'sí', 'imprimir',
  'reemplazar', 'enviar', 'no guardar', 'instalar', 'iniciar sesión', 'cerrar sesión', 'confirmar', 'aceptar', 'descartar',
  'sobrescribir', 'cambiar nombre', 'permitir', 'subir', 'descargar', 'compartir', 'publicar', 'restablecer', 'ejecutar', 'examinar',
  // Italian
  'incolla', 'incolla speciale', 'salva', 'salva con nome', 'apri', 'elimina', 'cancella', 'chiudi', 'esci', 'sì', 'stampa',
  'sostituisci', 'invia', 'non salvare', 'installa', 'accedi', 'conferma', 'accetta', 'scarta', 'sovrascrivi', 'rinomina',
  'consenti', 'carica', 'scarica', 'condividi', 'pubblica', 'reimposta', 'esegui', 'sfoglia',
  // Dutch
  'plakken', 'plakken speciaal', 'opslaan', 'opslaan als', 'openen', 'verwijderen', 'wissen', 'sluiten', 'afsluiten', 'afdrukken',
  'vervangen', 'verzenden', 'niet opslaan', 'installeren', 'aanmelden', 'afmelden', 'bevestigen', 'accepteren', 'overschrijven',
  'naam wijzigen', 'toestaan', 'uploaden', 'downloaden', 'delen', 'publiceren', 'uitvoeren', 'bladeren',
  // Portuguese
  'colar', 'colar especial', 'salvar', 'salvar como', 'excluir', 'apagar', 'fechar', 'sair', 'sim', 'substituir', 'não salvar',
  'entrar', 'aceitar', 'renomear', 'carregar', 'baixar', 'compartilhar', 'redefinir', 'executar', 'procurar',
  // Russian, Polish, Turkish
  'вставить', 'сохранить', 'сохранить как', 'открыть', 'удалить', 'закрыть', 'выход', 'да', 'печать', 'заменить', 'отправить', 'не сохранять', 'обзор',
  'wklej', 'zapisz', 'zapisz jako', 'otwórz', 'usuń', 'zamknij', 'tak', 'drukuj', 'zamień', 'wyślij', 'nie zapisuj', 'przeglądaj',
  'yapıştır', 'kaydet', 'farklı kaydet', 'aç', 'sil', 'kapat', 'evet', 'yazdır', 'değiştir', 'gönder', 'kaydetme', 'gözat',
  // Chinese, Japanese, Korean
  '粘贴', '貼上', '保存', '储存', '儲存', '打开', '開啟', '删除', '刪除', '关闭', '關閉', '是', '确定', '確定', '打印', '列印', '替换', '取代', '发送', '傳送', '不保存', '浏览',
  '貼り付け', '開く', '削除', '閉じる', 'はい', '印刷', '置換', '送信', '保存しない', '参照',
  '붙여넣기', '저장', '열기', '삭제', '닫기', '예', '확인', '인쇄', '바꾸기', '보내기', '저장 안 함', '찾아보기',
])

function hiddenProcess(p: string): boolean {
  const x = p.trim().toLowerCase()
  return HIDDEN.has(x.endsWith('.exe') ? x : `${x}.exe`)
}

/**
 * The apps Dan may use, from JARVIS_PC_APPS (comma separated known names, e.g. "Notepad,Paint").
 * Other names are dropped: the PC only knows KNOWN_PC_APPS. Empty or nothing usable means the default list.
 */
export function pcApps(raw: string | undefined): PcApp[] {
  const out: PcApp[] = []
  for (const part of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    if (out.some(a => a.name.toLowerCase() === part.toLowerCase())) continue
    const known = KNOWN_PC_APPS.find(a => a.name.toLowerCase() === part.toLowerCase())
    if (known !== undefined) out.push({ ...known, processes: [...known.processes] })
  }
  if (out.length > 0) return out
  return DEFAULT_PC_APPS.map(n => { const k = KNOWN_PC_APPS.find(a => a.name === n)!; return { ...k, processes: [...k.processes] } })
}

/** Which allowed app a process belongs to. */
export function appOfProcess(process: string, apps: readonly PcApp[]): PcApp | undefined {
  const p = process.trim().toLowerCase()
  if (hiddenProcess(p)) return undefined
  return apps.find(a => a.processes.includes(p))
}

/** An answer from the PC: agent-desktop's trimmed JSON, or an error. */
export type PcReply = { ok: true; data: Record<string, unknown> } | { ok: false; code: string; message: string; retry?: string }

/** What an error code means, in plain words (the PC passes only the code, never agent-desktop's prose). */
const PLAIN_ERRORS: Record<string, string> = {
  REFUSED: 'the PC refused that step',
  NOT_THE_APP: 'the program that started is not the expected app, so Dan will not use it',
  DIALOG: 'a dialog (Save As, Open, a "save changes?" prompt) is open in that window. The PC never lets Dan use dialogs; the user answers it',
  NO_SNAPSHOT: 'the window could not be read',
  ELEMENT_NOT_FOUND: 'that element is not there any more',
  STALE_REF: 'the window changed before the step ran',
  WINDOW_NOT_FOUND: 'that window is closed',
  APP_NOT_FOUND: 'the app is not open',
  AMBIGUOUS_TARGET: 'more than one window matched',
  TIMEOUT: 'the app did not respond in time',
  ACTION_FAILED: 'the app did not accept the step',
  ACTION_NOT_SUPPORTED: 'that element does not take this action',
  PERMISSION_DENIED: 'Windows did not allow it',
  INVALID_ARGS: 'the step was not well formed',
}

/** Plain words for an error code. */
export function plainError(code: string): string {
  return PLAIN_ERRORS[code] ?? `it failed (${code.toLowerCase().replace(/_/g, ' ')})`
}

/** Read one `pc.result` text (the PC's trimmed agent-desktop answer). */
export function readReply(text: string | undefined): PcReply {
  if (text === undefined || text.trim() === '') return { ok: false, code: 'EMPTY', message: 'the PC gave no answer' }
  let v: unknown
  try { v = JSON.parse(text) } catch { return { ok: false, code: 'REFUSED', message: plainError('REFUSED') } }
  if (typeof v !== 'object' || v === null) return { ok: false, code: 'BAD', message: 'the PC\'s answer was not an object' }
  const o = v as Record<string, unknown>
  if (o.ok === true) return { ok: true, data: o }
  const e = (typeof o.error === 'object' && o.error !== null ? o.error : {}) as Record<string, unknown>
  const code = typeof e.code === 'string' && /^[A-Z_]{1,40}$/.test(e.code) ? e.code : 'FAILED'
  return { ok: false, code, message: plainError(code), ...(typeof e.retry === 'string' ? { retry: e.retry } : {}) }
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 12) : [])

/** The PC's window list (`desktop_list_windows`, trimmed by the PC). */
export function parseWindows(data: Record<string, unknown>): PcWindow[] {
  const list = Array.isArray(data.windows) ? data.windows : []
  const out: PcWindow[] = []
  for (const w of list.slice(0, 80)) {
    if (typeof w !== 'object' || w === null) continue
    const o = w as Record<string, unknown>
    const id = str(o.id, 40)
    const process = str(o.app, 64)
    if (id === '' || process === '' || hiddenProcess(process)) continue
    const area = (typeof o.width === 'number' ? o.width : 0) * (typeof o.height === 'number' ? o.height : 0)
    out.push({ id, process, title: str(o.title, 200), focused: o.focused === true, minimized: o.minimized === true, area })
  }
  return out
}

/** A snapshot from the PC (`desktop_snapshot`, flattened by the PC). */
export function parseSnapshot(data: Record<string, unknown>): PcSnapshot {
  const elements: PcElement[] = []
  for (const e of (Array.isArray(data.elements) ? data.elements : []).slice(0, 2_000)) {
    if (typeof e !== 'object' || e === null) continue
    const o = e as Record<string, unknown>
    const ref = str(o.ref, 60)
    elements.push({
      ...(/^@[a-z0-9]{1,40}:e\d{1,6}$/i.test(ref) ? { ref } : {}),
      role: str(o.role, 40) || 'element',
      name: str(o.name, 120),
      ...(typeof o.value === 'string' ? { value: o.value.slice(0, 200) } : {}),
      actions: strs(o.actions),
      states: strs(o.states),
      depth: typeof o.d === 'number' ? o.d : 0,
    })
  }
  const more = typeof data.more === 'number' && data.more > 0 ? Math.floor(data.more) : 0
  return { snapshot: str(data.snapshot, 40), window: str(data.window, 40), process: str(data.app, 64), elements, complete: data.complete !== false, more }
}

/** A snapshot with a dialog near its top (a picker or prompt drawn inside the main window, any language). */
export function isDialogSnapshot(snap: PcSnapshot): boolean {
  return snap.elements.some(e => e.depth <= 2 && /^(dialog|alert ?dialog)$/i.test(e.role))
}

/**
 * Which windows of an app are dialogs: a title like Save As / Open / Print, or any window of
 * the app that is not its largest (a prompt in front of the main window).
 */
export function dialogIds(windows: readonly PcWindow[]): Set<string> {
  const out = new Set<string>()
  const byProcess = new Map<string, PcWindow[]>()
  for (const w of windows) byProcess.set(w.process, [...(byProcess.get(w.process) ?? []), w])
  for (const list of byProcess.values()) {
    const main = list.reduce((a, b) => (b.area > a.area ? b : a))
    for (const w of list) if (w !== main || isDialogTitle(w.title)) out.add(w.id)
  }
  for (const w of windows) if (isDialogTitle(w.title)) out.add(w.id)
  return out
}

/** True for a name whose click asks first. */
export function isRiskyName(name: string): boolean {
  return RISKY_EN.test(name) || RISKY_WORD(name.replace(/[&_]/g, ''))
}

/** A password field, as UI Automation marks it. */
export function isPassword(el: PcElement): boolean {
  return /password/i.test(el.role) || el.states.some(s => /^(protected|password)$/i.test(s))
}

/** One element in one window. */
export interface Found { el: PcElement; window: PcWindow; snap: PcSnapshot }

export type FindResult = { ok: true; found: Found } | { ok: false; reason: string }

/**
 * Find an element by name among the snapshots of the session's windows: an exact name first,
 * then one containing the words, only elements with a ref and not disabled. `role` narrows it
 * (button, menuitem, textfield...). More than one match is refused with the choices, never guessed.
 */
/** An open menu: its usable elements are menu items (and the menu, separators, groups); no button or field. */
export function isMenuSnapshot(snap: PcSnapshot): boolean {
  const usable = snap.elements.filter(e => e.ref !== undefined)
  return usable.some(e => /^menu ?item$/i.test(e.role)) && usable.every(e => /^(menu ?item|menu|menu ?bar|separator|group|pane|popup|text|image)$/i.test(e.role))
}

/**
 * The same item twice, once in an open menu and once in the app's main window (Windows 11
 * Notepad keeps its menu's items in the main window's tree too): the one in the open menu,
 * the smaller window of the same program, is the one on screen. Undefined when that does not
 * single one out (two windows the same size, or copies in more than one small window).
 */
function inOpenMenu(pool: readonly Found[], all: readonly { window: PcWindow }[]): Found | undefined {
  const same = pool.every(f => f.el.role === pool[0]!.el.role && f.el.name === pool[0]!.el.name && f.window.process === pool[0]!.window.process)
  if (!same) return undefined
  const sizes = all.filter(v => v.window.process === pool[0]!.window.process).map(v => v.window.area)
  const main = Math.max(...sizes)
  if (sizes.filter(a => a === main).length !== 1) return undefined
  const small = pool.filter(f => f.window.area < main)
  const windows = new Set(small.map(f => f.window.id))
  return small.length === 1 && windows.size === 1 && pool.length - small.length >= 1 ? small[0] : undefined
}

/** Can text be put in this element (a field or a combo box, or one that offers SetValue/TypeText)? */
export function isEditable(el: PcElement): boolean {
  return /^(edit|text ?field|text ?box|combo ?box|document)$/i.test(el.role) || el.actions.some(a => /^(setvalue|typetext)$/i.test(a))
}

/**
 * Several fields by one name in one window, each inside the one before (a Save As box's
 * "File name:" combo box and the edit inside it): the innermost, the one that takes the text.
 * Anything else (two fields side by side) stays a tie.
 */
function innermost(pool: readonly Found[]): Found | undefined {
  if (new Set(pool.map(f => f.window.id)).size !== 1) return undefined
  const els = pool[0]!.snap.elements
  const at = pool.map(f => els.indexOf(f.el)).sort((a, b) => a - b)
  if (at.some(i => i < 0)) return undefined
  for (let k = 1; k < at.length; k++) {
    const parent = els[at[k - 1]!]!
    // Everything between the two is deeper than the outer one: the inner one sits inside it.
    if (!els.slice(at[k - 1]! + 1, at[k]! + 1).every(e => e.depth > parent.depth)) return undefined
  }
  const last = els[at.at(-1)!]!
  return pool.find(f => f.el === last)
}

/**
 * Find an element by name (see below). `kind` 'type' keeps only fields that take text, and
 * when the same name is both in a dialog and behind it, the dialog's (the one in front) wins.
 */
export function findElement(views: readonly { window: PcWindow; snap: PcSnapshot }[], name: string, role?: string, kind?: 'click' | 'type', dialogs?: ReadonlySet<string>): FindResult {
  const want = name.trim().toLowerCase()
  if (want === '') return { ok: false, reason: 'no element name given' }
  const all: Found[] = views.flatMap(v => v.snap.elements.filter(e => e.ref !== undefined).map(el => ({ el, window: v.window, snap: v.snap })))
  const typed = role === undefined || role.trim() === '' ? all : all.filter(f => f.el.role.toLowerCase() === role.trim().toLowerCase())
  const exact = typed.filter(f => f.el.name.trim().toLowerCase() === want)
  let pool = exact.length > 0 ? exact : typed.filter(f => f.el.name.toLowerCase().includes(want))
  const enabled = pool.filter(f => !f.el.states.includes('disabled'))
  if (enabled.length > 0) pool = enabled
  if (pool.length === 1) return { ok: true, found: pool[0]! }
  if (kind === 'type' && pool.length > 1) {
    const fields = pool.filter(f => isEditable(f.el))
    if (fields.length > 0) pool = fields
    // The dialog in front: when the matches lie in exactly one dialog and in windows that are not dialogs.
    const inDialog = pool.filter(f => dialogs?.has(f.window.id))
    if (inDialog.length > 0 && inDialog.length < pool.length && new Set(inDialog.map(f => f.window.id)).size === 1) pool = inDialog
    if (pool.length === 1) return { ok: true, found: pool[0]! }
    const inner = innermost(pool)
    if (inner !== undefined) return { ok: true, found: inner }
  }
  const shown = pool.length > 1 ? inOpenMenu(pool, views) : undefined
  if (shown !== undefined) return { ok: true, found: shown }
  if (pool.length === 0) return { ok: false, reason: `no element called "${name}" is in ${views.map(v => v.window.title || v.window.process).join(' or ') || 'the session\'s windows'}` }
  const choices = pool.slice(0, 6).map(f => `${f.el.role} "${f.el.name}" in ${f.window.title}`).join('; ')
  return { ok: false, reason: `more than one element matches "${name}": ${choices}. Name it exactly, or give its role` }
}

/** The agent-desktop tool a click becomes: the element's own action, headless. */
export function clickTool(el: PcElement): string {
  const has = (a: string) => el.actions.some(x => x.toLowerCase() === a)
  if (has('click') || has('invoke')) return 'desktop_click'
  if (has('toggle')) return 'desktop_toggle'
  if (has('expand') && el.states.includes('collapsed')) return 'desktop_expand'
  if (has('collapse') && el.states.includes('expanded')) return 'desktop_collapse'
  if (has('expand')) return 'desktop_expand'
  return 'desktop_click'
}

/**
 * Menu items that only open a dialog (Save as, Open, Print, Page setup, Font, Find, Replace):
 * clicking one writes, sends or deletes nothing, and every step in the dialog it opens asks
 * first. Never "Save" itself, which writes a named file at once.
 */
const OPENS_A_DIALOG = new Set([
  'save as', 'open', 'print', 'page setup', 'font', 'find', 'replace',
  'speichern unter', 'öffnen', 'drucken', 'seite einrichten', 'schriftart', 'suchen', 'ersetzen',
  'enregistrer sous', 'ouvrir', 'imprimer', 'mise en page', 'police', 'rechercher', 'remplacer',
  'guardar como', 'abrir', 'imprimir', 'configurar página', 'fuente', 'buscar', 'reemplazar',
  'salva con nome', 'apri', 'stampa', 'imposta pagina', 'carattere', 'trova', 'sostituisci',
  'opslaan als', 'openen', 'afdrukken', 'pagina-instelling', 'lettertype', 'zoeken', 'vervangen',
  'salvar como', 'fonte', 'localizar', 'substituir',
  'сохранить как', 'открыть', 'печать', 'параметры страницы', 'шрифт', 'найти', 'заменить',
  'zapisz jako', 'otwórz', 'drukuj', 'ustawienia strony', 'czcionka', 'znajdź', 'zamień',
  'farklı kaydet', 'aç', 'yazdır', 'sayfa yapısı', 'yazı tipi', 'bul', 'değiştir',
  '另存为', '打开', '打印', '页面设置', '字体', '查找', '替换', '另存新檔', '開啟', '列印', '版面設定', '字型', '尋找', '取代',
  '名前を付けて保存', '開く', '印刷', 'ページ設定', 'フォント', '検索', '置換',
  '다른 이름으로 저장', '열기', '인쇄', '페이지 설정', '글꼴', '찾기', '바꾸기',
])
export function opensADialog(el: PcElement): boolean {
  if (!/^menu ?item$/i.test(el.role)) return false
  const n = el.name.normalize('NFC').toLowerCase().replace(/[(（]&?[a-z0-9][)）]/g, '').replace(/[&_]/g, '').replace(/(\.\.\.|…)\s*$/, '').replace(/\s+/g, ' ').trim()
  return OPENS_A_DIALOG.has(n)
}

/**
 * The file name box's label in a Save As or Open dialog (lower case, no colon or access key).
 * The PC (app/dan-desk FILE_NAME_LABELS, a test checks they match) lets only a bare name in
 * that box and puts the Dan folder in front of it, so whatever Dan saves or opens is there.
 */
export const FILE_NAME_LABELS: readonly string[] = [
  'file name', 'dateiname', 'nom du fichier', 'nom de fichier', 'nombre de archivo', 'nombre del archivo',
  'nome file', 'nome del file', 'bestandsnaam', 'nome do arquivo', 'nome do ficheiro', 'nome de arquivo',
  'имя файла', 'nazwa pliku', 'dosya adı', '文件名', '檔案名稱', 'ファイル名', '파일 이름',
]

/** Is this a file dialog's file name box (an edit or combo box labelled "File name")? */
export function isFileNameBox(el: PcElement): boolean {
  if (!/^(edit|text ?field|text ?box|combo ?box)$/i.test(el.role)) return false
  const n = el.name.trim().toLowerCase()
    .replace(/[(（]&?[a-z0-9][)）]\s*[:：]?\s*$/, '').replace(/&/g, '').trim().replace(/[:：]$/, '').trim()
  return FILE_NAME_LABELS.includes(n)
}

/** Why a name cannot go in a file name box (the PC checks the same), or undefined for a plain file name. */
export function fileNameProblem(name: string): string | undefined {
  const n = name.trim()
  if (n === '') return 'give a file name'
  if ([...n].length > 200) return 'that file name is longer than 200 characters'
  if (n !== name || n.startsWith('.') || n.endsWith('.')) return 'a file name may not start or end with a space or a dot'
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(n)) return 'only a file name, no folder: it always goes in the Dan folder'
  const stem = n.split('.')[0]!.trim().toUpperCase()
  if (['CON', 'PRN', 'AUX', 'NUL'].includes(stem) || /^(COM|LPT)\d$/.test(stem)) return 'that name is reserved by Windows'
  return undefined
}

/**
 * Why this action needs a fresh card even inside a session, or undefined. A menu item that only
 * opens a dialog (Save as, Open, Print...) goes without a card when it sits in an open menu popup:
 * the dialog it opens is carded itself. "Save" and the rest still card.
 */
export function actionCardReason(kind: 'click' | 'type', f: Found, dialogs: ReadonlySet<string>): string | undefined {
  if (dialogs.has(f.window.id)) return `it is in the "${f.window.title}" dialog`
  if (kind === 'type' && isPassword(f.el)) return 'it is a password field'
  if (kind === 'click' && isRiskyName(f.el.name) && !(opensADialog(f.el) && isMenuSnapshot(f.snap))) return `"${f.el.name}" can save, send, delete or open something`
  return undefined
}

/** A short view of one window for Dan: its elements by name, with what can be done to them. */
export function describeWindow(window: PcWindow, snap: PcSnapshot, app: string, dialog: boolean, showValues: boolean, max = 80): string {
  const lines = [`${dialog ? 'Dialog' : 'Window'}: ${window.title} (${app})`]
  const shown = snap.elements.filter(e => e.ref !== undefined || e.name !== '')
  for (const e of shown.slice(0, max)) {
    const bits = [`${'  '.repeat(Math.min(e.depth, 6))}- ${e.role}${e.name === '' ? '' : ` "${e.name}"`}`]
    if (showValues && e.value !== undefined && !isPassword(e)) bits.push(`value: "${e.value}"`)
    if (isPassword(e)) bits.push('[password]')
    const states = e.states.filter(s => ['disabled', 'checked', 'selected', 'expanded', 'collapsed', 'focused'].includes(s))
    if (states.length > 0) bits.push(`[${states.join(', ')}]`)
    if (e.ref === undefined) bits.push('(text)')
    lines.push(bits.join(' '))
  }
  if (shown.length > max) lines.push(`… and ${shown.length - max} more.`)
  if (!snap.complete || snap.more > 0) lines.push('(The window has more elements than were read.)')
  if (!showValues) lines.push('(Text in fields is shown only inside a session.)')
  return lines.join('\n')
}

/** Other windows for Dan: titles only for apps he may use (a mail or document title can be private). */
export function describeOthers(windows: readonly PcWindow[], apps: readonly PcApp[], otherCount: number): string {
  const mine = windows.filter(w => appOfProcess(w.process, apps) !== undefined)
  const rest = windows.length - mine.length + otherCount
  const parts = mine.slice(0, 12).map(w => `${w.title} (${appOfProcess(w.process, apps)!.name})`)
  if (rest > 0) parts.push(`${rest} other window${rest === 1 ? '' : 's'} Dan may not use`)
  return parts.length === 0 ? 'No windows are open.' : `Open windows: ${parts.join('; ')}`
}
