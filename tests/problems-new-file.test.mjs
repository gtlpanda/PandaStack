// `git show BASE:path` exits 128 when the change adds the file. That is the answer a step asked for, not a failed command.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))

// How many of three equal commands the list counts as failed, in a hunt whose merge-base is a real commit.
function failures(fn) {
  const root = mkdtempSync(join(tmpdir(), 'problems-new-file-'))
  try {
    const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' })
    git('init', '-q', '--template=')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    writeFileSync(join(root, 'added.txt'), 'x')
    const base = git('rev-parse', 'HEAD').stdout.trim()
    const real = git('show', `${base}:added.txt`)
    assert.equal(real.status, 128)
    const state = join(root, '.git/bughunt/sample'), run = join(state, 'native/hunt-1')
    mkdirSync(run, { recursive: true })
    const count = ({ command = `git show ${base}:added.txt`, exit = 128, output = real.stderr, mergeBase = base } = {}) => {
      writeFileSync(join(state, 'intake.json'), JSON.stringify({ repo: root, target: { head: base, mergeBase: base } }))
      writeFileSync(join(run, 'result.json'), JSON.stringify({ status: 'pass', history: [], mergeBase }))
      writeFileSync(join(run, '001-skeptic.jsonl'), [1, 2, 3].map(id => JSON.stringify({ type: 'item.completed',
        item: { id: String(id), type: 'command_execution', command, exit_code: exit, aggregated_output: output } })).join('\n') + '\n{"type":"turn.completed"}\n')
      const listed = spawnSync(process.execPath, [cli, 'problems', '--repo', root, '--json'], { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: join(root, 'none') } })
      assert.equal(listed.status, 0, listed.stderr)
      const { ranked } = JSON.parse(listed.stdout)
      return ranked.filter(row => row.kind === 'command-failure').reduce((sum, row) => sum + row.count, 0)
    }
    return fn({ count, base, real: real.stderr })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('tests/problems-new-file.test.mjs — a file that is new in the change is an answer', () => failures(({ count, base }) => {
  assert.equal(count(), 0)
  assert.equal(count({ command: `/bin/bash -lc 'git show ${base}:added.txt'` }), 0)
}))

await test('every other exit 128 is still a failed command', () => failures(({ count, base, real }) => {
  const other = 'b'.repeat(40)
  assert.equal(count({ output: `fatal: path 'typo' does not exist in '${base}'\n` }), 3)
  assert.equal(count({ mergeBase: other }), 3, 'another commit than the merge-base')
  assert.equal(count({ mergeBase: null }), 3, 'a hunt that names no merge-base')
  assert.equal(count({ mergeBase: 'HEAD', output: real.replace(base, 'HEAD') }), 3)
  assert.equal(count({ output: `other text\n${real}` }), 3, 'more than Git\'s one line')
  assert.equal(count({ output: `${real}fatal: bad object\n` }), 3)
  assert.equal(count({ output: `Schwerwiegend: Pfad 'added.txt' existiert auf dem Datenträger, aber nicht in '${base}'\n` }), 3, 'a translated message is not recognized')
  assert.equal(count({ output: '' }), 3)
  assert.equal(count({ output: null }), 3)
  assert.equal(count({ exit: 1 }), 3)
  assert.equal(count({ command: 'git log added.txt' }), 3, 'only git show asks this')
}))
