// The macOS storage child: spelling checks, filtering and self-recognition. See traceRunStore for what Linux shows.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { foldsCase, NO_RUN_RECORDS, traceRunStore } from './run-store-test-support.mjs'
import { createRunStore } from '../core/skills/run-records/store.mjs'

const darwin = process.platform === 'darwin'
const run = (id, repo = '/tmp/project') => ({ schemaVersion: 1, id, repo, revision: null, runnerRoot: '/tmp/runner',
  runnerRevision: null, workflow: 'autobuild', backend: 'codex', parentRunId: null, startedAt: '2026-11-09T12:00:00Z', settings: {} })
const event = (id, runId) => ({ schemaVersion: 1, id, runId, type: 'started', at: '2026-11-09T12:00:00Z', exitCode: null })
async function fixture(work) {
  const root = fs.mkdtempSync(join(tmpdir(), 'run-store-child-'))
  try { await work(root, createRunStore(join(root, 'store'))) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const skip = NO_RUN_RECORDS

await test('a run-record test file passes on its own under a linked temp directory', { skip }, () => fixture(root => {
  fs.mkdirSync(join(root, 'private')); fs.symlinkSync(join(root, 'private'), join(root, 'var'))
  const suite = fileURLToPath(new URL('./run-store.test.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [suite], { env: { ...process.env, TMPDIR: join(root, 'var') }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
}))
