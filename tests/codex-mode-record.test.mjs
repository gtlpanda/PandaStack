// A Codex launch without a sandbox leaves `<log>.unsandboxed` beside its log, saved before the session starts.
import { test } from '../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexExecArgs, runCodexExec } from '../core/skills/native-runtime/codex-exec.mjs'

const BASE = { sandbox: 'workspace-write', model: 'm', reasoningEffort: 'high' }
const SAFE = codexExecArgs(BASE), OPEN = codexExecArgs({ ...BASE, unsandboxed: true })
// The stub leaves `ran` behind, and `seen` when the marker was already there as it started.
async function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-mode-record-')), logFile = join(dir, 'log.jsonl'), bin = join(dir, 'codex')
  try {
    writeFileSync(bin, '#!/bin/sh\ntouch ran\n[ -f log.jsonl.unsandboxed ] && touch seen\nexit 0\n'); chmodSync(bin, 0o755)
    const launch = (args, extra = {}) => runCodexExec(bin, args, { cwd: dir, env: { PATH: process.env.PATH }, logFile, timeoutMs: 30_000, ...extra })
    await fn({ dir, launch, marker: `${logFile}.unsandboxed` })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

await test('an unsandboxed launch is recorded before it starts, owner-only, with its time', () => fixture(async ({ dir, launch, marker }) => {
  assert.equal(await launch(OPEN), 0)
  assert.ok(existsSync(join(dir, 'seen')))
  assert.equal(statSync(marker).mode & 0o777, 0o600)
  assert.match(readFileSync(marker, 'utf8'), /^\d{4}-\d\d-\d\dT[\d:.]+Z\n$/)
}))
await test('a sandboxed launch leaves no marker and no other new file', () => fixture(async ({ dir, launch }) => {
  assert.equal(await launch(SAFE), 0)
  assert.deepEqual(readdirSync(dir).sort(), ['codex', 'log.jsonl', 'log.jsonl.stderr', 'ran'])
}))
await test('the marker comes from the arguments, however they turn the sandbox off', () => fixture(async ({ launch, marker }) => {
  assert.equal(await launch(['exec', '--sandbox', 'danger-full-access', '-']), 0)
  assert.ok(existsSync(marker))
}))
await test('a later sandboxed launch on the same log clears an old marker', () => fixture(async ({ launch, marker }) => {
  await launch(OPEN)
  await launch(SAFE)
  assert.equal(existsSync(marker), false)
}))
await test('an unsandboxed launch that cannot be recorded does not start', () => fixture(async ({ dir, launch, marker }) => {
  mkdirSync(marker)
  await assert.rejects(launch(OPEN))
  assert.equal(existsSync(join(dir, 'ran')), false)
}))
await test('a launch already stopped starts nothing and records nothing', () => fixture(async ({ dir, launch, marker }) => {
  assert.equal(await launch(OPEN, { signal: AbortSignal.abort() }), 130)
  assert.deepEqual([existsSync(marker), existsSync(join(dir, 'ran'))], [false, false])
}))
