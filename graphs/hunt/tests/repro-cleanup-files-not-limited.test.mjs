// A run with files not limited is on record and announced, also when a later step of it fails: the removal of its copy of
// the repo, in which the test left a read-only folder, or the reading of its log. evidence.mjs runs for real, with a
// `mount` that refuses.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { unlock } from '../../../scripts/evals/hunt-replay-copy.mjs'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text, mode) => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }) }
const command = (program, args) => {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}
const notice = /^FILES: not limited\. /m

// Leaves a read-only folder with a file in it, beside the file that runs this: its copy of the repo cannot be removed.
const leave = `import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
export default at => {
  const folder = fileURLToPath(new URL('left-behind', at))
  mkdirSync(folder)
  writeFileSync(folder + '/file', 'left by the test')
  chmodSync(folder, 0o555)
}
`
const assertion = id => `import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import leave from '../leave.mjs'
import { sum } from '../sum.mjs'
LEAVES
assert.equal(sum(2, 2), 4, 'BUGHUNT-${id} sum subtracts')
`

// A repo with a bug, its hunt, and `evidence` to run a command of evidence.mjs where no run can be limited.
function withHunt(body) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'repro-cleanup-')))
  try {
    const repo = join(root, 'repo'), git = (...args) => command('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    const wish = join(root, 'wish')
    fs.mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(repo, 'package.json'), '{"type":"module","scripts":{"test":"node suite.mjs"}}')
    put(join(repo, 'leave.mjs'), leave)
    put(join(repo, 'suite.mjs'), `import { existsSync } from 'node:fs'\nimport leave from './leave.mjs'\nif (existsSync(${JSON.stringify(wish + '-suite')})) leave(import.meta.url)\n`)
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')
    const state = dirname(command(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])

    put(join(root, 'refuses/mount'), '#!/bin/sh\nexit 32\n', 0o755)
    // What a run leaves behind stays in this test's folder, where it can be unlocked and removed.
    fs.mkdirSync(join(root, 'tmp'))
    const env = { ...process.env, TMPDIR: join(root, 'tmp'), PATH: join(root, 'refuses') + delimiter + process.env.PATH }
    const reproduction = (id, leaves) => {
      put(join(state, 'repro', id, 'repro.json'), '{"test_file":"tests/sum.test.mjs"}')
      put(join(state, 'repro', id, 'files/tests/sum.test.mjs'), assertion(id).replace('LEAVES', leaves))
    }
    const evidence = (action, id) => {
      const { stdout, stderr } = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), action, state, id], { encoding: 'utf8', env, timeout: 100_000 })
      const { runs } = JSON.parse(fs.readFileSync(join(state, 'evidence', `${id}.json`), 'utf8'))
      const kind = runs.filter(run => run.kind === action)
      return { output: stdout + stderr, last: stdout.trim().split('\n').at(-1), runs: kind, unlimited: kind.filter(run => run.files === 'not limited').map(run => run.arm) }
    }
    body({ git, state, wish, reproduction, evidence })
  } finally {
    unlock(root)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

await test('a run with files not limited is announced and on record when its copy cannot be removed', { skip: NO_ISOLATION }, () => withHunt(({ reproduction, evidence }) => {
  // On this host no run is limited, and a run that leaves nothing says so.
  reproduction('F1', '')
  const usual = evidence('repro', 'F1')
  assert.match(usual.output, notice, 'a usual run on a host that refuses the mounts')
  assert.deepEqual(usual.unlimited, ['head', 'merge-base'], usual.output)

  // sum(2, 2) is 0 at the head and 4 at the merge-base, so the second case fails only after the head's run is over.
  for (const [id, result, arms] of [['F2', 0, ['head']], ['F3', 4, ['head', 'merge-base']]]) {
    reproduction(id, `if (sum(2, 2) === ${result}) leave(import.meta.url)`)
    const { output, last, unlimited } = evidence('repro', id)
    assert.equal(last, `EVIDENCE: ERROR ${id}`, output)
    assert.match(output, notice, `the copy at the ${arms.at(-1)} cannot be removed`)
    assert.deepEqual(unlimited, arms, output)
  }
}))

await test('a run whose log is gone is announced and on record, as one that did not finish', { skip: NO_ISOLATION }, () => withHunt(({ state, reproduction, evidence }) => {
  reproduction('F1', `rmSync(${JSON.stringify(join(state, 'evidence/logs'))}, { recursive: true })`)
  const { output, last, runs, unlimited } = evidence('repro', 'F1')
  assert.equal(last, 'EVIDENCE: ERROR F1', output)
  assert.match(output, notice)
  assert.deepEqual([unlimited, runs[0].exit, runs[0].error], [['head'], null, 'the run did not finish'], output)
}))

await test('the check of a repair keeps its runs when a copy cannot be removed: of the test, the suite and the tests against it', { skip: NO_ISOLATION }, () => withHunt(({ git, state, wish, reproduction, evidence }) => {
  reproduction('F1', `if (existsSync(${JSON.stringify(wish + '-test')})) leave(import.meta.url)`)
  assert.equal(evidence('repro', 'F1').last, 'EVIDENCE: REPRODUCED F1')
  const { key } = JSON.parse(fs.readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
  git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
  put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
  for (const [name, verdict, arms] of [['test', 'ERROR', ['fixed']], ['suite', 'ERROR', ['fixed', 'without', 'suite with the repair']], [null, 'PASS', ['fixed', 'without', 'suite with the repair']]]) {
    if (name) put(`${wish}-${name}`, '')
    const { output, last, unlimited } = evidence('fix', 'F1')
    assert.equal(last, `FIX: ${verdict} F1`, output)
    assert.match(output, notice)
    assert.deepEqual(unlimited, arms, output)
    if (name) fs.rmSync(`${wish}-${name}`)
  }
  // The tests against the checked repair: the record also names the one whose copy stays.
  const adversarial = join(state, 'repro/F1/adversarial'), file = 'tests/more.test.mjs'
  put(join(adversarial, 'adversarial.json'), JSON.stringify({ test_files: [file] }))
  put(join(adversarial, 'files', file), "import leave from '../leave.mjs'\nleave(import.meta.url)\n")
  const { output, last, runs, unlimited } = evidence('adversarial', 'F1')
  assert.equal(last, 'ADVERSARIAL: ERROR F1', output)
  assert.match(output, notice)
  assert.deepEqual([unlimited, runs[0].test_file], [['adversarial-1'], file], output)
}))
