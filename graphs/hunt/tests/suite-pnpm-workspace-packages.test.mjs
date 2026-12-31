// The suite of a repair finds the packages of a pnpm workspace whose members lie below the first folder level.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { sandboxEnv } from '../skills/bughunt/evidence.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
// From pnpm 11 on, `pnpm run` installs what is missing before it starts a script. Before that the script does it.
const pnpmMajor = () => Number.parseInt(spawnSync('pnpm', ['--version'], { encoding: 'utf8', cwd: tmpdir() }).stdout, 10)
const SKIP = NO_ISOLATION || (!(pnpmMajor() >= 10) && 'pnpm 10 or later is not installed')

await test('the suite of a repair has the packages of nested pnpm workspace members', { skip: SKIP }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'suite-pnpm-workspace-')))
  try {
    const repo = join(root, 'repo'), clone = join(root, 'clone'), home = join(root, 'home')
    // A home of its own, so that pnpm keeps its store in this folder. sandboxEnv drops the pnpm settings of an outer run.
    const env = { ...sandboxEnv(), HOME: home }
    const run = (command, args, cwd = repo) => {
      const result = spawnSync(command, args, { encoding: 'utf8', cwd, env })
      assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}${result.error ?? ''}`)
      return result.stdout.trim()
    }
    const git = (...args) => run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    mkdirSync(repo)
    mkdirSync(home)
    git('init', '-q', '-b', 'main')
    put(join(repo, '.gitignore'), 'node_modules\n')
    put(join(repo, 'package.json'), JSON.stringify({ name: 'workspace', private: true, type: 'module', scripts: { test: `${pnpmMajor() >= 11 ? '' : 'pnpm install --offline && '}pnpm -r test` } }))
    put(join(repo, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
    // A dependency of the nested member only, packed as a registry package is, so no network is needed.
    put(join(root, 'lib/package.json'), '{"name":"lib","version":"1.0.0","type":"module","main":"index.js"}')
    put(join(root, 'lib/index.js'), 'export default 4\n')
    run('pnpm', ['pack', '--pack-destination', repo], join(root, 'lib'))
    put(join(repo, 'packages/a/package.json'), JSON.stringify({ name: 'a', version: '1.0.0', type: 'module', scripts: { test: 'node a.test.mjs' }, dependencies: { lib: 'file:../../lib-1.0.0.tgz' } }))
    put(join(repo, 'packages/a/a.test.mjs'), "import lib from 'lib'\nif (lib !== 4) process.exit(1)\n")
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    run('pnpm', ['install', '--offline'])
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')

    // The suite is healthy: it passes in the repo, and in a fresh copy, where pnpm installs the packages by itself.
    run('pnpm', ['run', 'test'])
    git('clone', '-q', repo, clone)
    run('pnpm', ['run', 'test'], clone)

    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
    const { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
    git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
    put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    const checked = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8', cwd: repo, env })
    const last = checked.stdout.trim().split('\n').at(-1)
    const { runs } = JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8'))
    const report = `${checked.stdout}${checked.stderr}\n${runs.map(suite => `${suite.arm} (files: ${suite.files}):\n${suite.tail}`).join('\n')}`
    // Any other failure of the check is not the one this test is about.
    if (last !== 'FIX: PASS F1') assert.match(report, /Cannot find package 'lib'/, report)
    assert.equal(last, 'FIX: PASS F1', `the suite of a correct repair does not find the packages of packages/a\n${report}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
