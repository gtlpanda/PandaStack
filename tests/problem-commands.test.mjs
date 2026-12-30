// Exercise command classification without executing saved command text.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'
import { commandFacts } from '../scripts/problem-commands.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}
await test('tests/problem-commands.test.mjs — only explicit reads of a different installation count', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problem-commands-')))
  try {
    const name = 'core/skills/example/read me.js'
    const path = join(root, name)
    for (const file of ['spec/offering-capabilities.json', 'scripts/pandastack.mjs', name]) put(join(root, file), '')
    const context = { candidates: [root], review: [] }
    const facts = (command, exit = 0, output = false, ctx = context) => commandFacts({ command, exit, output }, ctx)
    assert.deepEqual([...facts('cat "' + path + '"').files], [name])
    assert.deepEqual([...facts('cd "' + dirname(path) + '" && head -n 1 "read me.js"').files], [name])
    assert.deepEqual([...facts('/bin/zsh -lc \'cat "' + path + '"\'').files], [name])
    assert.deepEqual([...facts('rg --color never absent "' + path + '"', 1).files], [name])
    for (const command of [
      'rg "' + path + '" README.md', 'echo "' + path + '"', 'rg --files "' + path + '"',
      'cat --help "' + path + '"', 'sed -n "' + path + '"', 'true || cat "' + path + '"',
      'cd ../other && cat "' + path + '"',
    ]) assert.equal(facts(command).files.size, 0, command)
    assert.equal(facts('cat "' + path + '"', 0, false, { ...context, review: [root] }).files.size, 0)
    assert.equal(facts('rg nothing sample', 1, false).failed, false)
    assert.equal(facts('grep nothing sample', 1, true).failed, true)
    assert.equal(facts('grep nothing sample', 1, null).failed, null)
    for (const exit of [null, '0', [], -1]) assert.equal(facts('cat sample', exit).failed, null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
