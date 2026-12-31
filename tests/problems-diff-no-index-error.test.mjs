// A file comparison that cannot open its input also exits 1. The problem list must not count it as a success.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))
const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
const event = (id, command, exit_code, aggregated_output) => ({
  type: 'item.completed', item: { id, type: 'command_execution', command, exit_code, aggregated_output },
})

await test('tests/problems-diff-no-index-error.test.mjs — git diff --no-index with a missing input is not a success', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-diff-no-index-error-')))
  try {
    const repo = join(root, 'repository')
    const init = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    // Save what Git itself reports for a missing input.
    put(join(repo, 'a.txt'), 'a\n')
    const compare = spawnSync('git', ['diff', '--no-index', 'a.txt', 'missing.txt'],
      { cwd: repo, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
    assert.equal(compare.status, 1, compare.stderr)
    assert.equal(compare.stdout, '')
    assert.match(compare.stderr, /Could not access 'missing\.txt'/)
    put(join(repo, '.git/bughunt/sample/native/hunt-1/002-skeptic.jsonl'), [
      event('a', "/bin/bash -lc 'git diff --no-index a.txt missing.txt'", compare.status, compare.stderr),
      event('b', 'npm test', 1, 'failed\n'),
    ].map(value => JSON.stringify(value)).join('\n'))
    const result = spawnSync(process.execPath, [cli, 'problems', '--repo', repo, '--json'],
      { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
    assert.equal(result.status, 0, result.stderr)
    const { ranked, tooFewToTell } = JSON.parse(result.stdout)
    const failures = [...ranked, ...tooFewToTell].filter(row => row.kind === 'command-failure')
    // The log was read: a command that did fail is listed.
    const npm = failures.find(row => row.name === 'npm exited 1')
    assert.ok(npm, 'the failed npm command is missing')
    // `total` counts the commands with known outcomes. No command here succeeded, so each of them must be a failure.
    // A comparison reported as unknown is not in `total`.
    const failed = failures.reduce((sum, row) => sum + row.count, 0)
    assert.equal(npm.total - failed, 0,
      'git diff --no-index that could not open its input is counted as a successful command')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
