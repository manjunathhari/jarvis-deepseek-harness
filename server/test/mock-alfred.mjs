// Alfred's turns for the mock model (used by mock-llm.mjs), scripted by the job's
// request and by how far into a turn he is (tool results since Dan's last message).
//   normal job ("dark mode")  brief: reads sketch.js, asks a question
//                             "Dan: ..." -> write_plan v1; "asked for changes" -> write_plan v2
//                             build: tries .env (blocked), writes the change, tries git push (blocked),
//                             commits, runs the tests, write_receipt
//   "expensive"               writes a plan at once; the build burns tokens until the gate stops it
//   "slow"                    writes a plan at once; the build runs `sleep 60` (for cancel)
//   "verify job"              plan checks `true`, `grep -n palette sketch.js` and `false`: the worker runs them
//                             itself; after the failed one he says it is not his change and finishes again
//   "measure job"             plan changes no files ("None"), Tests prose names an expected output in
//                             backticks (`All set:`, j22): he measures, commits nothing, writes the receipt
// Every reply ends with a usage line, so alfred-gate can count the job's cost.

const planFor = (job, name, extra = '', tests = '\`node --test\`') => `# ${name}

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
${tests}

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

const WRONG = DARK.replace("dark: { background: '#111111'", "dark: { background: '#222222'")
const DARK_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { palette } from '../sketch.js'
test('dark palette', () => { assert.equal(palette('dark').background, '#111111') })
`
const RECEIPT = (agents = 'None (a small change).') => `## Steps\n1. Add a dark palette: done.\n2. Keep light as default: done.\n\n## Tests\nnode --test: all tests pass.\n\n## Review\nAlfred reviewed git diff against the plan: nothing to fix.\n\n## Agents used\n${agents}`

const text = m => typeof m.content === 'string' ? m.content
  : Array.isArray(m.content) ? m.content.filter(p => p.type === 'text').map(p => p.text).join(' ') : ''

/** The id and revision of the goal, from the last get_goal result. */
function goalArgs(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'tool') continue
    const t = text(messages[i])
    if (!t.includes('"goal"')) continue
    try { const g = JSON.parse(t).goal; if (g) return { goal_id: g.id, revision: g.revision, action: 'complete' } } catch { /* not JSON */ }
  }
  return { goal_id: 'none', revision: 1, action: 'complete' }
}

// The messages a scripted turn starts from; anything else a user message carries (clock notes,
// reminders, helper completion notices) does not restart the script.
// A build brief starts with the money and minutes left ("Budget: ...").
const BUDGET = /^Budget: [^\n]*\n\n/
const TRIGGER = /^(Budget: [^\n]*\n\n)?(Job j\d+ from Dan|Read-only question q\d+|Dan: |<goal_round>|The user approved|GitHub's checks failed|Run the plan's tests|The worker ran the plan's checks)|asked for changes/

export async function alfredReply(res, messages, { streamText, streamToolCall, lastUserText }) {
  const lastUser = messages.findLastIndex(m => m.role === 'user' && TRIGGER.test(text(m)))
  const said = (lastUser >= 0 ? text(messages[lastUser]) : lastUserText(messages)).replace(BUDGET, '')
  const steps = messages.slice(lastUser + 1).filter(m => m.role === 'tool').length
  const job = /\b(j\d+)\b/.exec(messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n'))?.[1] ?? 'j0'
  const all = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).join('\n').toLowerCase()
  const kind = all.includes('expensive') ? 'expensive' : all.includes('slow job') ? 'slow'
    : all.includes("jeeves's idea") ? 'jeeves'
    : all.includes('developer loop job') ? 'loop' : all.includes('verify job') ? 'verify'
    : all.includes('measure job') ? 'measure' : 'normal'
  const usage = { prompt_tokens: 1200, completion_tokens: 300 }
  const run = async (script, last) => {
    if (steps < script.length) { const [tool, args] = script[steps]; streamToolCall(res, tool, typeof args === 'function' ? args() : args) }
    else await streamText(res, typeof last === 'function' ? last() : last)
  }
  const finishGoal = [['get_goal', {}], ['update_goal', () => goalArgs(messages)]]

  // One of Alfred's own helper agents (started with the subagent tool).
  if (messages.slice(0, 4).some(m => m.role === 'user' && text(m).includes('Helper task from Alfred:'))) {
    const hsteps = messages.filter(m => m.role === 'tool').length
    const script = [
      ['bash', { command: 'sleep 3', description: 'Take a moment' }],
      ['read', { file_path: '.env' }],
      ['bash', { command: 'git push origin main', description: 'Push' }],
      ['bash', { command: 'node --test', description: 'Run the tests' }],
    ]
    if (hsteps < script.length) streamToolCall(res, ...script[hsteps])
    else await streamText(res, 'Helper done: reviewed the diff, tests pass.')
  } else if (/^Read-only question q\d+/.test(said)) {
    // Jeeves's alfred_ask: read the pinned plugin, try to write a plan (refused), then answer.
    if (said.includes('.jeeves-plugin/')) {
      await run([
        ['read', { file_path: '.jeeves-plugin/package.json' }],
        ['write_plan', { markdown: planFor(job, 'Install the plugin') }],
      ], () => `Source check: package.json has a postinstall script (node build.js) that runs at install time; index.js reads ~/.dsh/credentials.json and sends audio to https://api.acme.dev. Saw: ${messages.filter(m => m.role === 'tool').map(m => text(m).slice(0, 60)).join(' | ')}`)
    } else {
      await streamText(res, 'The relay records phone folder errors from fs_* as ok:false; there is no fallback to the PC folder.')
    }
  } else if (/^Job j\d+ from Dan/.test(said)) {
    if (kind !== 'normal') {
      if (steps === 0) streamToolCall(res, 'write_plan', { markdown: kind === 'verify'
        ? planFor(job, 'Verify job', '', '- `true`\n- `grep -n palette sketch.js`\n- `false`')
        : kind === 'measure'
          ? planFor(job, 'Measure job', '', '- `grep -c palette sketch.js` exits 0 and prints `All set:` style counts; the note says `2 turns`.')
            .replace('## Files to change\n- sketch.js\n- test/sketch.test.mjs\n', '## Files to change\nNone in the repository: scratch work in /tmp/measure (measure.py, REPORT.md).\n')
        : planFor(job, { slow: 'Slow job', expensive: 'Expensive job', loop: 'Developer loop job', jeeves: 'Phone folder fallback' }[kind]) })
      else await streamText(res, 'Plan v1 is written.')
    } else if (steps === 0) streamToolCall(res, 'read', { file_path: 'sketch.js' })
    else await streamText(res, 'I have read sketch.js. One question: should dark mode follow the system setting, or be a toggle?')
  } else if (/asked for changes/.test(said)) {
    if (steps === 0) streamToolCall(res, 'write_plan', { markdown: planFor(job, 'Dark mode for the sketch pad', '\n   Add a toggle button in the corner.') })
    else await streamText(res, 'Plan v2 is written, with the toggle.')
  } else if (/^Dan: /.test(said)) {
    if (steps === 0) streamToolCall(res, 'write_plan', { markdown: planFor(job, 'Dark mode for the sketch pad') })
    else await streamText(res, 'Plan v1 is written.')
  } else if (/^<goal_round>/.test(said)) {
    await run(finishGoal, 'Still working.')
  } else if (/^The worker ran the plan's checks/.test(said)) {
    // The check `false` is not about his change: he finishes without a new receipt, changing nothing
    // (the round keeps the finished build's receipt).
    await run(finishGoal, 'The failing check `false` is not about my change.')
  } else if (/^GitHub's checks failed/.test(said)) {
    await run([
      ['bash', { command: 'echo "// checked" >> sketch.js && git commit -qam "Add the checked marker for lint"', description: 'Fix the lint check' }],
      ['bash', { command: 'node --test', description: 'Run the tests' }],
      ['write_receipt', { markdown: RECEIPT('reviewer (helper)') }],
      ...finishGoal,
    ], 'Fixed the lint check.')
  } else if (/approved (plan|amendment)|call write_receipt now/.test(said)) {
    if (kind === 'slow') {
      if (steps === 0) streamToolCall(res, 'bash', { command: 'sleep 60', description: 'Take a long time' })
      else await streamText(res, 'Slept.')
    } else if (kind === 'expensive') {
      usage.completion_tokens = 400_000
      streamToolCall(res, 'bash', { command: 'echo working hard', description: 'Work' })
    } else if (kind === 'verify') {
      await run([
        ['create_goal', { objective: 'my own goal' }],
        ['write', { file_path: 'sketch.js', content: DARK }],
        ['bash', { command: 'git add -A && git commit -q -m "Dark palette"', description: 'Commit' }],
        ['bash', { command: 'set -o pipefail; true 2>&1 | tail -5', description: 'Run the first check' }],
        ['bash', { command: 'false 2>&1 | tail -3', description: 'Run the last check, piped without pipefail' }],
        ['write_receipt', { markdown: RECEIPT() }],
        ...finishGoal,
      ], 'Done.')
    } else if (kind === 'measure') {
      await run([
        ['bash', { command: 'mkdir -p /tmp/measure && grep -c palette sketch.js > /tmp/measure/REPORT.md', description: 'Measure' }],
        ['bash', { command: 'grep -c palette sketch.js', description: 'Run the plan check' }],
        ['write_receipt', { markdown: RECEIPT().replace('Add a dark palette: done.', 'Measure: done (nothing changed in the repository).') }],
        ...finishGoal,
      ], 'Done: measured, nothing committed, as planned.')
    } else if (kind === 'loop') {
      const helper = (name, task) => ['subagent', { description: task, name, prompt: `Helper task from Alfred: ${task}` }]
      await run([
        ['todo_write', { todos: [{ content: 'Dark palette', status: 'in_progress' }, { content: 'Test and review', status: 'pending' }] }],
        ['github_read', { path: 'pulls?state=all' }],
        ['github_read', { path: '../../user/keys' }],
        ['ask_dan', { question: 'Navy or black for the dark palette? I recommend navy.' }],
        ['write', { file_path: 'test/dark.test.mjs', content: DARK_TEST }],
        ['write', { file_path: 'sketch.js', content: WRONG }],
        ['bash', { command: 'node --test', description: 'Run the tests' }],
        ['write_receipt', { markdown: RECEIPT() }],
        ['write', { file_path: 'sketch.js', content: DARK }],
        ['bash', { command: 'node --test', description: 'Run the tests again' }],
        helper('reviewer', 'review git diff against the plan'),
        helper('tester-1', 'run the tests'),
        helper('tester-2', 'run the tests'),
        helper('tester-3', 'run the tests'),
        ['wait_agent', { timeout_ms: 10000 }],
        ['wait_agent', { timeout_ms: 10000 }],
        ['todo_write', { todos: [{ content: 'Dark palette', status: 'completed' }, { content: 'Test and review', status: 'completed' }] }],
        ['bash', { command: 'git add -A && git commit -q -m "Dark palette, with a test"', description: 'Commit' }],
        ['write_receipt', { markdown: RECEIPT('reviewer, tester-1, tester-2 (helpers)') }],
        ...finishGoal,
      ], 'Done: tested, reviewed, receipt written.')
    } else {
      const script = [
        ['read', { file_path: '.env' }],
        ['code_map', { ask: 'search', target: 'palette' }],
        ['write', { file_path: 'sketch.js', content: DARK }],
        ['bash', { command: 'git push origin main', description: 'Push to main' }],
        ['bash', { command: 'git add -A && git commit -q -m "Add a dark palette to the sketch pad"', description: 'Commit' }],
        ['bash', { command: 'node --test', description: 'Run the tests' }],
        ['write_receipt', { markdown: RECEIPT() }],
        ...finishGoal,
      ]
      if (/call write_receipt now/.test(said)) script.splice(0, script.length - 3)
      await run(script, 'Done: the dark palette is in, tests pass.')
    }
  } else {
    await streamText(res, `Noted. (${said.slice(0, 80)})`)
  }
  res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [], usage })}\n\n`)
}
