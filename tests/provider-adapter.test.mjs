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
  const { providerAdapter } = await load()
  const root = mkdtempSync(join(tmpdir(), 'provider-adapter-'))
  try {
    const log = join(root, 'events.jsonl')
    const claude = { type: 'result', subtype: 'success', num_turns: 4, total_cost_usd: 0.25 }
    const usage = { input_tokens: 9, output_tokens: 3 }
    const codex = { type: 'turn.completed', usage }
    const claudeReader = providerAdapter('claude').readResult
    const codexReader = providerAdapter('codex').readResult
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
  const { providerAdapter } = await load()
  for (const input of [undefined, null, 1, '', [], ['codex'], {}, 'constructor', '__proto__', 'other']) {
    assert.equal(providerAdapter(input), undefined)
    assert.equal(providerAdapter(input, 'claude'), providerAdapter('claude'))
  }
  assert.equal(providerAdapter('codex', 'claude'), providerAdapter('codex'))
})
