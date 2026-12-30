// A count search that finds nothing prints 0 and exits 1. The problem list must not call that a failed command.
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
const event = (id, command, exit_code, aggregated_output = '') => ({
  type: 'item.completed', item: { id, type: 'command_execution', command, exit_code, aggregated_output },
})

await test('tests/problems-grep-count.test.mjs — grep -c without a match is a normal search result', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-grep-count-')))
  try {
    const repo = join(root, 'repository')
    const init = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    const count = "/bin/bash -lc 'grep -c TODO src/a.js'"
    put(join(repo, '.git/bughunt/sample/native/hunt-1/002-skeptic.jsonl'), [
      event('a', count, 1, '0\n'), event('b', count, 1, '0\n'), event('c', count, 1, '0\n'),
      event('d', 'npm test', 1, 'failed\n'),
    ].map(value => JSON.stringify(value)).join('\n'))
    const result = spawnSync(process.execPath, [cli, 'problems', '--repo', repo, '--json'],
      { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
    assert.equal(result.status, 0, result.stderr)
    const { ranked, tooFewToTell } = JSON.parse(result.stdout)
    const failures = [...ranked, ...tooFewToTell].filter(row => row.kind === 'command-failure').map(row => row.name)
    // The log was read: a command that did fail is listed.
    assert.ok(failures.includes('npm exited 1'), 'the failed npm command is missing')
    assert.deepEqual(failures.filter(name => name !== 'npm exited 1'), [],
      'BUGHUNT-F7 grep -c that found nothing is listed as a failed command')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
