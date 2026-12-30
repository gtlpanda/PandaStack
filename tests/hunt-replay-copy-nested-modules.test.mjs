// The private copy of a hunted repository is prepared when that repository tracks its node_modules.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { copyHunted, REPLAY_BASE, REPLAY_BRANCH } from '../scripts/evals/hunt-replay-copy.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest

await test('copies a hunted repository that tracks node_modules with a nested dependency', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-copy-nested-')))
  try {
    const repo = join(root, 'source'), copy = join(root, 'copy')
    const nested = join('node_modules', 'foo', 'node_modules', 'bar')
    mkdirSync(join(repo, nested), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'foo', 'package.json'), '{"name":"foo"}')
    writeFileSync(join(repo, nested, 'index.js'), 'module.exports = 1\n')
    gitRead(repo, ['init', '-q', '-b', 'main'])
    gitRead(repo, ['add', '-f', 'node_modules/foo/package.json'])
    const commit = message => {
      gitRead(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', message, '--allow-empty'])
      return gitRead(repo, ['rev-parse', 'HEAD'])
    }
    const mergeBase = commit('base'), head = commit('head')

    assert.doesNotThrow(() => copyHunted({ root: repo, common: join(repo, '.git') }, { head, mergeBase }, copy),
      'BUGHUNT-F11 the private copy fails when tracked node_modules/foo has its own node_modules')

    const at = ref => gitRead(copy, ['rev-parse', '--verify', ref])
    assert.deepEqual([at(`refs/heads/${REPLAY_BRANCH}`), at(`refs/heads/${REPLAY_BASE}`), at('HEAD')], [head, mergeBase, mergeBase])
    assert.equal(existsSync(join(copy, nested, 'index.js')), true, 'the nested dependency is installed in the copy')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
