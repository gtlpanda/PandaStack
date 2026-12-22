// Real verifier regression for F2, including the boundaries around tool errors.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { runVerification } from '../graphs/dev/skills/dev/host-verify.mjs'

const root = resolve(import.meta.dirname, '..')
async function verifyWithTestExit(code) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'step-exit-')))
  const runDir = mkdtempSync(join(root, '.step-exit-runs-'))
  try {
    mkdirSync(join(repo, 'scripts'))
    writeFileSync(join(repo, 'scripts/test.sh'), '#!/bin/bash\necho "test runner crashed"\nexit ' + code + '\n', { mode: 0o755 })
    return await runVerification({ root, repo, runDir, callId: 'exit-' + code, deadlineMs: Date.now() + 10000 })
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(runDir, { recursive: true, force: true })
  }
}

for (const code of [1, 125, 128, 130, 134, 139, 255]) {
  await test('complete test step exiting ' + code + ' returns FAIL with its exit code', async () => {
    const result = await verifyWithTestExit(code)
    assert.equal(result.verdict, 'FAIL')
    assert.deepEqual(result.failures.map(f => [f.step, f.exit]), [['scripts/test.sh', code]])
  })
}
for (const code of [126, 127]) {
  await test('tool error ' + code + ' remains an infrastructure failure', async () => {
    await assert.rejects(verifyWithTestExit(code), /Invalid host verification/)
  })
}

await test('EMFILE before pipe creation reports the spawn error', async () => {
  const original = childProcess.spawn
  const error = Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })
  try {
    childProcess.spawn = () => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('error', error))
      return child
    }
    syncBuiltinESMExports()
    await assert.rejects(verifyWithTestExit(1), error)
  } finally {
    childProcess.spawn = original
    syncBuiltinESMExports()
  }
})
if (summary().fail) process.exitCode = 1
