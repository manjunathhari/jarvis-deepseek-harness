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
  ALLOWED_KEYS, checkUrl, clickGate, findElement, hostOf, isSecretField, pageFacts, snapshotBody, trimSnapshot, typeGate, type Gate,
} from './browse-policy.js'
import { McpClient, McpError, type McpResult } from './mcp.js'
import type { WindowBridge } from './tools.js'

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

  async function call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string; result?: McpResult }> {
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
      + 'To show the user the page, call browse_show afterwards.',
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
      + 'Buttons that buy, pay, sign in, send, submit, delete and the like wait for the user\'s yes on the orb.',
    parameters: { ref: refParam, element: elementParam },
    output: pageOutput,
    async execute(args, exec) {
      if (page === undefined) return { ok: false, message: 'No page is open. Use browse_open or web_search first.' }
      const el = findElement(page.snapshot, args.ref)
      const refused = await approve(clickGate(el, args.element, page.url), 'browse_click', exec)
      if (refused !== undefined) return { ok: false, message: refused }
      const clicked = await call('browser_click', { element: args.element.slice(0, 200), target: args.ref }, exec.signal)
      if (!clicked.ok) return { ok: false, message: `Could not click ${args.element}: ${errorLine(clicked.text)}` }
      const landed = pageFacts(clicked.text).url
      if (landed !== '' && !landed.startsWith('about:') && !checkUrl(landed).ok) {
        await call('browser_navigate_back', {}, exec.signal)
        return { ok: false, message: `That led to ${landed}, which is off limits, so I went back.` }
      }
      return await read(exec.signal, `Clicked ${args.element}.`)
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
      const windowId = `w-${randomUUID().slice(0, 8)}`
      const r = await bridge.command({ v: 1, type: 'window.open', windowId, kind: 'web', title, content, url, image: dataUrl }, 15_000)
      if (!r.ok) return { ok: false, message: `Could not open the web window: ${r.error ?? 'unknown error'}` }
      webWindow = windowId
      return { ok: true, message: `Opened web window ${windowId} showing ${url}.` }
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
