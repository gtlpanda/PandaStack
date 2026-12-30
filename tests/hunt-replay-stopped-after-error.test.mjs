// A step the host stopped or timed out has no known answer, also when its log holds an earlier error Codex recovered from.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { replayProvider } from '../scripts/evals/hunt-replay-providers.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
// What runNativeProcess returns for a step it ended itself.
const STOPPED = 130, TIMED_OUT = 124

await test('a step ended by the host is unknown, whatever error its log holds from before', () => {
  const root = mkdtempSync(join(tmpdir(), 'hunt-replay-stopped-')), log = join(root, 'log'), output = join(root, 'output')
  const fields = { written: 'boolean', test_file: 'string', how_it_fails: 'string', reason: 'string' }
  const schema = { type: 'object', additionalProperties: false, required: Object.keys(fields),
    properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])) }
  const provider = replayProvider({ provider: 'codex', model: 'm', effort: 'high' }, { config: { codex: {} } })
  const read = (lines, exit) => {
    writeFileSync(log, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
    return provider.read({ exit, log, output, schema })
  }
  try {
    // The step was ended before it gave its last message.
    writeFileSync(output, '')
    const started = { type: 'thread.started' }
    const overloaded = { type: 'error', message: 'Reconnecting... 1/5 (the server is overloaded)' }
    const working = { type: 'item.completed', item: { type: 'command_execution', command: 'git diff' } }

    const turnFailed = { type: 'turn.failed', error: { message: overloaded.message } }

    // The same error does end a step whose turn failed, and a stopped step without it is unknown.
    const failed = read([started, overloaded, turnFailed], 1)
    assert.equal(failed.outcome, 'ended')
    assert.match(failed.reason, /^transient: /)
    assert.equal(read([started, working], STOPPED).outcome, 'unknown')
    assert.equal(read([started, working], TIMED_OUT).outcome, 'unknown')

    const outcomes = [STOPPED, TIMED_OUT].map(exit => read([started, overloaded, working], exit).outcome)
    assert.deepEqual(outcomes, ['unknown', 'unknown'], 'BUGHUNT-F14 a step that was stopped (130) or timed out (124) after a recovered '
      + `error must be unknown, so that its item stays held; got ${outcomes.join(' and ')}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
