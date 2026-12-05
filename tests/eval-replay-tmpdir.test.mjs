import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { replay } from '../scripts/evals/replay.mjs'

// macOS tmpdir() is /var/folders/..., a symlink to /private/var/.... Node's
// --allow-fs-read matches resolved paths, so an unresolved workspace path made the
// oracle fail to load the candidate and report agent_failure. A symlinked TMPDIR
// reproduces that on any OS.
async function withSymlinkedTmpdir(fn) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'pandastack-eval-tmpdir-'))
  const real = join(scratch, 'real')
  const link = join(scratch, 'link')
  mkdirSync(real)
  symlinkSync(real, link, 'dir')
  const saved = process.env.TMPDIR
  process.env.TMPDIR = link
  try {
    assert.equal(tmpdir(), link, 'tmpdir() must follow TMPDIR for this test to mean anything')
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
    rmSync(scratch, { recursive: true, force: true })
  }
}

await test('reference repair is accepted when TMPDIR is a symlink', () => withSymlinkedTmpdir(() => {
  const result = replay({ scenario: 'reference' })
  assert.equal(result.outcome, 'accepted')
  assert.equal(result.checks.length, 8)
  assert.ok(result.checks.every(c => c.passed))
}))
await test('before snapshot still fails on its checks, not on loading, when TMPDIR is a symlink', () => withSymlinkedTmpdir(() => {
  const result = replay({ scenario: 'before' })
  assert.equal(result.outcome, 'agent_failure')
  assert.equal(result.checks.length, 8, 'a load failure leaves checks empty; graded checks prove the candidate loaded')
  assert.equal(result.checks.find(c => c.id === 'null-name').passed, false)
}))
