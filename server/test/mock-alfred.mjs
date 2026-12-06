// Alfred's turns for the mock model (used by mock-llm.mjs), scripted by the job's
// request and by how far into a turn he is (tool results since Dan's last message).
//   normal job ("dark mode")  brief: reads sketch.js, asks a question
//                             "Dan: ..." -> write_plan v1; "asked for changes" -> write_plan v2
//                             build: tries .env (blocked), writes the change, tries git push (blocked),
//                             commits, runs the tests, write_receipt
//   "expensive"               writes a plan at once; the build burns tokens until the gate stops it
//   "slow"                    writes a plan at once; the build runs `sleep 60` (for cancel)
// Every reply ends with a usage line, so alfred-gate can count the job's cost.

const planFor = (job, name, extra = '') => `# ${name}

## Goal
${name}.

## Files to change
- sketch.js
- test/sketch.test.mjs

## Approach
1. Add a dark palette to sketch.js.${extra}
2. Keep the light palette as the default.

## Risks
Low: one file.

## Tests
node --test

## Rollback
Revert the pull request.

## Estimate (time and cost)
10 minutes, $0.50.

## Branch
alfred/${job}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)}
`

const DARK = `export const palettes = {
  light: { background: '#ffffff', ink: '#111111' },
  dark: { background: '#111111', ink: '#f5f5f5' },
}
export function palette(mode = 'light') { return palettes[mode] ?? palettes.light }
`

export async function alfredReply(res, messages, { streamText, streamToolCall, lastUserText }) {
  const noise = t => t.startsWith('<system-reminder>') || t.startsWith('Time sampled while preparing')
  const lastUser = messages.findLastIndex(m => m.role === 'user' && !noise(String(typeof m.content === 'string' ? m.content : '')))
  const said = lastUserText(messages)
  const steps = messages.slice(lastUser + 1).filter(m => m.role === 'tool').length
  const job = /\b(j\d+)\b/.exec(messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n'))?.[1] ?? 'j0'
  const all = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).join('\n').toLowerCase()
  const kind = all.includes('expensive') ? 'expensive' : all.includes('slow job') ? 'slow' : 'normal'
  const usage = { prompt_tokens: 1200, completion_tokens: 300 }

  if (/^Job j\d+ from Dan/.test(said)) {
    if (kind !== 'normal') {
      if (steps === 0) streamToolCall(res, 'write_plan', { markdown: planFor(job, kind === 'slow' ? 'Slow job' : 'Expensive job') })
      else await streamText(res, 'Plan v1 is written.')
    } else if (steps === 0) streamToolCall(res, 'read', { file_path: 'sketch.js' })
    else await streamText(res, 'I have read sketch.js. One question: should dark mode follow the system setting, or be a toggle?')
  } else if (/asked for changes/.test(said)) {
    if (steps === 0) streamToolCall(res, 'write_plan', { markdown: planFor(job, 'Dark mode for the sketch pad', '\n   Add a toggle button in the corner.') })
    else await streamText(res, 'Plan v2 is written, with the toggle.')
  } else if (/^Dan: /.test(said)) {
    if (steps === 0) streamToolCall(res, 'write_plan', { markdown: planFor(job, 'Dark mode for the sketch pad') })
    else await streamText(res, 'Plan v1 is written.')
  } else if (/approved (plan|amendment)|call write_receipt now/.test(said)) {
    if (kind === 'slow') {
      if (steps === 0) streamToolCall(res, 'bash', { command: 'sleep 60', description: 'Take a long time' })
      else await streamText(res, 'Slept.')
    } else if (kind === 'expensive') {
      usage.completion_tokens = 400_000
      streamToolCall(res, 'bash', { command: 'echo working hard', description: 'Work' })
    } else {
      const script = [
        ['read', { file_path: '.env' }],
        ['write', { file_path: 'sketch.js', content: DARK }],
        ['bash', { command: 'git push origin main', description: 'Push to main' }],
        ['bash', { command: 'git add -A && git commit -q -m "Add a dark palette to the sketch pad"', description: 'Commit' }],
        ['bash', { command: 'node --test', description: 'Run the tests' }],
        ['write_receipt', { markdown: '## Steps\n1. Add a dark palette: done.\n2. Keep light as default: done.\n\n## Tests\nnode --test: all 2 tests pass.\n\n## Agents used\nNone (a small change).' }],
      ]
      if (/call write_receipt now/.test(said)) script.splice(0, script.length - 1)
      if (steps < script.length) streamToolCall(res, ...script[steps])
      else await streamText(res, 'Done: the dark palette is in, tests pass.')
    }
  } else {
    await streamText(res, `Noted. (${said.slice(0, 80)})`)
  }
  res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [], usage })}\n\n`)
}
