// Check provider adapter selection and keep the existing result wire formats.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const load = () => import('../core/skills/native-runtime/provider-adapter.mjs')

await test('provider adapter result readers use their own formats', async () => {
  const { readProviderResult } = await load()
  const root = mkdtempSync(join(tmpdir(), 'provider-adapter-'))
  try {
    const log = join(root, 'events.jsonl')
    const claude = { type: 'result', subtype: 'success', num_turns: 4, total_cost_usd: 0.25 }
    const usage = { input_tokens: 9, output_tokens: 3 }
    const codex = { type: 'turn.completed', usage }
    const claudeReader = file => readProviderResult('claude', file)
    const codexReader = file => readProviderResult('codex', file)
    for (const read of [claudeReader, codexReader]) assert.equal(read(log), null)
    writeFileSync(log, 'null\n{"type":"result"\n{"type":"turn.completed"\n')
    for (const read of [claudeReader, codexReader]) assert.equal(read(log), null)
    writeFileSync(log, JSON.stringify(claude) + '\n' + JSON.stringify(codex) + '\ngarbage\n')
    assert.deepEqual(claudeReader(log), claude)
    assert.deepEqual(codexReader(log), { subtype: 'success', is_error: false, num_turns: 1, usage })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await test('provider adapter lookup accepts only explicit string keys and a caller-selected legacy default', async () => {
  const { providerDetails } = await import('../core/skills/native-runtime/launch-settings.mjs')
  for (const input of [undefined, null, 1, '', [], ['codex'], {}, 'constructor', '__proto__', 'other']) {
    assert.equal(providerDetails(input), undefined)
    assert.equal(providerDetails(input, 'claude'), providerDetails('claude'))
  }
  assert.equal(providerDetails('codex', 'claude'), providerDetails('codex'))
})

await test('adapter preserves distinct binary keys, login argv and install behavior', async () => {
  const { providerDetails } = await import('../core/skills/native-runtime/launch-settings.mjs')
  const { installChecks } = await import('../core/skills/native-runtime/codex-installs.mjs')
  const claude = providerDetails('claude')
  const codex = providerDetails('codex', 'claude')
  assert.equal(claude.binKey, 'claudeBin')
  assert.equal(codex.binKey, 'codexBin')
  assert.deepEqual(claude.loginStatusArgs, ['auth', 'status'])
  assert.deepEqual(codex.loginStatusArgs, ['login', 'status'])
  assert.equal(installChecks(claude.installLayout), undefined)
  assert.equal(codex.installLayout, 'codex-cli')
  const checks = installChecks(codex.installLayout)
  const root = mkdtempSync(join(tmpdir(), 'provider-install-'))
  try {
    assert.equal(checks.describe('codex', root, root), null)
    assert.deepEqual(checks.checkLaunch('codex', root, root), { ok: true, message: 'No Codex CLI found on PATH.' })
    const bin = join(root, 'codex')
    writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const message = `Codex in use: ${bin} (version unknown).`
    assert.equal(checks.describe(bin, root, root), message)
    assert.deepEqual(checks.checkLaunch(bin, root, root), { ok: true, message })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
