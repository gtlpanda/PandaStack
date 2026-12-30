// A step killed from outside the replay (out of memory, for example) has no known answer, also when its log holds an
// earlier error Codex recovered from.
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

const STARTED = { type: 'thread.started' }
const OVERLOADED = { type: 'error', message: 'Reconnecting... 1/5 (the server is overloaded)' }
const WORKING = { type: 'item.completed', item: { type: 'command_execution', command: 'git diff' } }

// A Codex that logs these events and is then killed, before its turn ends and without a last message.
const killedAfter = events => `#!/usr/bin/env node
import { writeSync } from 'node:fs'
writeSync(1, ${JSON.stringify(events.map(event => `${JSON.stringify(event)}\n`).join(''))})
process.kill(process.pid, 'SIGKILL')
`

await test('a step killed from outside is unknown, also when it had recovered from an error', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-killed-')))
  const at = name => join(root, name)
  const fields = { written: 'boolean', test_file: 'string', how_it_fails: 'string', reason: 'string' }
  const outcomeOf = async (name, events) => {
    const bin = at(`${name}.mjs`)
    writeFileSync(bin, killedAfter(events), { mode: 0o700 })
    const provider = replayProvider({ provider: 'codex', model: 'm', effort: 'high' },
      { env: { AUTOBUILD_CODEX_BIN: bin }, config: { codex: {} } })
    const sent = await provider.send(['exec', '--output-schema', at('schema.json'), '--output-last-message', at(`${name}.answer`), '-'],
      { cwd: root, env: process.env, input: '', logFile: at(`${name}.jsonl`), timeoutMs: 30_000, stopped: () => false })
    return provider.read(sent)
  }
  try {
    writeFileSync(at('schema.json'), JSON.stringify({ type: 'object', additionalProperties: false, required: Object.keys(fields),
      properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])) }))

    // Without the earlier error the same kill is unknown, and the step's command shows that the script ran.
    const plain = await outcomeOf('plain', [STARTED, WORKING])
    assert.deepEqual([plain.outcome, plain.commands], ['unknown', ['git diff']])

    const recovered = await outcomeOf('recovered', [STARTED, OVERLOADED, WORKING])
    assert.deepEqual(recovered.commands, ['git diff'])
    assert.equal(recovered.outcome, 'unknown', 'a step killed after it had recovered from an error must be unknown, '
      + `so that its item stays held; got ${recovered.outcome} (${recovered.reason})`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
