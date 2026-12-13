/**
 * Dan's web browser: tools that drive a headless Chromium in the `browser`
 * container (Microsoft's Playwright MCP server, see server/browser/). The relay
 * stays the policy point: it checks every address, asks the user on the orb
 * before risky clicks and typing, and only offers a safe subset of Playwright's
 * tools (no scripts, no files, no network inspection). Screenshots open in a
 * "web" window on the PC.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  ALLOWED_KEYS, checkUrl, clickGate, fillGate, findElement, hostOf, isSecretField, pageFacts, scrollScript, snapshotBody, trimSnapshot, typeGate,
  type FillField, type Gate,
} from './browse-policy.js'
import { registerBrowseLive } from './browse-live.js'
import { McpClient, McpError, type McpResult } from './mcp.js'
import type { WindowBridge } from './tools.js'
import { unconfirmedText } from './window-route.ts'

const MAX_SNAPSHOT = 16_000
const MAX_IMAGE_BYTES = 1_400_000

export interface BrowseSettings {
  /** Playwright MCP endpoint, e.g. http://browser:8931/mcp. Empty turns the browser off. */
  url: string
  /** Search page; %s is replaced by the query. */
  searchUrl: string
}

export function readBrowseSettings(): BrowseSettings {
  return {
    url: process.env.JARVIS_BROWSER_URL ?? '',
    searchUrl: process.env.JARVIS_SEARCH_URL || 'https://html.duckduckgo.com/html/?q=%s',
  }
}

/** What the page looks like now, from the last snapshot. */
interface PageState { url: string; title: string; snapshot: string }

function textOf(result: McpResult): string {
  return result.content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
}

/** An error line from Playwright, without its call log. */
function errorLine(text: string): string {
  const m = /### Error\n(?:Error: )?(?:browserBackend\.callTool: )?([^\n]*)/.exec(text)
  return (m?.[1] ?? text.split('\n')[0] ?? 'unknown error').slice(0, 300)
}

const pageOutput = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      message: { type: 'string', required: true },
    },
  },
  render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

const refParam = { type: 'string', required: true, description: 'The element\'s ref from the last page you read, e.g. "e12".' } as const
const elementParam = { type: 'string', required: true, description: 'What the element is, in a few words (e.g. "Search button").' } as const

export function registerBrowseTools(ctx: Context, bridge: WindowBridge, settings: BrowseSettings): void {
  if (settings.url === '') {
    ctx.logger.info('jarvis-relay: JARVIS_BROWSER_URL is not set, so Dan has no web browser')
    return
  }
  const mcp = new McpClient(settings.url)
  let page: PageState | undefined
  let webWindow: string | undefined
  /** A web window whose open timed out and was not confirmed (J-30): the next show reuses its id. */
  let webUnconfirmed: { id: string; device?: string } | undefined

  /** One browser job at a time: the page cannot take two clicks at once, and the live view's pictures queue behind Dan's moves. */
  let tail: Promise<unknown> = Promise.resolve()
  let lastMove = 0
  function call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string; result?: McpResult }> {
    const run = () => callNow(name, args, signal)
    const next = tail.then(run, run)
    tail = next.catch(() => undefined)
    return next
  }

  async function callNow(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string; result?: McpResult }> {
    if (name !== 'browser_take_screenshot') lastMove = Date.now()
    try {
      const result = await mcp.call(name, args, signal)
      const text = textOf(result)
      return { ok: result.isError !== true, text, result }
    } catch (error) {
      if (error instanceof McpError) return { ok: false, text: error.message }
      throw error
    }
  }

  /** Read the page and tell the model what is on it. */
  async function read(signal: AbortSignal | undefined, intro: string, part = 1): Promise<{ ok: boolean; message: string }> {
    const snap = await call('browser_snapshot', {}, signal)
    if (!snap.ok) return { ok: false, message: `${intro} Could not read the page: ${errorLine(snap.text)}` }
    const facts = pageFacts(snap.text)
    page = { ...facts, snapshot: snapshotBody(snap.text) }
    return { ok: true, message: describe(intro, part) }
  }

  function describe(intro: string, part: number): string {
    if (page === undefined) return `${intro} No page is open.`
    const start = Math.max(0, (part - 1) * MAX_SNAPSHOT)
    const rest = page.snapshot.slice(start)
    const piece = trimSnapshot(rest, MAX_SNAPSHOT)
    const parts = Math.max(1, Math.ceil(page.snapshot.length / MAX_SNAPSHOT))
    return [
      intro,
      `Page: ${page.title || '(no title)'}`,
      `Address: ${page.url}`,
      part > 1 || piece.truncated ? `Part ${part} of about ${parts}. ${piece.truncated ? `Use browse_read with part ${part + 1} for more, or find to search the page.` : ''}` : '',
      'Elements show as role "name" [ref=…]; pass the ref to browse_click or browse_type.',
      piece.text === '' ? '(nothing readable on this part of the page)' : piece.text,
    ].filter(Boolean).join('\n')
  }

  type ApprovalRequest = Parameters<typeof ctx.approval.request>[0]
  async function approve(
    gate: Gate, toolName: string,
    exec: { agent?: ApprovalRequest['agent']; callId: ApprovalRequest['callId']; signal?: AbortSignal },
  ): Promise<string | undefined> {
    if (!gate.needsApproval) return undefined
    if (exec.agent === undefined) throw new ToolContextUnavailableError(`${toolName} needs an agent session`)
    const outcome = await ctx.approval.request({
      agent: exec.agent, toolName, callId: exec.callId, reason: gate.reason, signal: exec.signal,
    })
    return outcome === 'allowed-once' ? undefined : `Not approved (${outcome}). Nothing was done.`
  }

  async function goTo(url: string, signal: AbortSignal | undefined, intro: string): Promise<{ ok: boolean; message: string }> {
    const nav = await call('browser_navigate', { url }, signal)
    if (!nav.ok) return { ok: false, message: `Could not open ${url}: ${errorLine(nav.text)}` }
    const landed = pageFacts(nav.text).url
    if (landed !== '' && !landed.startsWith('about:') && !checkUrl(landed).ok) {
      await call('browser_navigate', { url: 'about:blank' }, signal)
      return { ok: false, message: `The page redirected to ${landed}, which is off limits (${(checkUrl(landed) as { reason: string }).reason}).` }
    }
    return await read(signal, intro)
  }

  ctx.tools.register(defineTool({
    name: 'web_search',
    description: 'Search the web and read the results page. Use it for anything you need to look up online. '
      + 'Then open a result with browse_open (its address) or browse_click (its ref).',
    parameters: {
      query: { type: 'string', required: true, description: 'What to search for.' },
    },
    output: pageOutput,
    async execute(args, exec) {
      const url = settings.searchUrl.replace('%s', encodeURIComponent(args.query.slice(0, 300)))
      return await goTo(url, exec.signal, `Searched for "${args.query.slice(0, 100)}".`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_open',
    description: 'Open a web page in your browser (on the server, headless) and read it. '
      + 'Only public http/https sites; local and private addresses are refused. '
      + 'To show the user the page, call browse_show afterwards. To confirm a page is up, use verify.',
    parameters: {
      url: { type: 'string', required: true, description: 'The address, e.g. https://www.bbc.co.uk/news.' },
    },
    output: pageOutput,
    async execute(args, exec) {
      const verdict = checkUrl(args.url)
      if (!verdict.ok) return { ok: false, message: `Not opened: ${verdict.reason}.` }
      return await goTo(verdict.url, exec.signal, `Opened ${verdict.url}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_read',
    description: 'Read the page that is open in your browser again (after it changed, or a later part of a long page), '
      + 'or find text on it.',
    parameters: {
      part: { type: 'integer', description: 'Which part of a long page, from 1 (default).' },
      find: { type: 'string', description: 'Text to look for on the page; returns only the matching elements.' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (args.find !== undefined && args.find.trim() !== '') {
        const found = await call('browser_find', { text: args.find.slice(0, 200) }, exec.signal)
        if (!found.ok) return { ok: false, message: `Could not search the page: ${errorLine(found.text)}` }
        return { ok: true, message: trimSnapshot(found.text, MAX_SNAPSHOT).text }
      }
      return await read(exec.signal, 'Read the page.', Math.max(1, Math.round(args.part ?? 1)))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_click',
    description: 'Click a link or button on the open page, by its ref from the last page you read. '
      + 'Set double for a double click. '
      + 'Buttons that buy, pay, sign in, send, submit, delete and the like wait for the user\'s yes on the orb.',
    parameters: {
      ref: refParam,
      element: elementParam,
      double: { type: 'boolean', description: 'Double click instead of a single click (opens an item, selects a word).' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const el = findElement(page.snapshot, args.ref)
      const refused = await approve(clickGate(el, args.element, page.url), 'browse_click', exec)
      if (refused !== undefined) return { ok: false, message: refused }
      const clicked = await call('browser_click', {
        element: args.element.slice(0, 200), target: args.ref, ...(args.double === true ? { doubleClick: true } : {}),
      }, exec.signal)
      if (!clicked.ok) return { ok: false, message: `Could not click ${args.element}: ${errorLine(clicked.text)}` }
      const landed = pageFacts(clicked.text).url
      if (landed !== '' && !landed.startsWith('about:') && !checkUrl(landed).ok) {
        await call('browser_navigate_back', {}, exec.signal)
        return { ok: false, message: `That led to ${landed}, which is off limits, so I went back.` }
      }
      return await read(exec.signal, `${args.double === true ? 'Double-clicked' : 'Clicked'} ${args.element}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_type',
    description: 'Type into a field on the open page, by its ref. Search boxes are free; any other field '
      + '(names, emails, messages, passwords, forms) waits for the user\'s yes on the orb. '
      + 'Never type passwords or card numbers unless the user gave them for this.',
    parameters: {
      ref: refParam,
      element: elementParam,
      text: { type: 'string', required: true, description: 'The text to type (replaces what is there).' },
      submit: { type: 'boolean', description: 'Press Enter afterwards (e.g. to run a search).' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const el = findElement(page.snapshot, args.ref)
      const text = args.text.slice(0, 2_000)
      const refused = await approve(typeGate(el, args.element, text, args.submit === true, page.url), 'browse_type', exec)
      if (refused !== undefined) return { ok: false, message: refused }
      const typed = await call('browser_type', {
        element: args.element.slice(0, 200), target: args.ref, text, ...(args.submit === true ? { submit: true } : {}),
      }, exec.signal)
      const what = isSecretField(el, args.element) ? 'the hidden text' : `"${text.slice(0, 60)}"`
      if (!typed.ok) return { ok: false, message: `Could not type into ${args.element}: ${errorLine(typed.text)}` }
      return await read(exec.signal, `Typed ${what} into ${args.element}${args.submit === true ? ' and pressed Enter' : ''}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_key',
    description: 'Press a key on the open page: Enter, Escape, Tab, arrows, PageDown/PageUp (to scroll), Home, End or Space.',
    parameters: {
      key: { type: 'string', required: true, enum: [...ALLOWED_KEYS] },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open.' }
      const pressed = await call('browser_press_key', { key: args.key === 'Space' ? ' ' : args.key }, exec.signal)
      if (!pressed.ok) return { ok: false, message: `Could not press ${args.key}: ${errorLine(pressed.text)}` }
      return await read(exec.signal, `Pressed ${args.key}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_back',
    description: 'Go back to the previous page in your browser.',
    parameters: {},
    output: pageOutput,
    async execute(_args, exec) {
      const back = await call('browser_navigate_back', {}, exec.signal)
      if (!back.ok) return { ok: false, message: `Could not go back: ${errorLine(back.text)}` }
      return await read(exec.signal, 'Went back.')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_show',
    description: 'Show the user what your browser sees: takes a screenshot of the open page and puts it in a web window on their PC '
      + '(the same window is reused). Use it when the user asks to see the page, or when a picture explains better than words.',
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture the whole page, not just the visible part (default false).' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      if (!bridge.connected()) return { ok: false, message: 'The PC is offline, so there is nowhere to show it.' }
      const shot = await call('browser_take_screenshot', { type: 'jpeg', ...(args.fullPage === true ? { fullPage: true } : {}) }, exec.signal)
      const image = shot.result?.content.find(c => c.type === 'image' && typeof c.data === 'string')
      if (!shot.ok || image?.data === undefined) return { ok: false, message: `Could not take a screenshot: ${errorLine(shot.text)}` }
      if (image.data.length > MAX_IMAGE_BYTES) {
        return { ok: false, message: 'The screenshot is too large to send; try again without fullPage.' }
      }
      const facts = pageFacts(shot.text)
      const url = facts.url || page.url
      const title = (facts.title || page.title || hostOf(url)).slice(0, 60)
      const dataUrl = `data:${image.mimeType === 'image/png' ? 'image/png' : 'image/jpeg'};base64,${image.data}`
      const content = url
      const stillOpen = webWindow !== undefined && bridge.openWindows().some(w => w.windowId === webWindow)
      if (stillOpen && webWindow !== undefined) {
        const r = await bridge.command({ v: 1, type: 'window.update', windowId: webWindow, title, content, url, image: dataUrl }, 15_000)
        if (r.ok) return { ok: true, message: `Showed ${url} in your web window ${webWindow}.` }
      }
      // J-30: a web window whose open was never confirmed is opened again under the same id (on
      // the same device only), so a late one is brought up to date instead of a second copy.
      const here = bridge.whereNew?.()
      const reuse = webUnconfirmed !== undefined && (webUnconfirmed.device === undefined || here === undefined || webUnconfirmed.device === here) ? webUnconfirmed.id : undefined
      const windowId = reuse ?? `w-${randomUUID().slice(0, 8)}`
      const r = await bridge.command({ v: 1, type: 'window.open', windowId, kind: 'web', title, content, url, image: dataUrl }, 15_000)
      if (!r.ok) {
        webUnconfirmed = r.unconfirmed ? { id: windowId, ...(r.device === undefined ? {} : { device: r.device }) } : undefined
        return { ok: false, message: r.unconfirmed ? `Took the page, but the web window is ${unconfirmedText(r.error, r.looked !== false)}` : `Could not open the web window: ${r.error ?? 'unknown error'}` }
      }
      webUnconfirmed = undefined
      // A reused window may still show the older page, however the open was confirmed.
      if (reuse !== undefined || r.already) await bridge.command({ v: 1, type: 'window.update', windowId, title, content, url, image: dataUrl }, 15_000)
      webWindow = windowId
      return { ok: true, message: `Opened web window ${windowId} showing ${url}.` }
    },
  }))

  // ── More moves (from Dan's own live-browser plugin, 8 Dec), under the same rules ──

  ctx.tools.register(defineTool({
    name: 'browse_fill',
    description: 'Fill several fields of a form on the open page at once, by their refs. Text fields take text, checkboxes and radios '
      + '"true" or "false", dropdowns the visible option text. Unless every field is a search box, the whole form waits for one yes on the orb. '
      + 'It never presses the submit button: click that afterwards with browse_click.',
    parameters: {
      fields: {
        type: 'array', required: true, description: 'The fields, at most 30.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ref: refParam,
            element: elementParam,
            kind: { type: 'string', enum: ['textbox', 'checkbox', 'radio', 'combobox', 'slider'], description: 'What kind of field (default textbox).' },
            value: { type: 'string', required: true, description: 'Text, "true"/"false" for a tick box, or the option text.' },
          },
        },
      },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const raw = (Array.isArray(args.fields) ? args.fields : []) as Array<{ ref?: unknown; element?: unknown; kind?: unknown; value?: unknown }>
      if (raw.length === 0) return { ok: false, message: 'Give at least one field.' }
      if (raw.length > 30) return { ok: false, message: 'At most 30 fields at once.' }
      const kinds = ['textbox', 'checkbox', 'radio', 'combobox', 'slider'] as const
      const fields: FillField[] = raw.map(f => ({
        ref: String(f.ref ?? ''),
        element: String(f.element ?? f.ref ?? '').slice(0, 200),
        kind: kinds.includes(f.kind as never) ? f.kind as FillField['kind'] : 'textbox',
        value: String(f.value ?? '').slice(0, 2_000),
      }))
      const bad = fields.find(f => !/^[a-z0-9_-]{1,32}$/i.test(f.ref))
      if (bad !== undefined) return { ok: false, message: `"${bad.ref.slice(0, 40)}" is not a ref from the page; read the page and use refs like e12.` }
      const refused = await approve(fillGate(page.snapshot, fields, page.url), 'browse_fill', exec)
      if (refused !== undefined) return { ok: false, message: refused }
      const filled = await call('browser_fill_form', {
        fields: fields.map(f => ({ target: f.ref, name: f.element, type: f.kind, value: f.value })),
      }, exec.signal)
      if (!filled.ok) return { ok: false, message: `Could not fill the form: ${errorLine(filled.text)}` }
      return await read(exec.signal, `Filled ${fields.length} field${fields.length === 1 ? '' : 's'}: ${fields.map(f => f.element).join(', ').slice(0, 300)}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_select',
    description: 'Choose an option in a dropdown on the open page, by its ref and the option\'s visible text.',
    parameters: {
      ref: refParam,
      element: elementParam,
      values: { type: 'array', required: true, items: { type: 'string' }, description: 'The option text (or texts, for a list that takes several).' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const values = (Array.isArray(args.values) ? args.values : []).map(v => String(v).slice(0, 200)).slice(0, 20)
      if (values.length === 0) return { ok: false, message: 'Give the option to choose.' }
      const el = findElement(page.snapshot, args.ref)
      // Choosing "Subscribe" or "Delete account" from a list is the same as clicking it.
      const refused = await approve(clickGate(el, `${args.element} ${values.join(' ')}`, page.url), 'browse_select', exec)
      if (refused !== undefined) return { ok: false, message: refused }
      const chosen = await call('browser_select_option', { element: args.element.slice(0, 200), target: args.ref, values }, exec.signal)
      if (!chosen.ok) return { ok: false, message: `Could not choose in ${args.element}: ${errorLine(chosen.text)}` }
      return await read(exec.signal, `Chose ${values.join(', ')} in ${args.element}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_hover',
    description: 'Move the mouse over an element on the open page, to open a menu or show a tooltip.',
    parameters: { ref: refParam, element: elementParam },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const hovered = await call('browser_hover', { element: args.element.slice(0, 200), target: args.ref }, exec.signal)
      if (!hovered.ok) return { ok: false, message: `Could not hover over ${args.element}: ${errorLine(hovered.text)}` }
      return await read(exec.signal, `Hovering over ${args.element}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_scroll',
    description: 'Scroll the open page: dy pixels down (negative goes up), dx sideways, or to the top or bottom. Says where the page ended up.',
    parameters: {
      dy: { type: 'number', description: 'Pixels down (default 600); negative scrolls up.' },
      dx: { type: 'number', description: 'Pixels sideways (default 0).' },
      to: { type: 'string', enum: ['top', 'bottom'], description: 'Jump to the top or the bottom instead.' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const out = await call('browser_evaluate', { function: scrollScript(args.to as 'top' | 'bottom' | undefined, args.dx, args.dy) }, exec.signal)
      if (!out.ok) return { ok: false, message: `Could not scroll: ${errorLine(out.text)}` }
      const where = (/### Result\n([\s\S]*?)(?:\n### |$)/.exec(out.text)?.[1] ?? '').replace(/\s+/g, '')
      return { ok: true, message: `Scrolled.${where ? ` Position: ${where.slice(0, 200)}` : ''} Use browse_read to read what is on screen now.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_tabs',
    description: 'Your browser\'s tabs: list them, open a new one (optionally at an address), switch to one, or close one.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'new', 'select', 'close'] },
      index: { type: 'integer', description: 'The tab\'s number from list, for select and close.' },
      url: { type: 'string', description: 'Address for a new tab.' },
    },
    output: pageOutput,
    async execute(args, exec) {
      let url: string | undefined
      if (args.action === 'new' && typeof args.url === 'string' && args.url.trim() !== '') {
        const verdict = checkUrl(args.url)
        if (!verdict.ok) return { ok: false, message: `Not opened: ${verdict.reason}.` }
        url = verdict.url
      }
      const out = await call('browser_tabs', {
        action: args.action,
        ...(Number.isInteger(args.index) && (args.index as number) >= 0 ? { index: args.index } : {}),
        ...(url !== undefined ? { url } : {}),
      }, exec.signal)
      if (!out.ok) return { ok: false, message: `Could not ${args.action} the tab: ${errorLine(out.text)}` }
      if (args.action === 'list') return { ok: true, message: trimSnapshot(out.text, 4_000).text }
      return await read(exec.signal, args.action === 'new' ? 'Opened a new tab.' : args.action === 'select' ? 'Switched tab.' : 'Closed the tab.')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_wait',
    description: 'Wait on the open page: some seconds (at most 30), or until a text appears or disappears. Use it after a click that loads slowly.',
    parameters: {
      seconds: { type: 'number', description: 'How long, in seconds (default 2, at most 30).' },
      text: { type: 'string', description: 'Wait until this text appears.' },
      gone: { type: 'string', description: 'Wait until this text disappears.' },
    },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const params: Record<string, unknown> = {}
      if (typeof args.text === 'string' && args.text !== '') params.text = args.text.slice(0, 200)
      if (typeof args.gone === 'string' && args.gone !== '') params.textGone = args.gone.slice(0, 200)
      // Seconds alone is a plain wait; with a text it is only the limit, and only when given.
      if ((params.text === undefined && params.textGone === undefined) || args.seconds !== undefined) {
        params.time = Math.max(0.5, Math.min(30, Number(args.seconds ?? 2) || 2))
      }
      const out = await call('browser_wait_for', params, exec.signal)
      if (!out.ok) return { ok: false, message: `Stopped waiting: ${errorLine(out.text)}` }
      return await read(exec.signal, 'Waited.')
    },
  }))

  const lookOutput = {
    schema: {
      type: 'object', additionalProperties: false,
      properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true }, images: { type: 'array', items: { type: 'json' } } },
    },
    render: (_args: unknown, value: { ok: boolean; message: string; images?: unknown[] }) => {
      const blocks: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: value.message }]
      for (const attachment of value.images ?? []) blocks.push({ type: 'image', attachment } as never)
      return blocks
    },
  } as const

  ctx.tools.register(defineTool({
    name: 'browse_look',
    description: 'Look at the open page yourself: a picture of the screen (or the whole page, or one element by ref) that you can see. '
      + 'For charts, images, layouts. To show the user instead, use browse_show or browse_live.',
    parameters: {
      full: { type: 'boolean', description: 'The whole scrollable page, not just the visible screen.' },
      ref: { type: 'string', description: 'Only this element, by its ref.' },
    },
    output: lookOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const ref = typeof args.ref === 'string' && /^[a-z0-9_-]{1,32}$/i.test(args.ref) ? args.ref : undefined
      const shot = await call('browser_take_screenshot', {
        type: 'jpeg', ...(ref !== undefined ? { target: ref, element: ref } : args.full === true ? { fullPage: true } : {}),
      }, exec.signal)
      const image = shot.result?.content.find(c => c.type === 'image' && typeof c.data === 'string')
      if (!shot.ok || image?.data === undefined) return { ok: false, message: `Could not take a picture: ${errorLine(shot.text)}` }
      const store = (ctx as unknown as { get(name: string): unknown }).get('attachments') as
        { saveImages(images: Array<{ data: Uint8Array; mediaType: string }>): Promise<readonly unknown[]> } | undefined
      if (store === undefined) return { ok: false, message: 'There is no attachment store on this server, so the picture cannot be shown to you.' }
      const images = [...await store.saveImages([{ data: Uint8Array.from(Buffer.from(image.data, 'base64')), mediaType: image.mimeType ?? 'image/jpeg' }])]
      return { ok: true, message: `A picture of ${page.title || page.url}.`, images } as never
    },
  }))

  // The live view: a page in the admin screen that follows the browser, about a picture a second.
  const live = registerBrowseLive(ctx, {
    hasPage: () => page !== undefined,
    idleMs: () => Date.now() - lastMove,
    async shot(signal) {
      const out = await call('browser_take_screenshot', { type: 'jpeg' }, signal)
      const image = out.result?.content.find(c => c.type === 'image' && typeof c.data === 'string')
      if (!out.ok || image?.data === undefined) return undefined
      return { body: Buffer.from(image.data, 'base64'), type: image.mimeType ?? 'image/jpeg', url: page?.url ?? '', title: page?.title ?? '' }
    },
  })

  ctx.tools.register(defineTool({
    name: 'browse_live',
    description: 'Give the user a live view of your browser: an address that keeps showing what the browser is doing (a fresh picture about every second), '
      + 'so they can watch you click and type. It opens in the admin screen\'s right-side Browser panel or any browser tab on their tailnet.',
    parameters: {},
    output: pageOutput,
    async execute() {
      lastMove = Date.now()
      const address = live.address()
      if (address === undefined) return { ok: false, message: 'The live view is not being served (the admin web server is not available).' }
      return { ok: true, message: `Live view: ${address}\nIt follows the browser while a page is open. It pauses after 30 minutes without a move by you (so a forgotten tab never keeps the browser awake); any browse_ move, or calling browse_live again, wakes it.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browse_close',
    description: 'Close your browser when you are done, to free the server\'s memory. It reopens by itself when needed.',
    parameters: {},
    output: pageOutput,
    async execute(_args, exec) {
      await call('browser_close', {}, exec.signal)
      await mcp.close()
      page = undefined
      return { ok: true, message: 'Closed the browser.' }
    },
  }))

  ctx.effect(() => () => { void mcp.close() })
  ctx.logger.info(`jarvis-relay: web browser tools ready (${settings.url})`)
}
