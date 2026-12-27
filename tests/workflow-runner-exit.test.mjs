// workflow-runner-exit.test.mjs — every way of running workflow tests ends with one rule: a failed
// test, a child that exits non-zero or is killed, or a file that cannot load is a non-zero exit.
// Each case builds a fixture repository holding copies of the runner scripts and one test file.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

// Not a guard: only proves the fixture files run at all outside the runner.
await test('the fixture files run standalone', () => {
  const root = fixture('harness-passes', PASSING['harness-passes'])
  try { execFileSync(process.execPath, [join(root, 'tests', 'harness-passes.test.mjs')], { encoding: 'utf8' }) }
  finally { rmSync(root, { recursive: true, force: true }) }
})
