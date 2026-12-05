/**
 * A small MCP client over Streamable HTTP, just enough to drive the Playwright
 * MCP server in the `browser` container and MemPalace in the `memory` container:
 * initialize, tools/call, and starting over when the server forgot the session
 * (it restarts, or closed it when idle). Servers that keep no session (MemPalace
 * answers without an mcp-session-id) work too. No dependencies: plain fetch,
 * JSON or SSE answers.
 */

export interface McpContent { type: string; text?: string; data?: string; mimeType?: string }
export interface McpResult { content: McpContent[]; isError?: boolean }

export class McpError extends Error {}

const PROTOCOL = '2025-06-18'

export interface McpClientOptions {
  /** Request timeout in milliseconds (default 90 s). */
  timeoutMs?: number
  /** Extra headers on every request, e.g. a bearer token. */
  headers?: Record<string, string>
  /** What the server is, for error messages ("browser", "memory"). */
  label?: string
}

export class McpClient {
  private session: string | undefined
  /** True once initialized against a server that keeps no session. */
  private stateless = false
  private starting: Promise<void> | undefined
  private nextId = 1
  private readonly url: string
  private readonly timeoutMs: number
  private readonly headers: Record<string, string>
  private readonly label: string

  constructor(url: string, options: number | McpClientOptions = {}) {
    const opts = typeof options === 'number' ? { timeoutMs: options } : options
    this.url = url
    this.timeoutMs = opts.timeoutMs ?? 90_000
    this.headers = opts.headers ?? {}
    this.label = opts.label ?? 'browser'
  }

  /** Call one tool. Retries once with a fresh session if the old one is gone. */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpResult> {
    await this.ensure(signal)
    try {
      return await this.callOnce(name, args, signal)
    } catch (error) {
      if (!(error instanceof SessionGone)) throw error
      this.session = undefined
      this.stateless = false
      await this.ensure(signal)
      return await this.callOnce(name, args, signal)
    }
  }

  /** Forget the session on both sides, so the browser and its pages are freed. */
  async close(): Promise<void> {
    const session = this.session
    this.session = undefined
    this.stateless = false
    if (session === undefined) return
    await fetch(this.url, { method: 'DELETE', headers: { ...this.headers, 'mcp-session-id': session }, signal: AbortSignal.timeout(5_000) }).catch(() => {})
  }

  private async callOnce(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpResult> {
    const answer = await this.rpc('tools/call', { name, arguments: args }, signal)
    const result = answer as Partial<McpResult>
    if (!Array.isArray(result.content)) throw new McpError(`${this.label} tool ${name} gave no content`)
    return { content: result.content, ...(result.isError === true ? { isError: true } : {}) }
  }

  private ensure(signal?: AbortSignal): Promise<void> {
    if (this.session !== undefined || this.stateless) return Promise.resolve()
    this.starting ??= (async () => {
      try {
        await this.rpc('initialize', {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: 'jarvis-relay', version: '1' },
        }, signal, true)
        await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal)
      } finally {
        this.starting = undefined
      }
    })()
    return this.starting
  }

  private async rpc(method: string, params: unknown, signal?: AbortSignal, initializing = false): Promise<unknown> {
    const id = this.nextId++
    const response = await this.post({ jsonrpc: '2.0', id, method, params }, signal)
    if (initializing) {
      const session = response.headers.get('mcp-session-id')
      if (session === null) this.stateless = true
      else this.session = session
    }
    const body = await response.text()
    const message = pickMessage(body, response.headers.get('content-type') ?? '', id)
    if (message === undefined) throw new McpError(`${this.label} server gave no answer to ${method}`)
    if (message.error !== undefined) {
      const text = String(message.error.message ?? 'unknown error')
      if (/session/i.test(text) && /not found|invalid|unknown|no valid/i.test(text)) throw new SessionGone(text)
      throw new McpError(`${this.label}: ${text}`)
    }
    return message.result
  }

  private async post(body: unknown, signal?: AbortSignal): Promise<Response> {
    const signals = [AbortSignal.timeout(this.timeoutMs), ...(signal === undefined ? [] : [signal])]
    let response: Response
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL,
          ...this.headers,
          ...(this.session === undefined ? {} : { 'mcp-session-id': this.session }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw new McpError(`the ${this.label} is not reachable (${error instanceof Error ? error.message : String(error)})`)
    }
    if (response.status === 404 && this.session !== undefined) throw new SessionGone('session not found')
    if (response.status === 400 && this.session !== undefined) {
      const text = await response.text()
      if (/session/i.test(text)) throw new SessionGone(text)
      throw new McpError(`${this.label} server refused the request (400): ${text.slice(0, 200)}`)
    }
    if (!response.ok && response.status !== 202) {
      throw new McpError(`${this.label} server answered ${response.status}: ${(await response.text()).slice(0, 200)}`)
    }
    return response
  }
}

class SessionGone extends McpError {}

interface RpcMessage { id?: number; result?: unknown; error?: { message?: unknown } }

/** Find the JSON-RPC answer with this id in a JSON body or an SSE stream. */
export function pickMessage(body: string, contentType: string, id: number): RpcMessage | undefined {
  const candidates: unknown[] = []
  if (contentType.includes('text/event-stream')) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
      if (data === '') continue
      try {
        candidates.push(JSON.parse(data))
      } catch { /* not JSON: skip */ }
    }
  } else if (body.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(body)
      candidates.push(...(Array.isArray(parsed) ? parsed : [parsed]))
    } catch { /* fall through */ }
  }
  return candidates.find((m): m is RpcMessage => typeof m === 'object' && m !== null && (m as RpcMessage).id === id)
}
