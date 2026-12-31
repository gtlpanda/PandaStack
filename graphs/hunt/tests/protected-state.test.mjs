// A hunt that ends because the repository changed under it says what changed, by name and never by value.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { protectedChanges, protectedState } from '../skills/bughunt/protected-state.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest

// What the check says after `edit`, in a clone with an analysis tree beside it.
function after(edit) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'protected-state-'))), repo = join(root, 'repo'), tree = join(root, 'tree')
  const git = (dir, ...args) => {
    const run = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
  }
  try {
    mkdirSync(join(root, 'origin'))
    git(join(root, 'origin'), 'init', '-q', '-b', 'main', '--template=')
    git(join(root, 'origin'), 'commit', '-q', '--allow-empty', '-m', 'x')
    git(root, 'clone', '-q', '--template=', join(root, 'origin'), repo)
    git(repo, 'worktree', 'add', '-q', '--detach', tree)
    const where = { config: { root: repo, env: {} }, tree }, before = protectedState(where)
    edit({ root, repo, tree, git: (...args) => git(repo, ...args), inTree: (...args) => git(tree, ...args) })
    return protectedChanges(before, where)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('graphs/hunt/tests/protected-state.test.mjs — nothing changed, nothing said', () => {
  assert.deepEqual(after(() => {}), [])
  assert.deepEqual(after(({ root, git }) => git('worktree', 'add', '-q', '--no-track', '-b', 'side', join(root, 'side'), 'origin/main')), [])
})

await test('a branch that tracks a remote is named by its config keys', () => {
  assert.deepEqual(after(({ root, git }) => git('worktree', 'add', '-q', '-b', 'side', join(root, 'side'), 'origin/main')),
    ['Git config (branch.side.merge, branch.side.remote)'])
})

await test('each other part is named', () => {
  assert.deepEqual(after(({ git }) => git('commit', '-q', '--allow-empty', '-m', 'y')), ['HEAD of the checkout'])
  assert.deepEqual(after(({ inTree }) => inTree('commit', '-q', '--allow-empty', '-m', 'y')), ['HEAD of the analysis tree'])
  assert.deepEqual(after(({ tree }) => rmSync(tree, { recursive: true })), ['HEAD of the analysis tree'])
  assert.deepEqual(after(({ tree }) => writeFileSync(join(tree, 'new.txt'), 'x')), ['files of the analysis tree'])
  assert.deepEqual(after(({ repo }) => { mkdirSync(join(repo, '.git/hooks'), { recursive: true }); writeFileSync(join(repo, '.git/hooks/pre-commit'), 'x') }),
    ['Git control files (hooks/pre-commit)'])
  assert.deepEqual(after(({ repo }) => appendFileSync(join(repo, '.git/config'), '# note\n')), ['Git config'])
  assert.deepEqual(after(({ git }) => { git('config', 'core.fsmonitor', 'x'); git('commit', '-q', '--allow-empty', '-m', 'y') }),
    ['Git config (core.fsmonitor)', 'HEAD of the checkout'])
})

await test('a value never shows, nor an address inside a key', () => {
  const [changed] = after(({ git }) => {
    git('config', 'remote.origin.url', 'https://user:hidden1@host.invalid/x')
    git('config', 'url.https://user:hidden2@host.invalid/.insteadOf', 'gh:')
    git('config', 'http.git@hidden3.invalid.proxy', 'p')
  })
  assert.equal(changed, 'Git config (http.<address>.proxy, remote.origin.url, url.<address>.insteadof)')
})

await test('what Git says about a config it cannot read is not a key', () => {
  let keys
  const said = after(({ repo }) => {
    const list = spawnSync('git', ['-C', repo, 'config', '--local', '--list', '--name-only'], { encoding: 'utf8' }).stdout
    keys = [...new Set(list.trim().split('\n'))].sort()
    rmSync(join(repo, '.git/config'))
  })
  assert.ok(keys.length > 6)
  assert.deepEqual(said, [`Git config (${keys.slice(0, 6).join(', ')} and ${keys.length - 6} more)`])
})

await test('a removed key, a second value and a changed value count; long lists are cut', () => {
  assert.deepEqual(after(({ git }) => git('config', '--unset', 'remote.origin.fetch')), ['Git config (remote.origin.fetch)'])
  assert.deepEqual(after(({ git }) => git('config', '--add', 'remote.origin.fetch', '+refs/x:refs/y')), ['Git config (remote.origin.fetch)'])
  assert.deepEqual(after(({ git }) => {
    git('config', '--unset', 'remote.origin.fetch')
    git('config', '--add', 'remote.origin.fetch', '+refs/x:refs/y')
    git('config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  }), ['Git config (remote.origin.fetch)'], 'a value before the one that stayed')
  assert.deepEqual(after(({ git }) => { for (let i = 1; i <= 8; i++) git('config', `a.k${i}`, 'x') }), ['Git config (a.k1, a.k2, a.k3, a.k4, a.k5, a.k6 and 2 more)'])
})
