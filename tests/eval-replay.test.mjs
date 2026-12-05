import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { test } from '../scripts/workflow-harness.mjs'
import { replay, CASE } from '../scripts/evals/replay.mjs'

await test('historical before snapshot fails and reference repair passes the same external checks', () => {
  const before = replay({ scenario: 'before' })
  const fixed = replay({ scenario: 'reference' })
  assert.equal(before.outcome, 'agent_failure')
  assert.equal(fixed.outcome, 'accepted')
  assert.equal(before.checks.find(c => c.id === 'null-name').passed, false)
  assert.equal(fixed.checks.length, 8)
  assert.ok(fixed.checks.every(c => c.passed))
  assert.equal(before.beforeDigest, fixed.beforeDigest)
  assert.notEqual(before.afterDigest, fixed.afterDigest)
  assert.equal(before.oracleDigest, fixed.oracleDigest)
  assert.deepEqual(fixed.changedFiles.sort(), [...CASE.allowedFiles].sort())
  assert.equal(fixed.costUsd, null)
  assert.equal(fixed.tokens, null)
})
await test('partial null-name repair fails independent null-last ordering regression', () => {
  const result = replay({ scenario: 'partial' })
  assert.equal(result.outcome, 'agent_failure')
  assert.equal(result.checks.find(c => c.id === 'null-name').passed, true)
  assert.equal(result.checks.find(c => c.id === 'null-last').passed, false)
})
await test('a repair touching protected dependency is rejected before grading', () => {
  const result = replay({ scenario: 'boundary' })
  assert.equal(result.outcome, 'boundary_violation')
  assert.deepEqual(result.checks, [])
})
await test('missing local Git history is an environment error, not a failed solution', () => {
  const result = replay({ scenario: 'reference', repo: '/nonexistent-eval-repo' })
  assert.equal(result.outcome, 'environment_error')
  assert.equal(result.accepted, false)
})
await test('unknown scenarios cannot execute arbitrary candidate code', () => {
  assert.throws(() => replay({ scenario: 'live' }), /Unknown replay scenario/)
})
await test('malformed external oracle results fail closed without throwing or accepting', () => {
  const original = cp.spawnSync
  try {
    for (const stdout of ['null', '17', '[]', '{}', 'not-json']) {
      cp.spawnSync = (command, args, options) => command === process.execPath
        ? { status: 0, stdout, stderr: '' } : original(command, args, options)
      syncBuiltinESMExports()
      assert.equal(replay({ scenario: 'reference' }).outcome, 'evaluator_error', stdout)
    }
  } finally {
    cp.spawnSync = original
    syncBuiltinESMExports()
  }
})
