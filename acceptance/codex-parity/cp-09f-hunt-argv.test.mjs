// CP-09f acceptance (spec/contracts/codex-parity-cp-09.md, D129): the hunt builds its Codex argv with core's
// codexExecArgs, so core's is the one Codex argv builder. The hunt keeps its own spawner and orchestration,
// and its argv is unchanged (pinned by the cp-09a matrix).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const { codexExecArgs } = await import(pathToFileURL(resolve(ROOT, 'core/skills/native-runtime/codex-exec.mjs')))
const { nativeLeafArgs } = await import(pathToFileURL(resolve(ROOT, 'graphs/hunt/skills/bughunt/native-runner.mjs')))
const BASE = { sandbox: 'read-only', model: 'm', reasoningEffort: 'low', outputFile: 'out', schemaFile: 'schema' }
const order = args => args.filter(arg => arg === '--output-schema' || arg === '--output-last-message')

test('outputSchemaFirst puts --output-schema first; the default order is unchanged; a non-boolean is refused', () => {
  assert.deepEqual(order(codexExecArgs(BASE)), ['--output-last-message', '--output-schema'])
  assert.deepEqual(order(codexExecArgs({ ...BASE, outputSchemaFirst: false })), ['--output-last-message', '--output-schema'])
  const first = codexExecArgs({ ...BASE, outputSchemaFirst: true })
  assert.deepEqual(order(first), ['--output-schema', '--output-last-message'])
  assert.equal(first[first.indexOf('--output-schema') + 1], 'schema')
  assert.equal(first[first.indexOf('--output-last-message') + 1], 'out')
  assert.deepEqual([...first].sort(), [...codexExecArgs(BASE)].sort(), 'only the order changes')
  for (const bad of ['true', 1, null]) assert.throws(() => codexExecArgs({ ...BASE, outputSchemaFirst: bad }), /INVALID_CODEX_EXEC_INPUT/, String(bad))
})

test('every hunt leaf gets exactly today\'s argv, built by core', () => {
  const config = { model: 'gpt-x-main', subagentModel: 'gpt-x-sub', codex: { reasoningEffort: 'low' } }
  const paths = { schema: '/s.json', output: '/o.json' }
  const leaf = (sandbox, model) => ['exec', '--json', '--color', 'never', '--sandbox', sandbox, '--skip-git-repo-check',
    '-c', 'approval_policy="never"', '--model', model, '-c', 'model_reasoning_effort="low"',
    '--output-schema', '/s.json', '--output-last-message', '/o.json', '-']
  for (const role of ['impact-mapper', 'hunter', 'skeptic']) {
    assert.deepEqual(nativeLeafArgs(config, { agentType: role }, paths), leaf('read-only', 'gpt-x-sub'), role)
  }
  for (const role of ['reproducer', 'repairer', 'fix-verifier']) {
    assert.deepEqual(nativeLeafArgs(config, { agentType: role }, paths), leaf('workspace-write', 'gpt-x-sub'), role)
  }
  // The referee is the advisor role: the shipped codex advisor model, whatever the config's orchestrator (D140).
  assert.deepEqual(nativeLeafArgs(config, { agentType: 'advisor' }, paths), leaf('read-only', 'gpt-6.3-astra'))
  // The runner step runs evidence.mjs on the host; it is never a Codex launch.
  for (const role of ['runner', 'not-a-role']) assert.throws(() => nativeLeafArgs(config, { agentType: role, model: 'x' }, paths), /Unsupported hunt node/, role)
})

test('the hunt has no Codex argv builder of its own', () => {
  const source = readFileSync(join(ROOT, 'graphs/hunt/skills/bughunt/native-runner.mjs'), 'utf8')
  assert.match(source, /\bcodexExecArgs\(/)
  assert.doesNotMatch(source, /['"]--color['"]|['"]--skip-git-repo-check['"]|['"]exec['"],\s*['"]--json['"]/)
})
