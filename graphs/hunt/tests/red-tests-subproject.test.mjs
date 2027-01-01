// A repo whose root has no test script is checked package by package. When such a suite is red without the repair too, the
// check names all its red tests, also those far above the end of a long output.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const BUGHUNT = join(REPO, 'graphs/hunt/skills/bughunt')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

// One red test, a long log, and another red test at the end: TAP, as many runners print it.
const SUITE = `console.log('not ok 1 - early red')
for (let i = 1; i <= 200; i++) console.log('log line ' + i)
console.log('not ok 2 - late red')
process.exitCode = 1
`

// What the check says of a repair in a repo where only the package \`client\` has tests, which fail with and without it.
function checked() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'red-subproject-'))), repo = join(root, 'repo')
  try {
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    put(join(repo, 'package.json'), JSON.stringify({ type: 'module' }))
    put(join(repo, 'client/package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node suite.mjs' } }))
    put(join(repo, 'client/suite.mjs'), SUITE)
    put(join(repo, 'value.mjs'), 'export const value = "of the first commit"\n')
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'first')
    git(repo, 'checkout', '-q', '-b', 'feature')
    put(join(repo, 'value.mjs'), 'export const value = "of the feature"\n')
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'feature')
    const intake = spawnSync(process.execPath, [join(BUGHUNT, 'intake.mjs'), repo], { encoding: 'utf8', env })
    assert.equal(intake.status, 0, intake.stderr + intake.stdout)
    const state = dirname(intake.stdout.split('\n')[0])
    git(repo, 'worktree', 'add', '-q', '-b', 'bughunt/' + JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')).key, join(state, 'fix'), 'feature')
    put(join(state, 'fix/value.mjs'), 'export const value = "of the repair"\n')
    const r = spawnSync(process.execPath, [join(BUGHUNT, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8', env })
    return r.stdout + r.stderr
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a red suite of a subproject gives the names of all its red tests', { skip: NO_ISOLATION }, () => {
  const out = checked()
  assert.match(out, /already fails without the repair, at [^\n]*verify subproject client\b[^\n]*\nFIX: BLOCKED F1\n/, `the repair is blocked by the suite of the subproject:\n${out}`)
  const named = /\(red without the repair: ([^\n]*?)\);/.exec(out)?.[1] ?? ''
  assert.ok(named.includes('"late red"'), `the check names red tests at all:\n${out}`)
  assert.ok(named.includes('"early red"'), `BUGHUNT-F1 the red test above the last lines of the subproject's output is left out:\n${out}`)
})
