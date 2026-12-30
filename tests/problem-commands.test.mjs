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
    for (const command of ['LC_ALL=C cat "' + path + '"', 'cat 2>&1 "' + path + '"', 'cat "' + path + '";']) {
      assert.deepEqual([...facts(command).files], [name], command)
    }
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
    // Exit 1 of a search is its answer, whatever it printed. An error exits 2.
    for (const output of [true, false, null]) assert.equal(facts('grep -c nothing sample', 1, output).failed, false)
    assert.equal(facts('grep nothing missing', 2, true).failed, true)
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
  // A difference or a path that cannot be opened: both exit 1, also with --quiet.
  for (const flags of ['--no-index', '--no-index --stat', '--quiet --no-index']) check('git diff ' + flags + ' a b', 1, true, 'git diff', null)
  check('git diff --no-index a b', 0, false, 'git diff', false)
  check('git diff --no-index a', 129, true, 'git diff', true)
  check('git diff -- --no-index', 1, true, 'git diff', true)
  check('git merge-base --is-ancestor HEAD main', 128, true, 'git merge-base', true)
  check('git merge-base HEAD main', 1, false, 'git merge-base', true)
  check('git grep example', 1, true, 'git grep', true)
  check('git show-ref', 1, null, 'git show-ref', true)
  check('false && git diff --quiet', 1, false, 'shell command', true)
  check('git -P -C "$DIR" diff --quiet', 1, false, 'git diff', false)
  // An argument the shell fills in can be the option that makes exit 1 an answer.
  check('git diff $OPTIONS', 1, false, 'git diff', null)
  check('git diff $OPTIONS', 128, false, 'git diff', true)
  check('git diff "$BASE" --quiet', 1, false, 'git diff', false)
  check('git diff -- $FILES', 1, false, 'git diff', true)
  for (const command of ['git -C $DIR status', 'git -c $OPTION diff --quiet', 'git --git-dir=$DIR status', 'git -C ../* status',
    'git --unknown-option diff --quiet', 'git $OPTIONS diff --quiet', 'git', 'git "$COMMAND"']) {
    check(command, 1, false, null, null)
  }
})

await test('tests/problem-commands.test.mjs — a leading NAME=value is not the program, and is never shown', () => {
  const check = (command, tool, failed) => {
    for (const text of [command, "/bin/bash -lc '" + command + "'"]) {
      const facts = commandFacts({ command: text, exit: 1, output: false })
      assert.deepEqual([facts.tool, facts.failed, facts.unread], [tool, failed, tool === null], text)
    }
  }
  check('grep nothing src', 'grep', false)
  check('LC_ALL=C grep nothing src', 'grep', false)
  check('TMPDIR=/tmp/run42 npm test', 'npm', true)
  check('A= B="x y" C+=/a/b rg nothing', 'rg', false)
  check('TOKEN=/secret/value', null, null)
  check('SETTING="some value" $RUN', null, null)
  check('"TOKEN=/secret/value" npm test', null, null)
  check('env TOKEN=/secret/value npm test', null, null)
  check('TOKEN=$(cat /secret/value) npm test', null, null)
})

await test('tests/problem-commands.test.mjs — a quoted or escaped operator is an argument', () => {
  for (const operator of ['&&', '||', ';', '|', '&', '(', ')', '2>&1', '>']) {
    for (const command of [`rg '${operator}' src`, `rg "${operator}" src`, `rg ${operator.replace(/./g, '\\$&')} src`]) {
      for (const text of [command, `bash -lc "${command.replace(/[\\"]/g, '\\$&')}"`]) {
        const facts = commandFacts({ command: text, exit: 1, output: false })
        assert.deepEqual([facts.tool, facts.failed, facts.unread], ['rg', false, false], text)
      }
    }
  }
})

await test('tests/problem-commands.test.mjs — a command that cannot be read has no name and no known failure', () => {
  for (const command of ['rg "$(cat words)" src', 'timeout 5 rg nothing src', '! rg nothing src', "rg 'nothing src", undefined, 7]) {
    for (const exit of [1, 2, 128]) {
      assert.deepEqual(commandFacts({ command, exit, output: false }), { tool: null, failed: null, unread: true, files: new Set() })
    }
    assert.deepEqual(commandFacts({ command, exit: 0, output: false }), { tool: null, failed: false, unread: false, files: new Set() })
    for (const exit of [null, undefined, '1', -1]) {
      assert.deepEqual(commandFacts({ command, exit, output: false }), { tool: null, failed: null, unread: false, files: new Set() })
    }
  }
})

await test('tests/problem-commands.test.mjs — a redirection is no background operator', () => {
  const check = (command, tool, failed) => {
    const facts = commandFacts({ command, exit: 1, output: false })
    assert.deepEqual([facts.tool, facts.failed], [tool, failed], command)
  }
  const redirections = ['2>&1', '>&2', '&>/dev/null', '&>>/dev/null', '>|/dev/null', '>| /dev/null', '1>&2 2>/dev/null', '2>&-', '<&0']
  for (const redirection of redirections) {
    check('rg nothing src ' + redirection, 'rg', false)
    for (const shell of ['/bin/bash -lc', 'sh -c', 'bash -l -c', '/bin/zsh -lc']) {
      // For sh, &> can also be a background operator before a redirection.
      const uncertain = shell === 'sh -c' && redirection.startsWith('&>')
      check(shell + " 'grep nothing src " + redirection + "'", uncertain ? null : 'grep', uncertain ? null : false)
    }
  }
  check('/bin/bash -lc "rg \\"a b\\" src 2>&1"', 'rg', false)
  check(" /bin/bash -lc 'rg nothing src 2>&1'", 'rg', false)
  check("'/bin/bash' -lc 'rg nothing src'", 'rg', false)
  check('rg nothing src&>/dev/null', 'rg', false)
  // When the shell cannot open the file, exit 1 is its own and no search ran.
  for (const redirection of ['2>/dev/null >out', '<in', '&>out', '>$OUT']) {
    for (const search of ['rg', 'grep', 'git grep']) {
      check(search + ' nothing ' + redirection, search, null)
      check("bash -c '" + search + " nothing' " + redirection, search, null)
    }
  }
  check('git diff --quiet >out', 'git diff', null)
  check('npm test >out', 'npm', true)
  check('npm test; >out', 'shell command', true)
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
