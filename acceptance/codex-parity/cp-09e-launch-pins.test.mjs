// CP-09e acceptance, part 1 (spec/contracts/codex-parity-cp-09.md): what /build-app's Codex sessions receive
// today. /build-app reaches Codex through autobuild's runCodex, so moving autobuild onto core's launcher moves
// these launches too, and the cp-09a matrix does not cover them. Pinned before the move, unchanged by it.
// Wiring proof with the cp-09a recording codex; no real provider, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const { codexRunConfig, runSliceSession, runProbeSession, sliceRules } = await import(pathToFileURL(resolve(ROOT, 'graphs/build/skills/build-app/driver/codex-session.mjs')))
const RECORDER = join(ROOT, 'acceptance/codex-parity/cp-09a-recording-codex.mjs')

// The env the recorder reads, set for one launch and restored after it.
async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
  Object.assign(process.env, vars)
  try { return await fn() } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

// One /build-app launch against the recording codex, which fails it at once (CP09_FAIL_ROLE) so nothing
// else runs. Models, effort and concurrency are fixed here, not read from this machine.
async function launch(role, start) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'cp09e-'))
  const config = codexRunConfig(repo, { bin: RECORDER, sessionTimeoutMs: 60_000, env: {} })
  Object.assign(config, { model: 'gpt-x-main', subagentModel: 'gpt-x-sub', probeModel: 'gpt-x-probe', maxConcurrentSubagents: 3 })
  config.codex = { ...config.codex, reasoningEffort: 'low' }
  const record = join(repo, 'record.jsonl'), pidFile = join(repo, 'session.pid'), logFile = join(repo, `${role}.jsonl`)
  const code = await withEnv({ CP09_RECORD: record, CP09_FAIL_ROLE: role, CP09_PIDFILE: pidFile, CODEX_THREAD_ID: 'parent-thread', PANDASTACK_PROVIDER: 'claude' },
    () => start({ config, logFile, pidFile, repo }))
  const [got] = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { code, got, repo }
}
const shape = args => args.map(arg => isAbsolute(arg) ? '<path>' : arg)
const SESSION = (sandbox, model, effort) => ['exec', '--json', '--color', 'never', '--sandbox', sandbox, '-c', 'approval_policy="never"',
  '--model', model, '-c', `model_reasoning_effort="${effort}"`, '-c', 'agents.default_subagent_model="gpt-x-sub"',
  '-c', 'agents.max_concurrent_threads_per_session=3']

test('a /build-app slice session gets today\'s exact command line, prompt and env, and is tracked before its prompt', async () => {
  const rules = sliceRules({ sliceId: 'S1', frozen: ['tests/a.test.mjs'] })
  const { code, got, repo } = await launch('builder', ({ config, logFile, pidFile }) =>
    runSliceSession({ config, prompt: 'SLICE PROMPT', rules, logFile, reportFile: join(logFile, '..', 'report.json'), pidFile }))
  assert.equal(code, 1, 'the recorder failed the session')
  // No --ignore-user-config: it stops user hooks, and the Codex review gate is one (D128 decision 3).
  assert.deepEqual(shape(got.args), [...SESSION('workspace-write', 'gpt-x-main', 'low'), '--output-last-message', '<path>', '--output-schema', '<path>', '-'])
  assert.equal(got.args[got.args.indexOf('--output-last-message') + 1], join(repo, 'report.json'))
  assert.equal(got.args[got.args.indexOf('--output-schema') + 1], join(repo, 'builder.jsonl.schema.json'))
  assert.equal(got.input, `SLICE PROMPT\n\n\n\n${rules}\n`, 'the prompt, then the slice rules in place of autobuild\'s')
  assert.deepEqual(got.env, { AUTOBUILD_BACKEND: 'codex', AUTOBUILD_ROLE: 'builder', AUTOBUILD_ACTIVE: '1', PANDASTACK_PROVIDER: 'codex' })
  assert.equal(got.threadId, false, 'never the parent\'s CODEX_THREAD_ID')
  assert.equal(got.tracked, true, 'the driver\'s pid file named this session before the prompt was written')
})

test('a /build-app probe gets today\'s exact command line and prompt, read-only, with the probe model', async () => {
  const { code, got, repo } = await launch('probe', ({ config, logFile, pidFile }) => runProbeSession({ config, logFile, pidFile }))
  assert.equal(code, 1)
  assert.deepEqual(shape(got.args), [...SESSION('read-only', 'gpt-x-probe', 'high'), '--output-last-message', '<path>', '-'])
  assert.equal(got.args[got.args.indexOf('--output-last-message') + 1], join(repo, 'probe.jsonl.last'))
  assert.equal(got.input, 'Reply OK.\n\n\n\nDo not use tools. Reply OK.\n')
  assert.deepEqual(got.env, { AUTOBUILD_BACKEND: 'codex', AUTOBUILD_ROLE: 'probe', AUTOBUILD_ACTIVE: '1', PANDASTACK_PROVIDER: 'codex' })
  assert.equal(got.threadId, false)
  assert.equal(got.tracked, true)
})
