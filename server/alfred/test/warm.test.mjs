// Unit tests for Alfred's warm setup and the plan budget.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LOCK_MARKER, lockDirs, warm } from '../src/warm.ts'
import { checkPlan, planBudgetUsd } from '../src/rules.ts'

test('lockfiles are found from git\'s list, never inside node_modules', () => {
  const files = ['package-lock.json', 'server/relay/package-lock.json', 'server/relay/node_modules/x/package-lock.json', 'server/gate/Cargo.lock', 'README.md']
  assert.deepEqual(lockDirs(files, 'package-lock.json'), ['.', 'server/relay'])
  assert.deepEqual(lockDirs(files, 'Cargo.lock'), ['server/gate'])
})

function repoWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-warm-'))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(repo, f, '..'), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  const git = (...a) => execFileSync('git', a, { cwd: repo, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed')
  return { dir, repo }
}

test('node_modules are installed once per lockfile and hard-linked into each job; Rust targets are shared', async () => {
  const files = { 'web/package.json': '{}', 'web/package-lock.json': '{"lockfileVersion":3}', 'crate/Cargo.lock': '', 'crate/Cargo.toml': '' }
  const one = repoWith(files)
  const cache = join(one.dir, 'cache')
  const calls = []
  const run = async (cmd, args, o) => {
    calls.push(`${cmd} ${args[0]}`)
    if (cmd === 'npm') { mkdirSync(join(o.cwd, 'node_modules', 'leftpad'), { recursive: true }); writeFileSync(join(o.cwd, 'node_modules', 'leftpad', 'index.js'), 'x') }
    else if (cmd === 'cp') execFileSync(cmd, args)
  }
  const r1 = await warm(one.repo, cache, 'j1', { run })
  assert.deepEqual(r1.node, ['web'])
  assert.deepEqual(r1.cargo, ['crate'])
  assert.deepEqual(r1.problems, [])
  assert.ok(existsSync(join(one.repo, 'web/node_modules/leftpad/index.js')))
  assert.ok(existsSync(join(one.repo, 'web/node_modules', LOCK_MARKER)))
  assert.ok(lstatSync(join(one.repo, 'crate/target')).isSymbolicLink())
  assert.match(readFileSync(join(one.repo, '.git/info/exclude'), 'utf8'), /^\/crate\/target$/m)
  // git status stays clean: node_modules is ignored by the repo, the target link by the exclude
  writeFileSync(join(one.repo, '.gitignore'), 'node_modules\n')
  execFileSync('git', ['add', '.gitignore'], { cwd: one.repo })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ignore'], { cwd: one.repo })
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: one.repo }).toString().trim(), '')

  // A second job with the same lockfile: no install, the same files (hard links).
  const two = repoWith(files)
  const r2 = await warm(two.repo, cache, 'j2', { run })
  assert.deepEqual(r2.node, ['web'])
  assert.equal(calls.filter(c => c === 'npm ci').length, 1)
  assert.equal(statSync(join(one.repo, 'web/node_modules/leftpad/index.js')).ino, statSync(join(two.repo, 'web/node_modules/leftpad/index.js')).ino)
  assert.equal(lstatSync(join(two.repo, 'crate/target')).isSymbolicLink(), true)
  // Warming again is a no-op.
  const again = await warm(two.repo, cache, 'j2', { run })
  assert.deepEqual(again.node, [])
})

test('a failed install is reported, not fatal', async () => {
  const one = repoWith({ 'web/package.json': '{}', 'web/package-lock.json': '{}' })
  const r = await warm(one.repo, join(one.dir, 'cache'), 'j1', { run: async cmd => { if (cmd === 'npm') throw new Error('ENOTFOUND registry') } })
  assert.deepEqual(r.node, [])
  assert.match(r.problems[0], /web: npm ci failed \(ENOTFOUND/)
})

test('the plan\'s estimate is its budget', () => {
  const p = (estimate) => `# T\n\n## Goal\ng\n## Files to change\nf\n## Approach\n1. a\n## Risks\nr\n## Tests\n\`npm test\`\n## Rollback\nr\n## Estimate\n${estimate}\n## Branch\nalfred/j1-x\n`
  assert.equal(planBudgetUsd(p('40 minutes, $3')), 3)
  assert.equal(planBudgetUsd(p('1-2 hours, $4-8')), 8)
  assert.equal(planBudgetUsd(p('about $2.50 to $6')), 6)
  assert.equal(planBudgetUsd(p('20 minutes')), undefined)
  assert.equal(checkPlan('j1', p('40 minutes, $3')).budgetUsd, 3)
  assert.match(checkPlan('j1', p('20 minutes')).problems.join(), /cost in US dollars/)
  assert.match(checkPlan('j1', p('3 days, $60')).problems.join(), /over the \$25/)
})

test('planModel picks an allowed model from ## Model', async () => {
  const { planModel } = await import('../src/rules.ts')
  const allowed = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']
  assert.equal(planModel('# P\n\n## Goal\nx\n', allowed), undefined)
  assert.equal(planModel('## Model\nSonnet, it is a small change\n', allowed), 'claude-sonnet-5-5')
  assert.equal(planModel('## Model\nclaude-opus-5-5\n', allowed), 'claude-opus-5-5')
  assert.equal(planModel('## Model\ngpt-9\n', allowed), undefined)
  const bad = checkPlan('j9', '# Plan\n\n## Goal\nx\n\n## Steps\n1. y\n\n## Tests\n`npm test`\n\n## Estimate\n$3\n\n## Model\ngpt-9\n')
  assert.ok(bad.problems.some(p => /Model/.test(p)), JSON.stringify(bad.problems))
})
