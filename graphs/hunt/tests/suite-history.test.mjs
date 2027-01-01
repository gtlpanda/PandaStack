// A repair is judged by the repo's own suite, in an export with one commit. The suite can read the older commits of its repo
// by name, and when it is red without the repair too, the check says which tests are.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_LIMIT } from './file-limit.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const BUGHUNT = join(REPO, 'graphs/hunt/skills/bughunt')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

// Repairs nothing real: changes one file in the fix worktree of a hunt and returns what the check says (`out`) and its `runs` on record. `suite` makes the
// repo's test from the id of its first commit. `from`: the hunt runs in the repo itself, in a linked 'worktree' of it, or in a
// 'shared' clone, which borrows the objects of the repo. `before`: what happens to the repo before the check.
function checked(suite, from = 'repo', before = () => ({})) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `suite "history" \\ é-`))), main = join(root, 'main'), repo = from === 'repo' ? main : join(root, 'other')
  try {
    mkdirSync(main)
    git(main, 'init', '-q', '-b', 'main')
    put(join(main, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    put(join(main, 'value.mjs'), 'export const value = "of the first commit"\n')
    git(main, 'add', '.'); git(main, 'commit', '-qm', 'first')
    const first = git(main, 'rev-parse', 'HEAD')
    if (from === 'worktree') git(main, 'worktree', 'add', '-q', '-b', 'feature', repo)
    else {
      if (from === 'shared') git(root, 'clone', '-q', '--shared', main, repo)
      git(repo, 'checkout', '-q', '-b', 'feature')
    }
    put(join(repo, 'value.mjs'), 'export const value = "of the feature"\n')
    put(join(repo, 'tests/suite.test.mjs'), suite(first))
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'feature')
    const intake = spawnSync(process.execPath, [join(BUGHUNT, 'intake.mjs'), repo], { encoding: 'utf8', env })
    assert.equal(intake.status, 0, intake.stderr + intake.stdout)
    const state = dirname(intake.stdout.split('\n')[0])
    git(repo, 'worktree', 'add', '-q', '-b', 'bughunt/' + JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')).key, join(state, 'fix'), 'feature')
    put(join(state, 'fix/value.mjs'), 'export const value = "of the repair"\n')
    const out = spawnSync(process.execPath, [join(BUGHUNT, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8', env: { ...env, ...before(repo, root) } }).stdout
    return { out, runs: JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8')).runs }
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const HEADER = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
const git = (...args) => { const r = spawnSync('git', args, { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr] }
`

await test('the suite reads an older commit of its repo, and its own history is still one commit', { skip: NO_ISOLATION }, () => {
  const { out, runs } = checked(first => `${HEADER}test('history', () => {
  assert.deepEqual(git('show', '${first}:value.mjs'), [0, 'export const value = "of the first commit"\\n'])
  assert.deepEqual(git('rev-list', '--all', '--count'), [0, '1\\n'])
  assert.deepEqual(git('status', '--porcelain'), [0, ''])
  // A test can work in a clone of its own repo.
  assert.deepEqual(git('clone', '-q', '.', process.env.TMPDIR + '/clone'), [0, ''])
  assert.deepEqual(git('-C', process.env.TMPDIR + '/clone', 'show', '${first}:value.mjs'), [0, 'export const value = "of the first commit"\\n'])
})\n`)
  assert.match(out, /the suite passes\nFIX: PASS F1\n$/, out)
  assert.equal(runs[0].history_problem, undefined)
})

await test('what Git says about other things, or a branch without commits, does not take the older commits away', { skip: NO_ISOLATION }, () => {
  const { out } = checked(first => `${HEADER}test('history', () => assert.equal(git('cat-file', '-e', '${first}')[0], 0))\n`, 'repo', (repo, root) => {
    // What a fetch leaves behind, and a setting that this Git warns of.
    put(join(repo, '.git/objects/pack/tmp_pack_Ab12Cd'), 'half a pack')
    put(join(root, 'home/.gitconfig'), '[core]\n\tfsyncObjectFiles = true\n')
    git(repo, 'checkout', '-q', '--orphan', 'pages')
    return { HOME: join(root, 'home') }
  })
  assert.match(out, /the suite passes\nFIX: PASS F1\n$/, out)
})

// Puts programs of its own first in the PATH of a check: for each name the line that runs before the real one starts.
const withPrograms = lines => (repo, root) => {
  for (const [name, line] of Object.entries(lines)) {
    const real = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env }).stdout.trim()
    put(join(root, 'programs', name), `#!/bin/sh\n${line}\nexec ${real} "$@"\n`)
    chmodSync(join(root, 'programs', name), 0o755)
  }
  return { PATH: `${join(root, 'programs')}:${env.PATH}`, LC_ALL: 'xx_XX.UTF-8' }
}
const READS = first => `${HEADER}test('history', () => assert.equal(git('cat-file', '-e', '${first}')[0], 0))\n`
const LOCALE = 'sh: warning: setlocale: cannot change locale', WARNS = `echo "${LOCALE}" >&2`

await test('a shell that warns at each start takes neither the older commits nor the proof away', { skip: NO_ISOLATION }, () => {
  const { out, runs } = checked(READS, 'repo', withPrograms({ sh: WARNS }))
  assert.match(out, /the suite passes\nFIX: PASS F1\n$/, out)
  assert.deepEqual([runs[0].exit, runs[0].failing, runs[0].history_problem], [0, [], undefined], runs[0].tail)
  assert.ok(!runs[0].tail.includes(LOCALE), runs[0].tail)
})

await test('a git that is a script of such a shell does not take the older commits away', { skip: NO_ISOLATION }, () => {
  const { out, runs } = checked(READS, 'repo', withPrograms({ git: `[ "$LC_ALL" = C ] || [ "$1" != cat-file ] || ${WARNS}` }))
  assert.match(out, /the suite passes\nFIX: PASS F1\n$/, runs[0].history_problem)
})

for (const [what, line, reason] of [
  ['ends with an error and says nothing', 'exit 7', `Git did not end well (7): ${LOCALE}`],
  ['warns before the error', `printf 'warning: harmless\\nfatal: the cause\\nmore\\n'; exit 7`, 'fatal: the cause'],
  ['gives no error, only words', `printf 'the words\\nmore\\n'; exit 7`, 'the words'],
  ['says more than the record takes', `printf 'error: %0400d\\nmore' 1; exit 7`, `error: ${'0'.repeat(293)}`],
]) await test(`the record says why the suite has no older commits when Git ${what}`, { skip: NO_ISOLATION }, () => {
  const { runs } = checked(() => `${HEADER}test('works', () => {})\n`, 'repo', withPrograms({ sh: WARNS, git: `case "$*" in "cat-file -e HEAD") ${line};; esac` }))
  assert.deepEqual([runs[0].exit, runs[0].history_problem], [0, reason], runs[0].tail)
})

await test('a run that the sandbox could not start keeps the end of what the sandbox said', { skip: NO_ISOLATION }, () => {
  const { out, runs } = checked(() => `${HEADER}test('works', () => {})\n`, 'repo', withPrograms({ sh: 'case "$*" in *" relay "*) { head -c 100000 /dev/zero | tr "\\0" x; echo; echo "sh: cannot fork"; } >&2; exit 1;; esac' }))
  assert.match(out, /FIX: ERROR F1\n$/, out)
  assert.match(runs[0].tail, /^x+\nsh: cannot fork$/)
  assert.equal(runs[0].tail.length + 1, 64 * 1024)
})

for (const from of ['worktree', 'shared']) await test(`where the run does not see all objects of the repo, Git works as before and says nothing (${from})`, { skip: NO_LIMIT }, () => {
  const { out, runs } = checked(first => `${HEADER}test('no history', () => {
  assert.notEqual(git('cat-file', '-e', '${first}')[0], 0)
  assert.deepEqual(git('status', '--porcelain'), [0, ''])
})\n`, from)
  assert.match(out, /the suite passes\nFIX: PASS F1\n$/, out)
  assert.match(runs[0].history_problem, /^error: .*alternate/)
})

await test('a suite that is red without the repair too is BLOCKED, with the names of its red tests', { skip: NO_ISOLATION }, () => {
  const { out } = checked(() => `${HEADER}test('works', () => {})
test('needs a "root" folder', () => assert.fail('old'))
test('needs git 99', () => assert.fail('old'))\n`)
  assert.match(out, /the suite already fails without the repair, at npm run test, so this machine cannot judge a repair with it \(red without the repair: "needs a \\"root\\" folder", "needs git 99"\); a regression inside those steps cannot be told apart, so this repair is left for a human\nFIX: BLOCKED F1\n$/, out)
})
