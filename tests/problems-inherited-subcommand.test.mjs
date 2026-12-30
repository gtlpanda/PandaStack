// Exercise the problem list on a finished hunt whose step log names a git subcommand that every JavaScript object inherits.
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
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}
const event = (id, command, exit_code) => ({
  type: 'item.completed', item: { id, type: 'command_execution', command, exit_code, aggregated_output: 'some output' },
})

await test('tests/problems-inherited-subcommand.test.mjs — an unknown git subcommand never stops the reading of a step log', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-inherited-')))
  try {
    const problems = (name, command) => {
      const repo = join(root, name), run = join(repo, '.git/bughunt/sample/native/hunt-1')
      assert.equal(spawnSync('git', ['init', '-q', '--template=', repo]).status, 0)
      put(join(run, 'result.json'), { head: 'a'.repeat(40), status: 'done', coverage: [], findings: [], history: [] })
      put(join(run, '002.schema.json'),
        { type: 'object', required: ['verdict'], properties: { verdict: { type: 'string' } } })
      put(join(run, '002.result.json'), { verdict: 'confirmed' })
      put(join(run, '002-skeptic.jsonl'), [
        event('a', command, 1), event('b', 'npm test', 1), event('c', 'pwd', 0), { type: 'turn.completed', usage: {} },
      ].map(value => JSON.stringify(value)).join('\n') + '\n')
      const result = spawnSync(process.execPath, [cli, 'problems', '--repo', repo, '--json'],
        { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
      assert.equal(result.status, 0, result.stderr)
      const { ranked, tooFewToTell, diagnostics } = JSON.parse(result.stdout)
      return {
        rows: [...ranked, ...tooFewToTell].map(row => [row.name, row.count, row.total]),
        gaps: diagnostics.map(row => row.message),
      }
    }
    // The step completed, so it is no lost work. Its two failed commands of three are counted.
    const expected = subcommand => ({ rows: [[`git ${subcommand} exited 1`, 1, 3], ['npm exited 1', 1, 3]], gaps: [] })
    assert.deepEqual(problems('ordinary', 'git frobnicate x'), expected('frobnicate'), 'an ordinary unknown subcommand')
    for (const [name, command] of [['plain', 'git constructor x'], ['wrapped', "/bin/bash -lc 'git constructor x'"]]) {
      assert.deepEqual(problems(name, command), expected('constructor'),
        `BUGHUNT-F6 the rest of the step log is lost after the command: ${command}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
