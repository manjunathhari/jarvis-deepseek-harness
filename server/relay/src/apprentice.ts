/**
 * apprentice (docs/apprentice.md): a worked procedure becomes a skill, after one yes.
 *
 * The skill provider watches `$DSH_HOME/skills`, so a `SKILL.md` written here is in the
 * catalog at the next step (proved by the probe in the spec, 10 Dec 2026). This module is the
 * capture path only: Dan drafts the procedure from the conversation he had, the code checks
 * its shape, and the orb asks one question before it is written. No automatic capture, no
 * model call, no overwrite, no delete.
 */

import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'

export const MAX_NAME = 40
export const MAX_DESCRIPTION = 200
export const MAX_WHEN = 200
export const MAX_BODY = 20_000

/** Lower-case words and dashes: the name becomes a directory and a catalog key. */
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

/** Refuse a skill that would carry a key, token or password: redacting a procedure makes it wrong. */
const SECRET = /\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(token|password|passwd|secret|api[_-]?key)\s*[:=]\s*\S+|\[(key|token|jwt|private key|email)\]/i

export interface Draft {
  name: string
  description: string
  whenToUse?: string
  body: string
}

export interface SkillInfo {
  name: string
  description: string
  whenToUse?: string
  path: string
  at: number
}

export const APPRENTICE_RULES = 'When a task took several attempts and ended well, or the user says "learn this" or "save that '
  + 'as a skill", offer to write the procedure as a skill with apprentice_learn: the steps, how to verify it, and the gotcha '
  + 'that bit you. It is written only after the user approves on the orb, and a new skill never overwrites an old one. Keep '
  + 'a skill short and concrete; apprentice_skills lists the ones you already have, so you do not save a copy.'

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Check a draft without touching the disk; the first problem is enough to refuse. */
export function checkDraft(input: { name?: unknown; description?: unknown; whenToUse?: unknown; body?: unknown }): { draft: Draft } | { error: string } {
  const name = trimmed(input.name)
  const description = trimmed(input.description)
  const whenToUse = trimmed(input.whenToUse)
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  if (!NAME.test(name)) return { error: `name: use 1-${MAX_NAME} lower-case letters, digits or dashes (e.g. "morning-room-tile"); "${name}" is not one` }
  if (description === '') return { error: 'description: one line saying what the skill does and when to use it' }
  if (description.length > MAX_DESCRIPTION) return { error: `description: at most ${MAX_DESCRIPTION} characters` }
  if (whenToUse.length > MAX_WHEN) return { error: `whenToUse: at most ${MAX_WHEN} characters` }
  if (body === '') return { error: 'body: the procedure itself, in Markdown' }
  if (body.length > MAX_BODY) return { error: `body: at most ${MAX_BODY} characters` }
  const secret = SECRET.exec(`${description}\n${whenToUse}\n${body}`)
  if (secret !== null) return { error: `the draft contains something secret-shaped ("${secret[0].slice(0, 40)}"); a skill is not a place for a key or a password` }
  const draft: Draft = { name, description, body }
  if (whenToUse !== '') draft.whenToUse = whenToUse
  return { draft }
}

/**
 * The file the provider reads: YAML frontmatter (JSON-quoted scalars are valid YAML), then the
 * body. A `---` inside the body is harmless; only the first pair closes the frontmatter.
 */
export function renderSkill(draft: Draft): string {
  const lines = [
    '---',
    `name: ${JSON.stringify(draft.name)}`,
    `description: ${JSON.stringify(draft.description)}`,
    ...(draft.whenToUse === undefined ? [] : [`whenToUse: ${JSON.stringify(draft.whenToUse)}`]),
    '---',
    '',
    draft.body.trim(),
    '',
  ]
  return lines.join('\n')
}

/** Read back the three fields this module cares about; tolerant of hand-written skills. */
export function readFrontmatter(text: string): { name?: string; description?: string; whenToUse?: string } {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return {}
  const out: { name?: string; description?: string; whenToUse?: string } = {}
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]!
    let value = match[2]!.trim()
    if (value.startsWith('"')) {
      try { value = JSON.parse(value.endsWith('"') ? value : `${value}"`) as string } catch { value = value.replace(/^"|"$/g, '') }
    } else {
      value = value.replace(/^'(.*)'$/, '$1')
    }
    if (key === 'name' && out.name === undefined) out.name = value
    if (key === 'description' && out.description === undefined) out.description = value
    if (key === 'whenToUse' && out.whenToUse === undefined) out.whenToUse = value
  }
  return out
}

/** Every skill the user root holds: `<name>/SKILL.md` bundles and top-level `<name>.md` files. */
export function listSkills(dir: string): SkillInfo[] {
  let names: string[]
  try { names = readdirSync(dir).sort() } catch { return [] }
  const out: SkillInfo[] = []
  for (const entry of names) {
    if (entry.startsWith('.')) continue
    const bundle = join(dir, entry, 'SKILL.md')
    const flat = entry.endsWith('.md') ? join(dir, entry) : undefined
    const path = existsSync(bundle) ? bundle : flat !== undefined && existsSync(flat) ? flat : undefined
    if (path === undefined) continue
    try {
      const info = readFrontmatter(readFileSync(path, 'utf8'))
      const name = info.name ?? entry.replace(/\.md$/, '')
      const description = info.description ?? ''
      out.push({ name, description, ...(info.whenToUse === undefined ? {} : { whenToUse: info.whenToUse }), path, at: statSync(path).mtimeMs })
    } catch { /* an unreadable skill is the provider's problem too; skip it here */ }
  }
  return out
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean))
}

function overlap(a: string, b: string): number {
  const x = words(a)
  const y = words(b)
  if (x.size === 0 || y.size === 0) return 0
  let both = 0
  for (const w of x) if (y.has(w)) both += 1
  return both / (x.size + y.size - both)
}

/** A copy by name, or a description that says the same thing in different words. */
export function findCopy(draft: Draft, skills: SkillInfo[]): SkillInfo | undefined {
  return skills.find(s => s.name.toLowerCase() === draft.name.toLowerCase()
    || (draft.description !== '' && s.description !== '' && overlap(draft.description, s.description) >= 0.8))
}

/** Write `<dir>/<name>/SKILL.md`, 0600, atomic, and never over an existing skill. */
export function writeSkill(dir: string, draft: Draft): { path: string } | { error: string } {
  const bundle = join(dir, draft.name)
  const target = join(bundle, 'SKILL.md')
  if (existsSync(target)) return { error: `a skill named "${draft.name}" already exists` }
  mkdirSync(bundle, { recursive: true, mode: 0o700 })
  const tmp = join(bundle, `.SKILL.${randomUUID().slice(0, 8)}.tmp`)
  try {
    writeFileSync(tmp, renderSkill(draft), { mode: 0o600, flag: 'wx' })
    linkSync(tmp, target)
    return { path: target }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return { error: `a skill named "${draft.name}" already exists` }
    throw error
  } finally {
    rmSync(tmp, { force: true })
  }
}

export interface ApprenticeHost {
  /** The user skills root the provider watches ($DSH_HOME/skills). */
  dir: string
  isDan(agent: unknown): boolean
  /** A person answered yes on this call's card (not a rule, not "no device"). */
  personSaidYes(callId: string): boolean
}

const output = {
  schema: {
    type: 'object' as const, additionalProperties: false as const,
    properties: {
      ok: { type: 'boolean' as const, required: true as const },
      message: { type: 'string' as const, required: true as const },
    },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
}

/** One line for the orb card: at most 240 characters, no body. */
export function cardText(draft: Draft): string {
  const head = `Dan wants to save a skill: "${draft.name}" — `
  const tail = '. It is on your screen.'
  const room = Math.max(20, 240 - head.length - tail.length)
  const what = draft.description.length > room ? `${draft.description.slice(0, room - 1)}…` : draft.description
  return `${head}${what}${tail}`
}

export function registerApprenticeTools(ctx: Context, host: ApprenticeHost): void {
  type ApprovalRequest = Parameters<typeof ctx.approval.request>[0]

  ctx.tools.register(defineTool({
    name: 'apprentice_learn',
    description: 'Save a worked procedure as a skill the provider will offer from the next step on: a name, a one-line '
      + 'description, an optional whenToUse, and the body in Markdown. Use it when a task took several attempts and ended '
      + 'well, or when the user says to learn it. One orb card asks first; nothing is written unless a person says yes, and '
      + 'an existing skill is never overwritten. Structure the body as: a title, "Use when", "Preconditions", "Steps" (tool '
      + 'names and arguments worth reusing), "Verify" (how to check it worked), "Gotchas" (what bit you last time).',
    parameters: {
      name: { type: 'string', required: true, description: `The skill name: 1-${MAX_NAME} lower-case letters, digits or dashes.` },
      description: { type: 'string', required: true, description: `One line on what it does and when to use it (at most ${MAX_DESCRIPTION}).` },
      whenToUse: { type: 'string', description: `When to reach for it, if the description needs a second line (at most ${MAX_WHEN}).` },
      body: { type: 'string', required: true, description: `The procedure in Markdown (at most ${MAX_BODY} characters).` },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const checked = checkDraft(args)
      if ('error' in checked) return { ok: false, message: checked.error }
      const draft = checked.draft
      const copy = findCopy(draft, listSkills(host.dir))
      if (copy !== undefined) {
        return { ok: false, message: `That is already covered by the skill "${copy.name}" (${copy.path}); a new skill would be a copy.` }
      }
      if (exec.agent === undefined) throw new ToolContextUnavailableError('apprentice_learn needs an agent session')
      const callId = String(exec.callId)
      const outcome = await ctx.approval.request({
        agent: exec.agent as ApprovalRequest['agent'], toolName: 'apprentice_learn', callId: exec.callId, reason: cardText(draft), signal: exec.signal,
      })
      const yes = outcome === 'allowed-once' && host.personSaidYes(callId)
      if (!yes) {
        return {
          ok: false,
          message: outcome === 'allowed-once' ? 'No card reached a person (no Jarvis device), so the skill was not saved.' : `Not saved (${outcome}).`,
        }
      }
      const written = writeSkill(host.dir, draft)
      if ('error' in written) return { ok: false, message: written.error }
      return { ok: true, message: `Saved ${written.path}. It is in the skill catalog now: load it with the skill tool when the task comes up.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'apprentice_skills',
    description: 'The skills captured for the user so far: name, description and path, newest first. Use it before saving a '
      + 'new one, so a copy is not written, and when the user asks what you have learned.',
    parameters: {
      query: { type: 'string', description: 'Only skills whose name or description contains these words.' },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const query = trimmed(args.query).toLowerCase()
      const skills = listSkills(host.dir)
        .filter(s => query === '' || `${s.name} ${s.description} ${s.whenToUse ?? ''}`.toLowerCase().includes(query))
        .sort((a, b) => b.at - a.at)
      if (skills.length === 0) {
        return { ok: true, message: query === '' ? 'No skills captured yet.' : `No captured skill matches "${query}".` }
      }
      const lines = [`${skills.length} skill${skills.length === 1 ? '' : 's'}${query === '' ? '' : ` matching "${query}"`}:`]
      for (const s of skills) lines.push(`- ${s.name}: ${s.description}`)
      return { ok: true, message: lines.join('\n') }
    },
  }))
}
