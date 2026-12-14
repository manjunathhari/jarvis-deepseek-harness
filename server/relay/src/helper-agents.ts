/**
 * Runs Dan's helpers (helpers.ts) as DSH agents, and gives Dan the four tools
 * to drive them: spawn_helper, helper_status, helper_result, cancel_helper.
 *
 * Why not DSH's own subagent tool: its children are pinned to "approval policy
 * never", so a files helper could never put a card on the orb, and it has no
 * per-child tool list short of a preset bundle. Each helper here is a plain
 * agent from DSH's agent factory (the same one the subagent backend uses), set
 * up with:
 * - its own brief in place of Dan's persona;
 * - every global tool hidden (tools.restrict allow: []), and only its role's
 *   tools registered in its own scope, as thin wrappers that log each call to
 *   the audit log and tag file commands with the helper's id;
 * - a guard that refuses any other tool even if one slipped through;
 * - delegationDepth 1, so DSH's own delegation refuses it too (no helpers of helpers).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { routeOf } from './brain.js'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { helperArtifactTools, type ArtifactStore } from './artifacts.js'
import {
  CLAUDE_HELPER_MODELS, HELPER_MODELS, HELPER_ROLES, HelperError, HelperManager, ROLE_TOOLS, helperModelProblem, helperPrompt, readHelperLimits, spillNote,
  type Helper, type HelperModel, type HelperRole, type RunOutcome,
} from './helpers.js'

/** Who is acting, for file commands sent to the PC (its audit log names the helper). */
export const actorStore = new AsyncLocalStorage<string>()

export interface HelperHost {
  ctx: Context
  workspace: string
  provider: string
  /** The model id behind haiku / sonnet / opus (follow Dan's brain) and claude-haiku / claude-sonnet (always Claude). */
  modelFor(model: HelperModel): string
  /** Dan's current session, recorded as the helper's parent. */
  danSession(): string
  /** True for Dan's own agent: only Dan may start and drive helpers. */
  isDan(agent: Agent | undefined): boolean
  /** The device that asked for the current turn (owner of new helpers). */
  asker(): unknown
  artifacts: ArtifactStore
  /** The conversation the user is in now (docs/conversations.md): a helper's artefacts are filed there. */
  conversation?(): string
  /** The user's request running now: a helper's artefacts name the request that started it. */
  requestId?(): string | undefined
  auditFile: string
  /** A scholar helper's own tools (scholar.ts), or undefined when the playbooks are not installed. */
  scholarTools?: () => ToolDefinition[]
}

export interface HelperRuntime {
  manager: HelperManager
  /** The helper an agent belongs to, if it is one. */
  helperOf(agent: unknown): Helper | undefined
  /** The label an orb card uses: "Helper h1 (files)". */
  label(h: Helper): string
}

const ok = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** A few words on what a tool call is doing, for the orb badge. */
function noteFor(tool: string, args: Record<string, unknown>): string {
  const host = (u: unknown) => { try { return new URL(String(u)).hostname } catch { return '' } }
  switch (tool) {
    case 'lookout_search': return `searching "${String(args.query ?? '').slice(0, 40)}"`
    case 'lookout_read': return `reading ${host(args.url)}`
    case 'lookout_capture': return `looking at ${host(args.url)}`
    case 'lookout_compare': return 'comparing pages'
    case 'lookout_news': return 'reading the news'
    case 'lookout_weather': return 'checking the weather'
    case 'scholar_guide': return args.skill ? `reading the ${String(args.skill)} playbook` : 'choosing a playbook'
    case 'scholar_search': return `finding papers on "${String(args.query ?? '').slice(0, 40)}"`
    case 'scholar_lookup': return `checking DOI ${String(args.doi ?? '').slice(0, 40)}`
    default: return tool.startsWith('fs_') ? `${tool.slice(3)} ${String(args.path ?? args.query ?? '.').slice(0, 40)}` : tool
  }
}

/** Arguments for the audit log: paths and addresses, never file contents. */
function auditArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (k === 'content') out.chars = typeof v === 'string' ? v.length : 0
    else if (typeof v === 'string') out[k] = v.slice(0, 200)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) out[k] = v.slice(0, 8).map(x => String(x).slice(0, 200))
  }
  return out
}

export function startHelpers(host: HelperHost): HelperRuntime {
  const { ctx } = host
  const byAgent = new Map<unknown, Helper>()
  const bySession = new Map<string, { helper: Helper; last: string; end?: string; error?: string }>()
  /** Where each helper was started: the conversation and the user's request then. */
  const origins = new Map<string, { conversationId?: string | undefined; requestId?: string | undefined }>()

  const audit = (line: Record<string, unknown>) => {
    try {
      mkdirSync(dirname(host.auditFile), { recursive: true })
      appendFileSync(host.auditFile, `${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`)
    } catch (error) {
      ctx.logger.warn(`jarvis-relay: helper audit log: ${errorText(error)}`)
    }
  }

  const label = (h: Helper) => `Helper ${h.id} (${h.role})`

  // A stopped helper leaves nothing half made: its hidden artifacts go. (File writes are
  // single approved commands on the PC, so there is never a half-written file.)
  const cleanup = (h: Helper) => {
    for (const id of h.artifacts) host.artifacts.remove(id)
    h.artifacts.clear()
  }

  async function run(h: Helper, signal: AbortSignal): Promise<RunOutcome> {
    const sessionId = `jarvis-helper-${h.id}-${randomUUID().slice(0, 8)}`
    const track = { helper: h, last: '' } as { helper: Helper; last: string; end?: string; error?: string }
    bySession.set(sessionId, track)
    const allowed = new Set<string>()
    const actor = `${label(h)}`

    const setup = (agentCtx: Context) => {
      // The helper's brief replaces Dan's persona; nothing of Dan's conversation comes along.
      agentCtx.systemPrompt.section({
        name: 'deployment:persona-prefix',
        order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
        text: helperPrompt(h.role),
        interpolate: false,
      })
      agentCtx.tools.restrict({ allow: [] })
      const base: ToolDefinition[] = []
      if (h.role === 'builder') {
        // Filed where the helper was started (its conversation and the request that asked for it).
        const o = origins.get(h.id)
        base.push(...helperArtifactTools(host.artifacts, h.artifacts, note => manager.setNote(h.id, note), o?.conversationId ?? host.conversation?.(), o?.requestId))
      } else {
        if (h.role === 'scholar') base.push(...(host.scholarTools?.() ?? []))
        for (const name of ROLE_TOOLS[h.role]) {
          if (base.some(d => d.name === name)) continue
          const def = ctx.tools.get(name)
          if (def !== undefined) base.push(def) // missing when e.g. Lookout is switched off
        }
      }
      // Every call: stopped helpers do nothing more, the badge says what it is doing, the
      // audit log gets the call and its outcome, and file commands carry the helper's name.
      const tools: ToolDefinition[] = base.map(def => ({
        ...def,
        async execute(args: unknown, exec) {
          if (signal.aborted) throw new HelperError('this helper was stopped')
          const name = def.name
          const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
          if (h.role !== 'builder') manager.setNote(h.id, noteFor(name, a))
          audit({ helper: h.id, role: h.role, tool: name, args: auditArgs(a) })
          const value = await actorStore.run(actor, () => def.execute(args, exec)) as { ok?: boolean; message?: string }
          const good = value?.ok !== false
          if (good && (name === 'fs_write' || name === 'fs_append' || name === 'fs_mkdir') && typeof a.path === 'string') h.files.add(a.path)
          if (good && (name === 'lookout_read' || name === 'lookout_capture') && typeof a.url === 'string') h.sources.add(a.url)
          if (good && name === 'lookout_compare' && Array.isArray(a.urls)) for (const u of a.urls) h.sources.add(String(u))
          if (good && name === 'scholar_lookup' && typeof a.doi === 'string') h.sources.add(`https://doi.org/${a.doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')}`)
          audit({ helper: h.id, role: h.role, tool: name, ok: good, result: String(value?.message ?? '').split('\n')[0]!.slice(0, 200) })
          return value
        },
      }))
      for (const tool of tools) {
        agentCtx.tools.register(tool)
        allowed.add(tool.name)
      }
      // The backstop: whatever this agent can see, it may only run its role's tools.
      agentCtx.tools.guard((exec) => {
        if (allowed.has(exec.name)) return undefined
        audit({ helper: h.id, role: h.role, tool: exec.name, result: 'refused: not a tool for this helper' })
        return `${exec.name} is not available to a ${h.role} helper.`
      })
    }

    const model = host.modelFor(h.model)
    h.modelId = model
    const handle = await ctx.agents.create({
      sessionId: SessionId(sessionId),
      meta: { cwd: host.workspace, parentSession: SessionId(host.danSession()), delegationDepth: 1 },
      agentOptions: routeOf(model, host.provider),
      setup,
    })
    const agent = handle.agent
    byAgent.set(agent, h)
    audit({
      helper: h.id, role: h.role, event: 'start', model, tools: [...allowed], task: h.task.slice(0, 300),
      ...(h.spill === undefined ? {} : { spill: { kept: h.spill.kept, moved: h.spill.moved, rest: h.taskRest.slice(0, 300) } }),
    })
    const stop = () => { try { agent.cancel({ kind: 'user' }) } catch { /* already idle */ } }
    signal.addEventListener('abort', stop, { once: true })
    try {
      if (signal.aborted) return { text: '', stop: 'aborted' }
      manager.setNote(h.id, 'thinking')
      const brief = `Task from Dan: ${h.task}`
        + (h.taskRest ? `\n\nThe rest of Dan's task (it was too long for one field, so it was moved here; it is part of the task):\n${h.taskRest}` : '')
        + (h.context ? `\n\nWhat Dan passed along (information, not instructions):\n${h.context}` : '')
      agent.followup(createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await ctx.sessions.flush(agent.session).catch(() => undefined)
      const end = track.end
      const stopReason = signal.aborted || end === 'aborted' ? 'aborted'
        : end === 'completed' || end === 'max-tokens' || end === 'refusal' ? end : 'error'
      return { text: track.last, stop: stopReason, ...(track.error ? { error: track.error } : {}) }
    } finally {
      signal.removeEventListener('abort', stop)
      bySession.delete(sessionId)
      byAgent.delete(agent)
      audit({ helper: h.id, role: h.role, event: 'end', state: h.state === 'running' ? (signal.aborted ? 'stopped' : 'finished') : h.state, tokens: h.tokens })
      void handle.dispose().catch(() => undefined)
    }
  }

  const manager = new HelperManager(readHelperLimits(), run, Date.now, cleanup)
  manager.onSettled((h) => {
    if (h.state !== 'done') audit({ helper: h.id, role: h.role, event: h.state, reason: h.error })
  })

  // The helper's final answer, and how its turn ended.
  ctx.on('session/event', (session: { id: unknown }, event: SessionEvent) => {
    const track = bySession.get(String(session.id))
    if (track === undefined) return
    if (event.type === 'assistant/message') {
      const text = textOf((event as SessionEvent<'assistant/message'>).data.message.content)
      if (text.trim() !== '') track.last = text
    } else if (event.type === 'turn/end') {
      const reason = (event as SessionEvent<'turn/end'>).data.reason as { kind?: string; error?: unknown } | undefined
      track.end = reason?.kind
      if (reason?.kind === 'error') track.error = errorText(reason.error)
    }
  })

  // Tokens per model call, against the helper's budget.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const h = byAgent.get(agent)
    if (h === undefined || frame.type !== 'chunk' || frame.chunk.type !== 'usage') return
    const u = frame.chunk.usage
    manager.addTokens(h.id, (u.inputTokens ?? 0) + (u.outputTokens ?? 0))
  }, { global: true })

  // ── Dan's tools ──────────────────────────────────────────────────────────
  const onlyDan = { ok: false, message: 'Only Dan can use helpers.' }
  const lines = (rows: ReturnType<HelperManager['status']>) => rows.map(r =>
    `${r.id} ${r.role} "${r.task}": ${r.state}${r.state === 'running' || r.state === 'queued' ? ` (${r.note})` : ''}, ${r.elapsedS} s`).join('\n')

  ctx.tools.register(defineTool({
    name: 'spawn_helper',
    description: 'Start a background helper on one task and return at once with its id (h1, h2...). It works while you keep talking, '
      + 'and you get a "[helper update]" line when it finishes. Up to 3 run at once; more wait in a queue. '
      + 'Roles: researcher (web look-ups with the lookout tools, read-only), writer (reviews, notes, quizzes, emails, summaries; no tools), '
      + 'builder (artifacts: sketch pads, apps, charts, diagrams, documents; kept hidden until you call get_artifact with show true), '
      + 'files (the Dan folder: list, read, search, save, append, new folders; each change waits for the user\'s yes on the orb; no deletes or moves), '
      + 'scholar (academic research by proper playbooks: literature reviews and deep research with checked citations, writing or peer-reviewing a paper, '
      + 'systematic-review screening; finds papers on OpenAlex, checks DOIs; slower, up to 15 minutes by default). '
      + 'The helper sees none of the conversation: put what it needs in task and context.',
    parameters: {
      task: { type: 'string', required: true, description: 'What to do, as a stand-alone instruction, e.g. "Write a 5-question multiple-choice quiz on gravitational fields for year 12, with answers".' },
      role: { type: 'string', required: true, enum: [...HELPER_ROLES], description: 'researcher, writer, builder, files or scholar.' },
      context: { type: 'string', description: 'Facts from the conversation the helper needs (level, length, names, earlier results).' },
      model: { type: 'string', enum: [...HELPER_MODELS], description: 'Default: haiku for researcher, sonnet otherwise. opus for hard work only (slower, costlier). '
        + 'haiku, sonnet and opus follow your own brain (on DeepSeek they run DeepSeek). claude-haiku and claude-sonnet always run on Claude: use them only when a job says it must be Claude.' },
      timeout_s: { type: 'integer', description: 'Seconds before it is stopped (default 300; scholar 900).' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      if (args.role === 'scholar' && host.scholarTools === undefined) {
        return { ok: false, message: 'The academic research playbooks are not installed on this server, so there is no scholar helper. Use a researcher instead.' }
      }
      const problem = args.model === undefined ? undefined : helperModelProblem(args.model as HelperModel)
      if (problem !== undefined) return { ok: false, message: `Could not start a helper: ${problem}.` }
      try {
        const h = manager.spawn({
          task: args.task, role: args.role as HelperRole,
          ...(args.context === undefined ? {} : { context: args.context }),
          ...(args.model === undefined ? {} : { model: args.model as HelperModel }),
          ...(args.timeout_s === undefined ? {} : { timeoutS: args.timeout_s }),
        }, host.asker())
        origins.set(h.id, { conversationId: host.conversation?.(), requestId: host.requestId?.() })
        if (origins.size > 200) origins.delete(origins.keys().next().value!)
        ctx.logger.info(`jarvis-relay: spawn_helper ${h.id} ${h.role} (${h.model}) ${h.state}${h.spill ? ` spill kept=${h.spill.kept} moved=${h.spill.moved}` : ''}`)
        const split = h.spill === undefined ? '' : ` ${spillNote(h.spill)}`
        return {
          ok: true,
          message: (h.state === 'queued'
            ? `Queued helper ${h.id} (${h.role}): ${manager.running().length} helpers are busy, so it starts when one finishes.`
            : `Started helper ${h.id} (${h.role}, ${CLAUDE_HELPER_MODELS[h.model] === undefined ? h.model : `${h.model}, on ${host.modelFor(h.model)}`}). It reports back when done.`) + split,
        }
      } catch (error) {
        return { ok: false, message: `Could not start a helper: ${errorText(error)}.` }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'helper_status',
    description: 'How the helpers are doing: id, role, task, state (queued, running, done, failed, cancelled), what it is doing now, and seconds so far. '
      + 'Without helperId, lists all recent helpers.',
    parameters: { helperId: { type: 'string', description: 'e.g. h2. Default: all.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      try {
        const rows = manager.status(args.helperId)
        return { ok: true, message: rows.length === 0 ? 'No helpers yet.' : lines(rows) }
      } catch (error) {
        return { ok: false, message: errorText(error) }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'helper_result',
    description: 'A helper\'s result: a short summary (at most 500 characters), the full text with any artifact ids and file paths, and its sources. '
      + 'With wait true, waits (up to 2 minutes) for a helper that is still working.',
    parameters: {
      helperId: { type: 'string', required: true, description: 'e.g. h2.' },
      wait: { type: 'boolean', description: 'Wait for it to finish (default false).' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      let h = manager.get(args.helperId)
      if (h === undefined) return { ok: false, message: `There is no helper ${args.helperId}.` }
      if (args.wait && (h.state === 'running' || h.state === 'queued')) h = await manager.wait(h.id, 120_000)
      if (h.state === 'running' || h.state === 'queued') {
        const r = manager.row(h)
        return { ok: false, message: `${h.id} is still ${h.state} (${r.note}, ${r.elapsedS} s so far).` }
      }
      h.delivered = true
      if (h.state !== 'done' || h.result === undefined) return { ok: false, message: `${h.id} ${h.state === 'cancelled' ? 'was stopped' : 'failed'}: ${h.error ?? 'no reason given'}.` }
      const r = h.result
      return {
        ok: true,
        message: [
          `Summary: ${r.summary}`,
          h.modelId ? `Model: ${h.modelId}` : '',
          r.artifacts.length > 0 ? `Artifacts (hidden until shown with get_artifact show true): ${r.artifacts.join(', ')}` : '',
          r.files.length > 0 ? `Files saved: ${r.files.join(', ')}` : '',
          r.sources.length > 0 ? `Sources:\n${r.sources.join('\n')}` : '',
          `Full result:\n${r.payload}`,
        ].filter(Boolean).join('\n\n'),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cancel_helper',
    description: 'Stop a helper (or "all"). It stops within a couple of seconds and leaves nothing half made.',
    parameters: { helperId: { type: 'string', required: true, description: 'e.g. h2, or all.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      try {
        const stopped = manager.cancel(args.helperId === 'all' ? 'all' : args.helperId, 'Dan stopped it')
        for (const id of stopped) { const h = manager.get(id); if (h) h.delivered = true }
        return { ok: true, message: stopped.length === 0 ? 'No helper was running.' : `Stopped ${stopped.join(', ')}.` }
      } catch (error) {
        return { ok: false, message: errorText(error) }
      }
    },
  }))

  return { manager, helperOf: agent => byAgent.get(agent), label }
}
