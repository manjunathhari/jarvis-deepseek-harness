/**
 * Startup check for leftovers of the old identity (Jarvis voiced as George)
 * that DSH would feed back to the model: AGENTS.md / CLAUDE.md instruction
 * files it loads automatically, and notes George may have written in his
 * workspace. Prints file names and which old names they mention, never their
 * contents, to the container log so they can be found without a shell.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const OLD_NAMES = ['George', 'Jarvis', 'Manj'] as const
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']
const MAX_READ = 256 * 1024

export interface Finding { path: string; bytes: number; mentions: string[]; autoLoaded: boolean }

function mentionsIn(path: string): string[] {
  try {
    const text = readFileSync(path, 'utf8').slice(0, MAX_READ)
    return OLD_NAMES.filter(n => text.includes(n))
  } catch {
    return []
  }
}

function sizeOf(path: string): number | undefined {
  try {
    const s = statSync(path)
    return s.isFile() ? s.size : undefined
  } catch {
    return undefined
  }
}

/** Files up to `depth` levels under `dir` (text-like ones only). */
function walk(dir: string, depth: number, out: string[]): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (name === 'node_modules' || name.startsWith('.git')) continue
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory() && depth > 0) walk(p, depth - 1, out)
    else if (st.isFile() && /\.(md|txt|json|ya?ml)$/i.test(name) && out.length < 500) out.push(p)
  }
}

export function findOldIdentity(dshHome: string, workspace: string): Finding[] {
  const findings: Finding[] = []
  const agentsHome = process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents')
  // Instruction files DSH loads into every new conversation.
  for (const dir of [dshHome, agentsHome, workspace]) {
    for (const name of INSTRUCTION_FILES) {
      const p = join(dir, name)
      const bytes = sizeOf(p)
      if (bytes !== undefined) findings.push({ path: p, bytes, mentions: mentionsIn(p), autoLoaded: true })
    }
  }
  // Notes the old assistant may have written in its workspace.
  const files: string[] = []
  walk(workspace, 3, files)
  for (const p of files) {
    if (findings.some(f => f.path === p)) continue
    const mentions = mentionsIn(p)
    if (mentions.length > 0) findings.push({ path: p, bytes: sizeOf(p) ?? 0, mentions, autoLoaded: false })
  }
  return findings
}

export function reportOldIdentity(dshHome: string, workspace: string): Finding[] {
  const findings = findOldIdentity(dshHome, workspace)
  const say = (line: string) => process.stdout.write(`jarvis-relay: ${line}\n`)
  if (findings.length === 0) say('identity check: no instruction files or notes mention George, Jarvis or Manj')
  for (const f of findings) {
    say(`identity check: ${f.path} (${f.bytes} bytes${f.autoLoaded ? ', loaded into every conversation' : ''})`
      + `${f.mentions.length ? ` mentions ${f.mentions.join(', ')}` : ''}`)
  }
  return findings
}
