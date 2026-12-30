// A model name the account cannot use would end every later step too. Claude's own message for it must end the replay with
// a reason, as Codex's code does, and not be read as an unknown answer, which holds the item.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { replayProvider } from '../scripts/evals/hunt-replay-providers.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest

const MODEL = 'claude-nope-1'
const claudeFailed = result => [{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', is_error: true, result }]
const codexFailed = message => [{ type: 'thread.started' }, { type: 'turn.failed', error: { message } }]

await test('a model the account cannot use ends the replay, for Claude as for Codex', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-model-')))
  const log = join(root, 'log'), output = join(root, 'output')
  const fields = { written: 'boolean', test_file: 'string', how_it_fails: 'string', reason: 'string' }
  const schema = { type: 'object', additionalProperties: false, required: Object.keys(fields),
    properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])) }
  // The step ended with exit code 1 and wrote no answer.
  const read = (provider, events) => {
    writeFileSync(log, events.map(event => `${JSON.stringify(event)}\n`).join(''))
    return replayProvider({ provider, model: MODEL, effort: 'high' }, { env: {}, config: { codex: {} } }).read({ exit: 1, log, output, schema })
  }
  try {
    const codex = read('codex', codexFailed(
      `{"type":"error","status":400,"error":{"message":"The ${MODEL} model is not supported","code":"model_not_found"}}`))
    assert.equal(codex.outcome, 'ended')
    assert.ok(codex.reason)
    // An error that nobody can explain may be a decline, so it stays unknown.
    assert.equal(read('claude', claudeFailed('something else')).outcome, 'unknown')
    assert.equal(read('claude', claudeFailed("I can't help. There's an issue with the selected model (x).")).outcome, 'unknown')

    const claude = read('claude', claudeFailed(
      `There's an issue with the selected model (${MODEL}). It may not exist or you may not have access to it. Run --model to pick a different model.`))
    assert.equal(claude.outcome, 'ended',
      `a model Claude cannot use must end the replay, not hold the item; got ${claude.outcome}`)
    assert.ok(claude.reason, 'a model Claude cannot use must give the reason that stops the later steps')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
