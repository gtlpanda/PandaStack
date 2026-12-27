// workflow-runner-exit.test.mjs — every way of running workflow tests ends with one rule: a failed
// test, a child that exits non-zero or is killed, or a file that cannot load is a non-zero exit.
// Each case builds a fixture repository holding copies of the runner scripts and one test file.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { REPO, test } from '../scripts/workflow-harness.mjs'

const COPIED = ['scripts/test-workflow.mjs', 'scripts/workflow-pool.mjs', 'scripts/workflow-file-runner.mjs',
  'scripts/workflow-harness.mjs', 'graphs/autobuild/tool/lib/shard.mjs']
const HARNESS = "import { test } from '../scripts/workflow-harness.mjs'\n"
const NODE_TEST = "import test from 'node:test'\n"
// name -> source of tests/<name>.test.mjs. Every failing one must fail every path.
const FAILING = {
  'node-test-fails': `${NODE_TEST}test('fails', () => { throw new Error('boom') })\n`,
  'harness-fails': `${HARNESS}await test('fails', () => { throw new Error('boom') })\n`,
  'load-fails': `${HARNESS}throw new Error('cannot load')\n`,
  'exits-1-after-passing': `${HARNESS}await test('passes', () => {})\nprocess.exitCode = 1\n`,
}
const PASSING = {
  'node-test-passes': `${NODE_TEST}test('passes', () => {})\n`,
  'harness-passes': `${HARNESS}await test('passes', () => {})\n`,
}

function fixture(name, source) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'runner-exit-'))
  for (const f of COPIED) { mkdirSync(join(root, f, '..'), { recursive: true }); copyFileSync(join(REPO, f), join(root, f)) }
  mkdirSync(join(root, 'tests'))
  writeFileSync(join(root, 'tests', `${name}.test.mjs`), source)
  return root
}

// The runner over the fixture, as test-workflow.sh runs it, with its own settings only.
function runner(root, jobs) {
  const env = { ...process.env, PANDASTACK_TEST_JOBS: String(jobs) }
  delete env.AUTOBUILD_SHARD
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'test-workflow.mjs')], { cwd: root, env, encoding: 'utf8', timeout: 120_000 })
  const line = /^TEST-WORKFLOW: (\d+) passed, (\d+) failed/m.exec(r.stdout)
  return { status: r.status, failed: line ? Number(line[2]) : null, out: `${r.stdout}${r.stderr}` }
}

for (const jobs of [1, 2]) {
  for (const [name, source] of Object.entries(FAILING)) {
    await test(`PANDASTACK_TEST_JOBS=${jobs}: ${name} exits non-zero and is counted as failed`, () => {
      const root = fixture(name, source)
      try {
        const r = runner(root, jobs)
        assert.notEqual(r.status, 0, r.out)
        assert.ok(r.failed > 0, r.out)
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
  }
  for (const [name, source] of Object.entries(PASSING)) {
    await test(`PANDASTACK_TEST_JOBS=${jobs}: ${name} exits zero with nothing failed`, () => {
      const root = fixture(name, source)
      try {
        const r = runner(root, jobs)
        assert.deepEqual([r.status, r.failed], [0, 0], r.out)
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
  }
}

// A file run by hand, at its real path and through a symlinked directory. A dual-mode file picks the
// harness when argv[1] (the link) differs from import.meta.url (the resolved path).
const DUAL = "import nodeTest from 'node:test'\nimport { pathToFileURL } from 'node:url'\n" +
  "import { test as workflowTest } from '../scripts/workflow-harness.mjs'\n" +
  "const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest\n"
const BY_HAND = { ...FAILING, 'dual-mode-fails': `${DUAL}await test('fails', () => { throw new Error('boom') })\n` }
const BY_HAND_PASSING = { ...PASSING, 'dual-mode-passes': `${DUAL}await test('passes', () => {})\n` }
function byHand(root, name) {
  symlinkSync(root, `${root}-link`)
  try {
    return ['', '-link'].map(at => spawnSync(process.execPath, [join(`${root}${at}`, 'tests', `${name}.test.mjs`)], { encoding: 'utf8', timeout: 60_000 }).status)
  } finally { rmSync(`${root}-link`, { force: true }) }
}
for (const [cases, expectFail] of [[BY_HAND, true], [BY_HAND_PASSING, false]]) {
  for (const [name, source] of Object.entries(cases)) {
    await test(`run by hand at its real path and through a symlink: ${name} exits ${expectFail ? 'non-zero' : 'zero'}`, () => {
      const root = fixture(name, source)
      try {
        const [real, linked] = byHand(root, name)
        if (expectFail) assert.ok(real !== 0 && linked !== 0, `real ${real}, through a symlink ${linked}`)
        else assert.deepEqual([real, linked], [0, 0])
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
  }
}
