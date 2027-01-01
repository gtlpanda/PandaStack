// The suite of a repo can read the older commits of its repo. Where sh is bash, each sh that the run starts prints a warning
// when LC_ALL names a locale that is not installed. That says nothing about Git, so it must not take the older commits away.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const BUGHUNT = join(REPO, 'graphs/hunt/skills/bughunt')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

const NOT_INSTALLED = 'xx_XX.UTF-8'
const canRun = file => { try { accessSync(file, constants.X_OK); return true } catch { return false } }
const BASH = (process.env.PATH ?? '').split(delimiter).filter(folder => isAbsolute(folder)).map(folder => join(folder, 'bash')).find(canRun)
// The environment of a machine where sh is bash, as on Fedora and Arch: a folder with such an sh comes first on PATH.
function bashAsSh(root, locale) {
  const folder = join(root, 'shell')
  mkdirSync(folder)
  symlinkSync(realpathSync(BASH), join(folder, 'sh'))
  return { PATH: folder + delimiter + process.env.PATH, LC_ALL: locale }
}
function inTemporaryFolder(use) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'suite-locale-')))
  try { return use(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const warns = () => inTemporaryFolder(root => {
  const r = spawnSync('sh', ['-c', 'true'], { encoding: 'utf8', env: { ...env, ...bashAsSh(root, NOT_INSTALLED) } })
  return r.status === 0 && r.stderr !== ''
})
const NO_WARNING = NO_ISOLATION || (!BASH ? 'this machine has no bash' : warns() ? false : 'the bash of this machine does not warn of a locale that is not installed')

// Repairs nothing real in a repo whose suite reads its first commit, or only its own one, and returns how the suite ended
// with this LC_ALL, from the record of the check. Not what the check makes of it: with such a warning in the output of a run
// it says ERROR for any suite, because the size of the output is not the one in the receipt.
const checked = (locale, readsHistory = true) => inTemporaryFolder(root => {
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  put(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
  put(join(repo, 'value.mjs'), 'export const value = "of the first commit"\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'first')
  const first = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'checkout', '-q', '-b', 'feature')
  put(join(repo, 'value.mjs'), 'export const value = "of the feature"\n')
  put(join(repo, 'tests/suite.test.mjs'), `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
test('the suite', () => assert.equal(spawnSync('git', ['cat-file', '-e', '${readsHistory ? first : 'HEAD'}']).status, 0))\n`)
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'feature')
  const intake = spawnSync(process.execPath, [join(BUGHUNT, 'intake.mjs'), repo], { encoding: 'utf8', env })
  assert.equal(intake.status, 0, intake.stderr + intake.stdout)
  const state = dirname(intake.stdout.split('\n')[0])
  git(repo, 'worktree', 'add', '-q', '-b', 'bughunt/' + JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')).key, join(state, 'fix'), 'feature')
  put(join(state, 'fix/value.mjs'), 'export const value = "of the repair"\n')
  const r = spawnSync(process.execPath, [join(BUGHUNT, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8', env: { ...env, ...bashAsSh(root, locale) } })
  const [run] = JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8')).runs
  assert.equal(run?.arm, 'suite with the repair', r.stdout + r.stderr)
  return { exit: run.exit, failing: run.failing, last: run.tail.split('\n').at(-1) }
})

await test('a warning of the shell about the locale does not take the older commits away from the suite', { skip: NO_WARNING }, () => {
  const GREEN = { exit: 0, failing: [], last: 'VERIFY: PASS' }
  assert.deepEqual(checked('C'), GREEN, 'with an installed locale the suite must read the older commit')
  assert.deepEqual(checked(NOT_INSTALLED, false), GREEN, 'the locale alone must not make a suite red')
  assert.deepEqual(checked(NOT_INSTALLED), GREEN, 'BUGHUNT-F3 a locale warning of sh takes the older commits away, so the suite that reads one is red')
})
