// The tests of the propose guard must give one result under every account and home folder, also `node` as in the Node images.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'

const GUARD_TEST = fileURLToPath(new URL('./propose-guard.test.mjs', import.meta.url))

await test('the propose guard tests pass in a home folder named node', () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'propose-guard-home-')))
  // Only the test that runs a reported command again. The small environment also drops NODE_TEST_CONTEXT, which would
  // make the child report to this run instead of by its exit code.
  const runIn = name => {
    const home = join(work, name)
    mkdirSync(home)
    const run = spawnSync(process.execPath, ['--test-reporter=tap', '--test-name-pattern=^the words of a report may not be copied$', GUARD_TEST],
      { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: work, HOME: home } })
    return { status: run.status, stdout: run.stdout, output: `${run.stdout}${run.stderr}` }
  }
  try {
    // In a home whose name is too short to count as private, the test runs and passes: the setup is sound.
    const plain = runIn('h')
    assert.equal(plain.status, 0, `the guard's test fails in an ordinary home folder:\n${plain.output}`)
    assert.match(plain.stdout, /^ok \d+ - the words of a report may not be copied$/m)

    const named = runIn('node')
    assert.equal(named.status, 0, `BUGHUNT-F5 the guard's test fails only because the home folder is named node:\n${named.output}`)
  } finally { rmSync(work, { recursive: true, force: true }) }
})
