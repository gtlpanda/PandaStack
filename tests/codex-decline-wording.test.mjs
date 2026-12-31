// Which Codex error messages are read as a decline, and which look-alikes are not.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeclineMessage, readCodexResult } from '../core/skills/native-runtime/codex-result.mjs'
import { classifyOutcome } from '../core/skills/native-runtime/limits.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const CLI = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))
const SENTENCES = [
  'This content was flagged for possible cybersecurity risk.',
  'This request has been flagged for possible cybersecurity risk.',
  'This content was flagged for possible biological risk.',
  'This request has been flagged for possible biological risk.',
  "Invalid prompt: we've limited access to this content for safety reasons.",
]
const lines = events => `${events.map(event => JSON.stringify(event)).join('\n')}\n`
const completed = { type: 'turn.completed', usage: {} }

function withFolder(fn) {
  const root = mkdtempSync(join(tmpdir(), 'decline-wording-'))
  try { return fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const read = events => withFolder(root => {
  writeFileSync(join(root, 'log'), lines(events))
  return readCodexResult(join(root, 'log'))
})

for (const sentence of SENTENCES) {
  await test(`a decline: ${sentence}`, () => {
    const message = `${sentence} If this seems wrong, try again.`
    for (const [type, event] of [['error', { type: 'error', message }], ['turn.failed', { type: 'turn.failed', error: { message } }]]) {
      const result = read([{ type: 'thread.started' }, event, completed])
      assert.deepEqual(result.providerRefusal, { kind: 'provider_refusal', retryable: false, event: type, line: 2 })
      assert.equal(result.is_error, true, 'a later completion must not hide it')
      assert.deepEqual([classifyOutcome({ result }).kind, classifyOutcome({ result }).retryable], ['provider_refusal', false])
    }
  })

  await test(`not a decline when a test or an answer quotes: ${sentence}`, () => {
    const quoted = [
      { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', aggregated_output: sentence, exit_code: 1 } },
      { type: 'item.completed', item: { type: 'command_execution', command: `echo '${sentence}'`, aggregated_output: lines([{ type: 'error', message: sentence }]) } },
      { type: 'item.completed', item: { type: 'agent_message', text: sentence } },
      { type: 'item.completed', message: sentence, error: { message: sentence } },
      { type: 'error', error: { message: sentence } }, // the message is in the other event's place
      { type: 'turn.failed', message: sentence },
    ]
    for (const event of quoted) {
      const result = read([event, completed])
      assert.deepEqual([result.providerRefusal, result.subtype], [undefined, 'success'], JSON.stringify(event))
    }
    // An error that reports a failing test, with the words inside it.
    for (const message of [`AssertionError: expected '${sentence}'`, `"${sentence}"`, ` ${sentence}`, `\n${sentence}`, `> ${sentence}`]) {
      const result = read([{ type: 'turn.failed', error: { message } }])
      assert.deepEqual([result.providerRefusal, result.is_error], [undefined, true], message)
    }
  })
}

await test('a sentence that is close to one of them is an ordinary error', () => {
  for (const message of [
    'this request has been flagged for possible cybersecurity risk.', 'This request has been flagged for possible cybersecurity risk',
    'This request has been flagged for possible cybersecurity risks.', 'This request has been flagged for possible cybersecurity risk-taking.',
    'This request was flagged for possible cybersecurity risk.', 'This content has been flagged for possible biological risk.',
    'This request has been flagged for possible  biological risk.', 'This content was flagged for possible legal risk.',
    'This content was flagged for possible biological and cybersecurity risk.', 'This content was flagged.', '',
    'Invalid prompt: the input is too long.', "Invalid prompt: we've limited access to this content for billing reasons.",
    "Invalid prompt: we've limited access to this model for safety reasons.", "We've limited access to this content for safety reasons.",
  ]) {
    assert.equal(isDeclineMessage(message), false, message)
    assert.equal(read([{ type: 'error', message }]).providerRefusal, undefined, message)
  }
  for (const message of [undefined, null, 0, 1, true, {}, [], [SENTENCES[1]], { startsWith: () => true }]) assert.equal(isDeclineMessage(message), false)
})

await test('the provider report counts every wording as declined', () => withFolder(root => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  assert.equal(spawnSync('git', ['init', '-q', '--template=', root], { env }).status, 0)
  const run = join(root, '.git/bughunt/sample/native/hunt-123')
  mkdirSync(run, { recursive: true })
  const messages = [...SENTENCES, `AssertionError: expected '${SENTENCES[1]}'`]
  messages.forEach((message, index) => writeFileSync(join(run, `00${index + 1}-skeptic.jsonl`), lines([{ type: 'turn.failed', error: { message } }])))
  const leaves = SENTENCES.map((_, index) => ({ id: `00${index + 1}-skeptic`, role: 'skeptic', label: 'verify', state: 'blocked' }))
  writeFileSync(join(run, 'status.json'), JSON.stringify({ version: 1, state: 'blocked', run: { id: 'hunt-123', head: 'a'.repeat(40) }, leaves }))
  const { stdout, stderr } = spawnSync(process.execPath, [CLI, 'provider-report', '--json'], { cwd: root, env, encoding: 'utf8', timeout: 15_000 })
  assert.deepEqual(JSON.parse(stdout), [{ provider: 'codex', step: 'skeptic', completed: 0, declined: SENTENCES.length, ended: 1, unknown: 0 }], stderr)
}))
