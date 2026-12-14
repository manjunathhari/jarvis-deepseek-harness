// Unit tests for Alfred's rules: plans, receipts, branches and the tool guard.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeError, planModel, changesCode, failedRun, checkPlan, isTestRun, classifyShell, shellParts, planCostLine, planTestCommands, isWholeCommand, planChangesNothing, missingSections, refusal, section, sha256, touchesSecret, validBranch, RECEIPT_SECTIONS } from '../src/rules.ts'

const plan = `# Dark mode for the sketch pad

## Goal
A dark theme toggle.

## Files to change
- app/ui/sketch.js

## Approach
1. Add CSS variables.
2. Add a toggle.

## Risks
Low.

## Tests
\`npm test\`

## Rollback
Revert the PR.

## Estimate (time and cost)
20 minutes, $1.

## Branch
alfred/j3-sketch-dark-mode
`

test('a complete plan is accepted and names its branch', () => {
  const c = checkPlan('j3', plan)
  assert.equal(c.ok, true, c.problems.join('; '))
  assert.equal(c.branch, 'alfred/j3-sketch-dark-mode')
  assert.equal(section(plan, 'Goal'), 'A dark theme toggle.')
})

test('a plan missing sections or with a bad branch is refused', () => {
  const c = checkPlan('j3', plan.replace('## Rollback\nRevert the PR.\n', '').replace('alfred/j3-sketch-dark-mode', 'main'))
  assert.equal(c.ok, false)
  assert.match(c.problems.join('; '), /## Rollback/)
  assert.match(c.problems.join('; '), /## Branch must name the branch/)
  assert.equal(checkPlan('j3', plan.replace('alfred/j3-', 'alfred/j4-')).ok, false)
  assert.equal(checkPlan('j3', plan.replace('# Dark mode', 'Dark mode')).ok, false)
})

test('branches', () => {
  assert.equal(validBranch('j3', 'alfred/j3-a-b'), true)
  for (const b of ['main', 'alfred/j3-', 'alfred/j3-A', 'alfred/j3-a--b', 'alfred/j3-a/b', `alfred/j3-${'x'.repeat(41)}`]) assert.equal(validBranch('j3', b), false, b)
})

test('sha256 changes with any edit', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.notEqual(sha256(plan), sha256(`${plan} `))
})

test('receipt sections', () => {
  assert.deepEqual(missingSections('## Steps\n## Tests\n## Review\n## Agents used\n', RECEIPT_SECTIONS), [])
  assert.deepEqual(missingSections('## Steps\n', RECEIPT_SECTIONS), ['Tests', 'Review', 'Agents used'])
})

const repo = '/work/jobs/j3/repo'

test('discussion: investigate freely, but nothing is changed before approval', () => {
  assert.equal(refusal('discuss', 'read', { file_path: 'app/ui/sketch.js' }, repo), undefined)
  assert.equal(refusal('discuss', 'grep', { pattern: 'sketch', path: '.' }, repo), undefined)
  assert.equal(refusal('discuss', 'bash', { command: 'git log --oneline -5' }, repo), undefined)
  assert.equal(refusal('discuss', 'bash', { command: 'npm test 2>&1 | tail -20' }, repo), undefined)
  assert.equal(refusal('discuss', 'web_search', { query: 'tauri webview2 iframe' }, repo), undefined)
  assert.equal(refusal('discuss', 'subagent', { prompt: 'find where sketches are saved' }, repo), undefined)
  assert.equal(refusal('discuss', 'write_plan', { markdown: plan }, repo), undefined)
  assert.match(refusal('discuss', 'write', { file_path: 'a.js', content: 'x' }, repo), /waits until the plan is approved/)
  assert.match(refusal('discuss', 'edit', { file_path: 'a.js' }, repo), /waits until the plan is approved/)
  assert.match(refusal('discuss', 'write_receipt', { markdown: 'x' }, repo), /after the plan is approved/)
})

test('a question (alfred_ask) only reads', () => {
  const ask = { ask: true }
  assert.equal(refusal('discuss', 'read', { file_path: '.jeeves-plugin/index.js' }, repo, ask), undefined)
  assert.equal(refusal('discuss', 'bash', { command: 'git log --oneline -5' }, repo, ask), undefined)
  assert.match(refusal('discuss', 'bash', { command: 'npm install' }, repo, ask), /read-only/)
  assert.match(refusal('discuss', 'bash', { command: 'ls; node .jeeves-plugin/build.js' }, repo, ask), /read-only/)
  assert.match(refusal('discuss', 'write_plan', { markdown: plan }, repo, ask), /answer in words/)
  assert.match(refusal('discuss', 'subagent', {}, repo, ask), /not available for a question/)
})

test('building: his whole toolset, with the hard lines held', () => {
  assert.equal(refusal('build', 'write', { file_path: `${repo}/app/x.js`, content: 'x' }, repo), undefined)
  assert.equal(refusal('build', 'write', { file_path: '/tmp/scratch.txt', content: 'x' }, repo), undefined)
  assert.equal(refusal('build', 'bash', { command: 'npm ci && npm test' }, repo), undefined)
  assert.equal(refusal('build', 'bash', { command: 'cd server/alfred-gate && cargo test --locked' }, repo), undefined)
  assert.equal(refusal('build', 'bash', { command: 'ls', workdir: '/' }, repo), undefined)
  assert.equal(refusal('build', 'read', { file_path: '/usr/local/lib/node_modules/npm/package.json' }, repo), undefined)
  assert.equal(refusal('build', 'subagent', { prompt: 'review the diff' }, repo), undefined)
  assert.equal(refusal('build', 'web_fetch', { url: 'https://docs.rs/axum' }, repo), undefined)
  assert.match(refusal('build', 'write_plan', { markdown: plan }, repo), /request_amendment/)
  // Secrets
  assert.match(refusal('build', 'read', { file_path: '.env' }, repo), /secret files/)
  assert.match(refusal('build', 'read', { file_path: 'server/.env.production' }, repo), /secret files/)
  assert.match(refusal('build', 'bash', { command: 'cat .env' }, repo), /secret files/)
  assert.match(refusal('build', 'bash', { command: 'cat /proc/1/environ' }, repo), /secret files/)
  assert.match(refusal('build', 'read', { file_path: '/home/alfred/.ssh/id_ed25519' }, repo), /secret files/)
  assert.equal(refusal('build', 'read', { file_path: '.env.example' }, repo), undefined)
  assert.equal(refusal('build', 'bash', { command: 'grep -r envelope src' }, repo), undefined)
  // Git and the gate
  assert.match(refusal('build', 'bash', { command: 'git push origin main' }, repo), /pushing is done by the worker/)
  assert.match(refusal('build', 'bash', { command: 'git -C . push -f' }, repo), /pushing is done by the worker/)
  assert.match(refusal('build', 'bash', { command: 'git remote add gh https://github.com/x/y' }, repo), /no remote/)
  assert.match(refusal('build', 'bash', { command: 'curl http://alfred-gate:8795/llm/v1/messages' }, repo), /only the worker/)
  assert.match(refusal('build', 'bash', { command: 'curl -X POST 172.18.0.5:8795/llm/v1/messages' }, repo), /only the worker/)
  assert.equal(refusal('build', 'bash', { command: 'git commit -am "Add dark mode"' }, repo), undefined)
  // Writing outside the checkout
  assert.match(refusal('build', 'write', { file_path: '/etc/passwd', content: 'x' }, repo), /outside this job's checkout/)
  assert.match(refusal('build', 'edit', { file_path: '../../j2/repo/a.js' }, repo), /outside/)
  // The tools that run his box, not the work
  for (const t of ['plugin_manager', 'schedule_create', 'ask_user_question', 'workflow']) assert.match(refusal('build', t, {}, repo), /runs Alfred's box/)
  assert.match(refusal('waiting', 'bash', { command: 'ls' }, repo), /not running/)
  assert.match(refusal('closed', 'read', { file_path: 'a' }, repo), /not running/)
})

test('helpers', () => {
  assert.equal(touchesSecret('id_rsa.pub'), true)
  assert.equal(touchesSecret('server/compose.yaml'), false)
  assert.equal(isTestRun('cd server/gate && cargo test --locked'), true)
  assert.equal(isTestRun('npm run build'), false)
})

test('the developer loop: what counts as a change, and a failed run', () => {
  assert.equal(changesCode('write', { file_path: 'a.js' }), true)
  assert.equal(changesCode('edit', { file_path: 'a.js' }), true)
  assert.equal(changesCode('read', { file_path: 'a.js' }), false)
  assert.equal(changesCode('bash', { command: 'node --test' }), false)
  assert.equal(changesCode('bash', { command: 'git diff main..HEAD' }), false)
  assert.equal(changesCode('bash', { command: 'git add -A && git commit -q -m "Add it"' }), false)
  assert.equal(changesCode('bash', { command: 'echo "// x" >> sketch.js && git commit -qam fix' }), true)
  assert.equal(changesCode('bash', { command: 'npm install left-pad' }), true)
  assert.equal(changesCode('bash', { command: "sed -i 's/a/b/' x.js" }), true)
  // Looking commands that write with certain flags (DeepSeek's review of PR 145).
  for (const c of ["sed -Ei 's/a/b/' f.ts", "sed --in-place 's/a/b/' f.ts", "sed -i.bak 's/a/b/' f.ts", "find . -name '*.ts' -delete", 'find . -name x -exec rm {} +', 'sort -o out.txt in.txt', 'uniq in.txt out.txt', "grep -l x src | xargs sed -i 's/x/y/'"]) {
    assert.equal(changesCode('bash', { command: c }), true, c)
  }
  for (const c of ["sed -n '1,40p' f.ts", "find . -name '*.ts'", 'sort in.txt', 'uniq in.txt', 'grep -rn x src | sort | uniq -c']) {
    assert.equal(changesCode('bash', { command: c }), false, c)
  }
  assert.equal(failedRun('ok\n', false), false)
  assert.equal(failedRun('not ok 1\n[exit code: 1]', false), true)
  assert.equal(failedRun('boom', true), true)
})

test('the plan\'s own checks count as test runs (a docs-only job, a repo with no test runner)', () => {
  const docs = plan.replace('## Tests\n`npm test`\n', '## Tests\nNo suite covers docs. Checks:\n- `git diff --stat`\n- `grep -n "went live on 6 December" docs/alfred.md`\n\n```sh\n$ node --test server/alfred/test\n```\n')
  assert.equal(checkPlan('j3', docs).ok, true)
  assert.deepEqual(planTestCommands(docs), ['node --test server/alfred/test', 'git diff --stat', 'grep -n "went live on 6 December" docs/alfred.md'])
  const prose = plan.replace('## Tests\n`npm test`\n', '## Tests\n- `npm test`\n- `./run.sh`\n\nThis tool touches no app, so no `fake-pc.mjs` row is needed.\n')
  assert.deepEqual(planTestCommands(prose), ['npm test', './run.sh'])
  const named = plan.replace('## Tests\n`npm test`\n', '## Tests\n- `npm test`\n\nNo end-to-end run: `process_info` and `memory_info()` are DSH tools, not commands.\n')
  assert.deepEqual(planTestCommands(named), ['npm test'])
  assert.equal(isWholeCommand('process_info'), false)
  const checks = planTestCommands(docs)
  assert.equal(isTestRun('grep -n "went live on 6 December" docs/alfred.md', checks), true)
  assert.equal(isTestRun('cd /work/repo && git diff --stat', checks), true)
  // A pipe hides the check's exit code: it counts only with pipefail.
  assert.equal(isTestRun('git diff  --stat | head -5', checks), false)
  assert.equal(isTestRun('set -o pipefail; git diff  --stat | head -5', checks), true)
  assert.equal(isTestRun('grep -n "something else" docs/alfred.md', checks), false)
  assert.equal(isTestRun('git diff --stat', []), false)
  assert.equal(isTestRun('cargo test -p dan-files', []), true)
  // A plan whose Tests section names no command is sent back before approval.
  const vague = plan.replace('## Tests\n`npm test`\n', '## Tests\nCheck the docs read well.\n')
  const c = checkPlan('j3', vague)
  assert.equal(c.ok, false)
  assert.match(c.problems.join(' '), /## Tests must name the commands/)
})

test('job j5: edits dressed up as test runs no longer count, and piped runs are refused', () => {
  // Each of these was recorded as a passing test run in j5's receipt.
  const sedThenTest = `cd server/relay && sed -i "s#'./memory-policy.js'#'./memory-policy.ts'#" src/health.ts && node --test test/health.test.mjs`
  assert.equal(changesCode('bash', { command: sedThenTest }), true)
  assert.equal(isTestRun(sedThenTest), true) // the edit comes first, so the run after it counts
  const pyEdit = `cd /work/jobs/j5/repo && python3 - <<'EOF'\np='README.md'\ns=open(p).read()\ns=s.replace("npm test", "node --test")\nopen(p,'w').write(s)\nEOF`
  assert.equal(changesCode('bash', { command: pyEdit }), true)
  assert.equal(isTestRun(pyEdit), false)
  assert.deepEqual(shellParts(pyEdit), ['cd /work/jobs/j5/repo', 'python3 - <<DOC'])
  const testThenEdit = 'node --test test/a.test.mjs && sed -i s/a/b/ src/a.ts'
  assert.equal(isTestRun(testThenEdit), false)
  assert.equal(changesCode('bash', { command: testThenEdit }), true)
  // Piped: the exit code is head's, so the run proves nothing.
  const piped = 'cd server/relay && node --test test/health.test.mjs 2>&1 | grep -v "^#" | head -60'
  assert.equal(classifyShell(piped).pipedTest, true)
  assert.equal(isTestRun(piped), false)
  assert.equal(changesCode('bash', { command: piped }), false)
  // Piped runs are his call; they just do not count as a passing run unless pipefail is set.
  assert.equal(refusal('build', 'bash', { command: piped }, '/work/r'), undefined)
  assert.equal(isTestRun(`set -o pipefail; ${piped}`), true)
  assert.equal(isTestRun('cd server/relay && npm test 2>&1'), true)
  assert.equal(isTestRun('cd server/relay && node --experimental-strip-types --test test/*.test.mjs'), true)
  // Looking around never counts as a change.
  for (const c of ['grep -rn foo src | head -20', 'sed -n 1,40p src/a.ts', 'cat a.ts | wc -l', 'git diff --stat', 'ls -la && pwd']) assert.equal(changesCode('bash', { command: c }), false, c)
  for (const c of ['cat a > b', 'echo x | tee a.ts', 'node scripts/gen.mjs', 'npm install']) assert.equal(changesCode('bash', { command: c }), true, c)
})

test('describeError: DSH turn errors are objects, never "[object Object]"', () => {
  assert.equal(describeError(new Error('boom')), 'boom')
  assert.equal(describeError({ message: 'DeepSeek 401 invalid API key (gate settings): Authentication Fails (model deepseek-v4-pro)', code: 'AUTHENTICATION', status: 401 }),
    'DeepSeek 401 invalid API key (gate settings): Authentication Fails (model deepseek-v4-pro) (AUTHENTICATION)')
  assert.equal(describeError({ message: 'Connection error.', code: 'UNKNOWN' }), 'Connection error.')
  assert.equal(describeError({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), 'Overloaded')
  assert.equal(describeError({ status: 500 }), '{"status":500}')
  assert.equal(describeError('plain'), 'plain')
  assert.notEqual(describeError({}), '[object Object]')
  // An SDK message carrying the provider's JSON body: the gate's one line is used.
  const line = '127.0.0.1 401 invalid API key (gate settings): Authentication Fails (model mock-alfred, request req_mock_chat)'
  assert.equal(describeError({ message: `401: ${JSON.stringify({ message: line })}`, code: 'AUTHENTICATION', status: 401 }), line)
  assert.equal(describeError({ message: `400 ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: line } })}` }), line)
  assert.equal(describeError({ message: 'Bad {json', status: 502 }), 'Bad {json (502)')
})

test('planModel: pro and flash; a family with no allowed id does not stop the search', () => {
  const allowed = ['deepseek-v4-pro', 'deepseek-flash']
  assert.equal(planModel('# T\n\n## Model\nflash (deepseek-flash)\n', allowed), 'deepseek-flash')
  assert.equal(planModel('# T\n\n## Model\npro\n', allowed), 'deepseek-v4-pro')
  assert.equal(planModel('# T\n\n## Model\nflash, not opus\n', allowed), 'deepseek-flash')
  assert.equal(planModel('# T\n\n## Model\nsonnet\n', allowed), undefined)
  assert.equal(describeError({ message: 'could not read GitHub: 404 {"message":"Not Found"}' }), 'could not read GitHub: 404 Not Found')
})

test('a piped test run counts with set -o pipefail (the shape Alfred uses), and pipefail is not a code change', () => {
  assert.equal(isTestRun('set -o pipefail; cd server/x && cargo test --locked 2>&1 | tail -30'), true)
  assert.equal(isTestRun('cd server/x && cargo test --locked 2>&1 | tail -30'), false)
  assert.equal(changesCode('bash', { command: 'set -o pipefail; cd server/alfred && npm test 2>&1 | tail -40' }), false)
  assert.equal(changesCode('bash', { command: 'set -e; npm test' }), false)
})

test('create_goal is the worker\'s: refused in every mode', () => {
  for (const mode of ['discuss', 'build', 'waiting', 'closed']) {
    assert.match(refusal(mode, 'create_goal', { objective: 'x' }, '/work/jobs/j1/repo'), /the worker sets this build's goal; mark it complete with update_goal/)
  }
})

test('the prompt asks for pipefail, helpers for reading, deciding within the plan, and watching the budget, and stays small', async () => {
  const { ALFRED_PROMPT, PLAN_SECTIONS } = await import('../src/rules.ts')
  assert.match(ALFRED_PROMPT, /set -o pipefail;/)
  assert.match(ALFRED_PROMPT, /\/tmp\/<job>-notes\.md/)
  assert.match(ALFRED_PROMPT, /delegate the reading/)
  assert.match(ALFRED_PROMPT, /never a question: name it in the receipt and finish/)
  assert.match(ALFRED_PROMPT, /Your brief tells you the money and the minutes left/)
  for (const sec of PLAN_SECTIONS) assert.ok(ALFRED_PROMPT.includes(sec), sec)
  assert.match(ALFRED_PROMPT, /the code_map tool/)
  assert.match(ALFRED_PROMPT, /changes before the receipt/)
  assert.match(ALFRED_PROMPT, /build brief already holds its answers for the plan's files and for the code the plan copies/)
  assert.doesNotMatch(ALFRED_PROMPT, /before read or grep|before opening them/)
  assert.match(ALFRED_PROMPT, /it updates when you ask it, after a quiet minute, and before the receipt/)
  assert.ok(ALFRED_PROMPT.length < 9700, `prompt is ${ALFRED_PROMPT.length} characters`)
})

test('stale jobs: only a discussion idle past the limit; never a plan waiting for the user, a build, a PR or a question', async () => {
  const { isStale } = await import('../src/rules.ts')
  const H = 3_600_000
  const now = Date.parse('2026-12-09T12:00:00Z')
  const old = { state: 'discussing', createdAt: now - 60 * H }
  assert.equal(isStale(old, now, 12), true)
  assert.equal(isStale({ ...old, lastActivity: now - 2 * H }, now, 12), false)
  assert.equal(isStale({ ...old, lastEventAt: new Date(now - 11 * H).toISOString() }, now, 12), false)
  for (const state of ['awaiting_review', 'approved', 'building', 'testing', 'pushing', 'checking', 'done', 'failed', 'cancelled']) assert.equal(isStale({ ...old, state }, now, 12), false, state)
  assert.equal(isStale({ ...old, pr: { number: 1 } }, now, 12), false)
  assert.equal(isStale({ ...old, ask: true }, now, 12), false)
  assert.equal(isStale(old, now, 12, true), false, 'an open question')
})

test('DeepSeek review #1: a plan check piped to tail is not a pass without pipefail; 2>&1 alone is fine', () => {
  const checks = ['cargo test --locked']
  assert.equal(isTestRun('cd server/morning && cargo test --locked 2>&1 | tail -30', checks), false)
  assert.equal(isTestRun('set -o pipefail; cd server/morning && cargo test --locked 2>&1 | tail -30', checks), true)
  assert.equal(isTestRun('cd server/morning && cargo test --locked 2>&1', checks), true)
  assert.equal(isTestRun('cargo test --locked | tail', checks), false)
  // A pipe that is part of the approved check itself is the check.
  assert.equal(isTestRun('git log --oneline | head -3', ['git log --oneline | head -3']), true)
})

test('slots: a plan waiting long for a yes stops holding one of the three places (and is not closed)', async () => {
  const { holdsSlot } = await import('../src/rules.ts')
  const H = 3_600_000
  const now = Date.parse('2026-12-09T12:00:00Z')
  assert.equal(holdsSlot({ state: 'awaiting_review', createdAt: now - 53 * H }, now, 72), true)
  assert.equal(holdsSlot({ state: 'awaiting_review', createdAt: now - 80 * H }, now, 72), false)
  assert.equal(holdsSlot({ state: 'awaiting_review', createdAt: now - 80 * H, lastEventAt: new Date(now - H).toISOString() }, now, 72), true)
  for (const state of ['discussing', 'building', 'testing', 'checking']) assert.equal(holdsSlot({ state, createdAt: now - 200 * H }, now, 72), true, state)
  for (const state of ['done', 'failed', 'cancelled']) assert.equal(holdsSlot({ state, createdAt: now }, now, 72), false, state)
  assert.equal(holdsSlot({ state: 'discussing', ask: true, createdAt: now }, now, 72), false)
})

test('where the tokens went: the plan phase and the build are measured apart, never guessed', () => {
  // Both moments known: the build's share is the total minus the count when it started.
  assert.equal(
    planCostLine({ version: 1, tokens: 183_000, usd: 0.41, minutes: 9 }, { tokens: 183_000, usd: 0.41 }, { tokens: 691_000, usd: 2.59 }),
    'Where the tokens went — discussion to plan v1: 183,000 tokens, $0.41, 9 min; build: 508,000 tokens, $2.18.',
  )
  // Discussion, then the build cost, apart.
  assert.equal(
    planCostLine({ version: 2, tokens: 12_000, usd: 0, minutes: 0 }, { tokens: 12_000, usd: 0 }, { tokens: 12_000, usd: 0 }),
    'Where the tokens went — discussion to plan v2: 12,000 tokens, $0.00, 0 min; build: 0 tokens, $0.00.',
  )
  // No gate numbers: nothing is claimed.
  assert.equal(planCostLine({ version: 1, tokens: 5_000, usd: 0.1, minutes: 3 }, undefined, {}), 'Where the tokens went — discussion to plan v1: 5,000 tokens, $0.10, 3 min.')
  assert.equal(planCostLine(undefined, { tokens: 5, usd: 1 }, {}), '')
  // A total below the base (a reset gate) never prints a negative.
  assert.equal(
    planCostLine(undefined, { tokens: 100, usd: 1 }, { tokens: 10, usd: 0.1 }),
    'Where the tokens went — build: 0 tokens, $0.00.',
  )
})

test('plan checks: only whole commands in ## Tests prose are run (j22: "All set:" was run as a command)', () => {
  const j22 = plan.replace('## Tests\n`npm test`\n', [
    '## Tests',
    '- `/tmp/sava-venv/bin/sava-doctor --full` exits 0 and prints `All set:` on its last line.',
    '- `/tmp/sava-venv/bin/python /tmp/sava-measure/measure.py` reports `median ms/frame` and `exit 0`.',
    '- `CI=1 npm test` and `set -o pipefail; cargo test | tail -5` both pass; expected `PASS`.',
    '- The note is in `/tmp/sava-measure/REPORT.md`; the output shows `2 turns`.',
    '',
  ].join('\n'))
  assert.deepEqual(planTestCommands(j22), [
    '/tmp/sava-venv/bin/sava-doctor --full',
    '/tmp/sava-venv/bin/python /tmp/sava-measure/measure.py',
    'CI=1 npm test',
    'set -o pipefail; cargo test | tail -5',
  ])
  assert.equal(isWholeCommand('All set:'), false)
  assert.equal(isWholeCommand('Error: boom'), false)
  assert.equal(isWholeCommand('exit 0'), false)
  assert.equal(isWholeCommand('grep -n "x" docs/a.md', 'expect '), false)
  assert.equal(isWholeCommand('npm test'), true)
  assert.equal(isWholeCommand('./server/test/run-alfred-e2e.sh'), true)
  assert.equal(isWholeCommand('cd server/relay && npm test'), true)
  // Fenced blocks stay commands, line by line.
  const fenced = plan.replace('## Tests\n`npm test`\n', '## Tests\n```\nnpm test\n$ cargo test -p dan-files\n```\nBoth print `ok`.\n')
  assert.deepEqual(planTestCommands(fenced), ['npm test', 'cargo test -p dan-files'])
})

test('a plan that changes nothing in the repository can end with its receipt alone', () => {
  const files = (text) => plan.replace('## Files to change\n- app/ui/sketch.js\n', `## Files to change\n${text}\n`)
  assert.equal(planChangesNothing(plan), false)
  assert.equal(planChangesNothing(files('None in the repository. Scratch work in /tmp/sava-measure (measure.py, REPORT.md).')), true)
  assert.equal(planChangesNothing(files('- None (measurement only)')), true)
  assert.equal(planChangesNothing(files('No files: this job only measures.')), true)
  assert.equal(planChangesNothing(files('**No changes** to Dan\'s repository.')), true)
  assert.equal(planChangesNothing(files('Nothing is committed; scratch files live in /tmp.')), true)
  assert.equal(planChangesNothing(files('None, except docs/alfred-notes.md (one line).')), false)
  assert.equal(planChangesNothing(files('- docs/alfred-notes.md\n- none of the server code')), false)
  assert.equal(planChangesNothing(files('Nonexistent.ts gets created')), false)
})
