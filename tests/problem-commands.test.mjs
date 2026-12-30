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
    for (const redirection of [' 2>&1', '&>/dev/null', ' >|out']) {
      assert.deepEqual([...facts('cat "' + path + '"' + redirection).files], [name], redirection)
    }
    assert.deepEqual([...facts('cd "' + dirname(path) + '" && head -n 1 "read me.js"').files], [name])
    assert.deepEqual([...facts('cd "' + root + '" && cd core/skills/example && cat "read me.js"').files], [name])
    assert.deepEqual([...facts('cd "' + dirname(path) + '" && cd ../example && cat "read me.js"').files], [name])
    assert.deepEqual([...facts('/bin/zsh -lc \'cat "' + path + '"\'').files], [name])
    assert.deepEqual([...facts('/bin/bash -l -c \'cat "' + path + '"\'').files], [name])
    assert.deepEqual([...facts('rg --color never absent "' + path + '"', 1).files], [name])
    for (const command of [
      'test -f generated.json && rg marker "' + path + '"',
      'cd missing && rg marker "' + path + '"',
    ]) {
      const result = facts(command, 1)
      assert.deepEqual([result.tool, result.failed, result.files.size], ['shell command', true, 0], command)
    }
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

await test('tests/problem-commands.test.mjs — names Git subcommands and preserves unclassified exits', () => {
  const check = (command, exit, output, tool, failed) => {
    const facts = commandFacts({ command, exit, output })
    assert.deepEqual([facts.tool, facts.failed], [tool, failed], command)
  }
  for (const subcommand of ['grep -n example', 'diff --quiet', 'diff --exit-code',
    'merge-base --is-ancestor HEAD main', 'show-ref --verify refs/heads/example']) {
    check('git ' + subcommand, 1, false, 'git ' + subcommand.split(' ')[0], false)
  }
  check("/bin/bash -lc 'git -C /example -c core.pager=cat --no-pager show HEAD'", 128, true, 'git show', true)
  check("/bin/zsh -lc 'git --git-dir=/example diff --exit-code'", 1, true, 'git diff', false)
  check('git diff --exit-code', 1, true, 'git diff', false)
  check('git diff HEAD', 1, false, 'git diff', true)
  check('git diff -- --quiet', 1, false, 'git diff', true)
  check('git merge-base --is-ancestor HEAD main', 128, true, 'git merge-base', true)
  check('git merge-base HEAD main', 1, false, 'git merge-base', true)
  check('git grep example', 1, true, 'git grep', true)
  check('git show-ref', 1, null, 'git show-ref', true)
  check('false && git diff --quiet', 1, false, 'shell command', true)
  check('git --unknown-option diff --quiet', 1, false, 'git', true)
})

await test('tests/problem-commands.test.mjs — a redirection is no background operator', () => {
  const check = (command, tool, failed) => {
    const facts = commandFacts({ command, exit: 1, output: false })
    assert.deepEqual([facts.tool, facts.failed], [tool, failed], command)
  }
  const redirections = ['2>&1', '>&2', '&>out', '&>>out', '>|out', '>| out', '1>&2 2>/dev/null', '2>&-', '<&0']
  for (const redirection of redirections) {
    check('rg nothing src ' + redirection, 'rg', false)
    for (const shell of ['/bin/bash -lc', 'sh -c', 'bash -l -c', '/bin/zsh -lc']) {
      check(shell + " 'grep nothing src " + redirection + "'", 'grep', false)
    }
  }
  check('/bin/bash -lc "rg \\"a b\\" src 2>&1"', 'rg', false)
  check(" /bin/bash -lc 'rg nothing src 2>&1'", 'rg', false)
  check("'/bin/bash' -lc 'rg nothing src'", 'rg', false)
  check('rg nothing src&>out', 'rg', false)
  for (const command of ['rg a & 1', 'rg a 2>&1 | head', 'rg a && head b', 'rg a 2>&1 & head b', 'rg a &', 'rg a|head',
    'rg a >out & head b', 'rg a || head b', 'rg a |& head', 'rg a 2>&1; head b']) {
    check(command, 'shell command', true)
    check("/bin/bash -lc '" + command + "'", 'shell command', true)
  }
  // Quoted, escaped and commented look-alikes are the search text, or nothing. A quote inside other quotes opens nothing.
  for (const command of ["rg '2>&1' src", 'rg "&>" src', 'rg a\\&\\>b src', "rg a src # don't 2>&1", "rg '>' src",
    `rg 'a"b' src 2>&1 "c"`, `rg "it's" src 2>&1 'c'`, `rg \\" src 2>&1 "c"`]) {
    check(command, 'rg', false)
  }
  check("rg '>' | head", 'shell command', true)
})
