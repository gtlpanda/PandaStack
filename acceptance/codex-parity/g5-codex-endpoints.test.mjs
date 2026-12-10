// G5.2a (D138, spec/contracts/g5-codex-endpoints.md): named Codex endpoints. agent-config's optional
// `codex.endpoints` defines them; a graph-host run names one (`codexEndpoint`); its leaves then take that endpoint's
// roles and the selection provider `codex@<name>:<digest>`, which the runtime binds into every checkpoint, and Codex
// gets `-c model_provider=…` overrides for it. Without an endpoint every argv, selection and binding is unchanged.
// The real-Codex observation (no credential sent, the leaf answered by the fake server) is
// docs/evidence/codex-endpoint-probe-2026-12-09.md, made with scripts/codex-endpoint-probe.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, completion, fixture, pass, review } from '../native-runtime/nr-02-runtime-support.mjs'

const load = rel => import(pathToFileURL(resolve(ROOT, rel)).href)
const configApi = () => load('scripts/agent-config.mjs')
const execApi = () => load('core/skills/native-runtime/codex-exec.mjs')
const endpointsApi = () => load('core/skills/native-runtime/codex-endpoints.mjs')
const selectionApi = () => load('core/skills/native-runtime/codex-selection.mjs')
const providerApi = () => load('core/skills/native-runtime/codex-provider.mjs')
const coded = code => error => error?.code === code

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'g5-endpoints-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const LOCAL = 'http://127.0.0.1:11434/v1'
const endpoint = (baseUrl = LOCAL, tag = 'local') => ({ baseUrl, orchestrator: { model: `${tag}-orchestrator` },
  advisor: { model: `${tag}-advisor`, effort: 'high' }, subagents: { model: `${tag}-subagent`, effort: 'medium' },
  probe: { model: `${tag}-probe` }, agentOverrides: { checker: { model: `${tag}-checker` } } })
// The shipped config plus endpoints `local` and `other`.
async function testConfig(patch = c => c) {
  const config = (await configApi()).readAgentConfig()
  config.codex.endpoints = { local: endpoint(), other: endpoint('https://models.example.com/v1', 'other') }
  patch(config)
  return config
}
const context = agentType => ({ workflowId: 'harness-repair', workflowPath: ['harness-repair'], agentType, label: agentType,
  phase: 'Review', requestedModel: 'sonnet', requestedEffort: 'high' })

test('config: endpoints are optional; a name, a base URL and every role are checked; the shipped config has none', async () => {
  const { readAgentConfig, validateAgentConfig, endpointUrlOk } = await configApi()
  assert.equal(readAgentConfig().codex.endpoints, undefined)
  validateAgentConfig(await testConfig())
  const edit = async (patch, pattern) => {
    const config = await testConfig(patch)
    assert.throws(() => validateAgentConfig(config), pattern)
  }
  for (const name of ['Local', '1local', 'lo_cal', 'a'.repeat(33), '']) {
    await edit(c => { c.codex.endpoints[name] = endpoint() }, /invalid codex endpoint name/)
  }
  await edit(c => { c.codex.endpoints = null }, /codex\.endpoints must be an object/)
  await edit(c => { c.codex.endpoints = [] }, /codex\.endpoints must be an object/)
  await edit(c => { c.codex.endpoints.local.keyEnv = 'LOCAL_KEY' }, /codex\.endpoints\.local: expected an object with keys baseUrl/)
  await edit(c => { delete c.codex.endpoints.local.probe }, /codex\.endpoints\.local\.probe/)
  await edit(c => { c.codex.endpoints.local.probe.effort = 'high' }, /codex\.endpoints\.local\.probe: expected an object with keys model/)
  await edit(c => { c.codex.endpoints.local.subagents.model = 'claude-sonnet-4-5' }, /codex\.endpoints\.local subagents model must be a Codex model id/)
  await edit(c => { c.codex.endpoints.local.agentOverrides = null }, /codex\.endpoints\.local\.agentOverrides must be an object/)
  await edit(c => { c.codex.endpoints.local.baseUrl = 'http://10.0.0.1/v1' }, /codex\.endpoints\.local\.baseUrl must be https/)
  // configure-agents checks an endpoint's override names against the real agents, as it does the block's.
  const { renderAgentConfig } = await load('scripts/configure-agents.mjs')
  renderAgentConfig(ROOT, await testConfig())
  const typo = await testConfig(c => { c.codex.endpoints.local.agentOverrides.chekcer = { model: 'local-typo' } })
  assert.throws(() => renderAgentConfig(ROOT, typo), /unknown agent override: chekcer/)
  // The codex block's role errors are unchanged by the shared validator (its key-list message now names endpoints too).
  await edit(c => { delete c.codex.agentOverrides }, /codex\.agentOverrides must be an object/)
  await edit(c => { c.codex.subagents.model = 'opus' }, /codex subagents model must be a Codex model id/)

  // An origin with no path is written without the slash URL would add (hunt F1): Codex then calls <origin>/responses.
  for (const url of ['https://openrouter.ai/api/v1', LOCAL, 'http://localhost:1234/v1', 'http://[::1]:8080/v1', 'https://example.com:8443/openai/v1',
    'http://127.0.0.1:8080', 'https://gateway.example.com']) {
    assert.equal(endpointUrlOk(url), true, url)
  }
  for (const url of ['http://10.0.0.1/v1', 'http://192.168.1.5:11434/v1', 'http://127.0.0.2/v1', 'http://0.0.0.0/v1', 'http://127.1/v1',
    'http://[::ffff:127.0.0.1]/v1', 'http://127.0.0.1@evil.example/v1', 'http://localhost.evil.example/v1', 'http://LOCALHOST/v1',
    'https://user:pw@example.com/v1', 'https://example.com/v1?x=1', 'https://example.com/v1?', 'https://example.com/v1#f',
    'https://example.com/v1/', 'https://example.com/', 'http://127.0.0.1:8080/', 'https://example.com:443', 'HTTPS://example.com', 'HTTPS://example.com/v1', 'https://example.com/v1"x', 'https://example.com/v\n1',
    'https://example.com/v1\\x', ' https://example.com/v1', 'ftp://example.com/v1', 'file:///etc/passwd', 'http://127.0.0.1.nip.io/v1',
    'http://2130706433/v1', 'http://0x7f000001/v1', 'http://localhost./v1', 'http://[0:0:0:0:0:0:0:1]/v1', 'https://example.com:443/v1',
    'https://h"x/v1', null, 1, {}]) {
    assert.equal(endpointUrlOk(url), false, JSON.stringify(url))
  }
})

test('argv: unchanged without an endpoint; with one, exactly the provider overrides after the effort; a bad endpoint rejects', async () => {
  const { codexExecArgs, endpointProviderArgs } = await execApi()
  const base = { sandbox: 'read-only', model: 'm-1', reasoningEffort: 'high' }
  const plain = ['exec', '--json', '--color', 'never', '--sandbox', 'read-only', '--ignore-user-config', '-c', 'approval_policy="never"',
    '--model', 'm-1', '-c', 'model_reasoning_effort="high"', '-']
  assert.deepEqual(codexExecArgs(base), plain)
  const overrides = ['-c', 'model_provider="pandastack-local"', '-c', 'model_providers.pandastack-local.name="pandastack-local"',
    '-c', `model_providers.pandastack-local.base_url="${LOCAL}"`, '-c', 'model_providers.pandastack-local.wire_api="responses"',
    '-c', 'model_providers.pandastack-local.requires_openai_auth=false']
  assert.deepEqual(endpointProviderArgs({ name: 'local', baseUrl: LOCAL }), overrides)
  assert.deepEqual(codexExecArgs({ ...base, endpoint: { name: 'local', baseUrl: LOCAL } }), [...plain.slice(0, -1), ...overrides, '-'])
  const full = { sandbox: 'workspace-write', model: 'm-1', reasoningEffort: 'high', networkAccess: true, subagentModel: 'm-2',
    maxConcurrentSubagents: 2, skipGitRepoCheck: true, outputFile: '/o.json', schemaFile: '/s.json' }
  const fullArgs = codexExecArgs(full)
  const at = fullArgs.indexOf('-c', fullArgs.indexOf('--model') + 2) + 2
  assert.deepEqual(codexExecArgs({ ...full, endpoint: { name: 'local', baseUrl: LOCAL } }), [...fullArgs.slice(0, at), ...overrides, ...fullArgs.slice(at)])
  for (const bad of [null, [], 'local', { name: 'local' }, { name: 'Local', baseUrl: LOCAL }, { name: 'local', baseUrl: 'http://10.0.0.1/v1' },
    { name: 'local', baseUrl: LOCAL, keyEnv: 'K' }]) {
    assert.throws(() => codexExecArgs({ ...base, endpoint: bad }), coded('INVALID_CODEX_EXEC_INPUT'), JSON.stringify(bad))
  }
})

test('provider id: codex@<name>:<digest of the overrides>, which moves with the base URL; lookups refuse unknown or changed endpoints', async () => {
  const { codexEndpoint, codexEndpointForProvider } = await endpointsApi()
  const { endpointProviderArgs } = await execApi()
  const config = await testConfig()
  const local = codexEndpoint(config, 'local')
  const digest = createHash('sha256').update(JSON.stringify(endpointProviderArgs({ name: 'local', baseUrl: LOCAL }))).digest('hex').slice(0, 12)
  assert.deepEqual({ ...local }, { name: 'local', baseUrl: LOCAL, provider: `codex@local:${digest}` })
  assert.ok(Object.isFrozen(local))
  assert.equal(codexEndpoint(await testConfig(c => { c.codex.endpoints.local.subagents.model = 'changed' }), 'local').provider, local.provider,
    'models are bound by the selection itself, not the provider id')
  const moved = await testConfig(c => { c.codex.endpoints.local.baseUrl = 'http://127.0.0.1:11435/v1' })
  assert.notEqual(codexEndpoint(moved, 'local').provider, local.provider)
  for (const name of ['ghost', '__proto__', 'constructor', 'toString', 'Local', 0, undefined]) assert.throws(() => codexEndpoint(config, name), coded('ENDPOINT_UNKNOWN'))
  const shipped = (await configApi()).readAgentConfig()
  assert.throws(() => codexEndpoint(shipped, 'local'), coded('ENDPOINT_UNKNOWN'))

  assert.deepEqual(codexEndpointForProvider(config, local.provider), local)
  assert.throws(() => codexEndpointForProvider(moved, local.provider), coded('ENDPOINT_CHANGED'))
  for (const provider of ['codex', 'codex@local', `codex@local:${'z'.repeat(12)}`, `codex@ghost:${digest}`, ` ${local.provider}`, null]) {
    assert.throws(() => codexEndpointForProvider(config, provider), coded('ENDPOINT_UNKNOWN'), String(provider))
  }
})

test('selection: an endpoint run takes that endpoint roles and provider; without one nothing changes; an unknown one throws first', async () => {
  const { createCodexResolveLeaf } = await selectionApi()
  const { codexEndpoint } = await endpointsApi()
  const config = await testConfig()
  const provider = codexEndpoint(config, 'local').provider
  const on = createCodexResolveLeaf(config, 'local')
  assert.deepEqual(on(context('advisor')).selection, { provider, model: 'local-advisor', effort: 'high' })
  assert.deepEqual(on(context('reviewer')).selection, { provider, model: 'local-subagent', effort: 'medium' })
  assert.deepEqual(on(context('checker')).selection, { provider, model: 'local-checker', effort: 'medium' })
  const off = createCodexResolveLeaf(config)
  assert.deepEqual(off(context('reviewer')).selection, { provider: 'codex', model: config.codex.subagents.model, effort: config.codex.subagents.effort })
  assert.deepEqual(off(context('checker')).selection.model, config.codex.agentOverrides.checker.model)
  // Resolved at creation: an unknown endpoint, or a map index passed as one, throws before any leaf.
  assert.throws(() => createCodexResolveLeaf(config, 'ghost'), coded('ENDPOINT_UNKNOWN'))
  assert.throws(() => createCodexResolveLeaf(config, 0), coded('ENDPOINT_UNKNOWN'))
  const { codexRole } = await configApi()
  assert.throws(() => codexRole(config, 'reviewer', 'ghost'), /codexRole: no codex endpoint named ghost/)
})

// A fake `codex`: records its argv, answers the strict leaf schema with {"verdict":"PASS"}.
function stubCodex(dir) {
  const bin = join(dir, 'codex')
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(join(dir, 'argv.jsonl'))}, JSON.stringify(argv) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => {
  fs.writeFileSync(argv[argv.indexOf('--output-last-message') + 1], '{"verdict":"PASS"}')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
})
`)
  chmodSync(bin, 0o755)
  return bin
}
const argvs = dir => existsSync(join(dir, 'argv.jsonl')) ? readFileSync(join(dir, 'argv.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const contains = (list, part) => list.some((_, i) => part.every((value, j) => list[i + j] === value))

test('provider: an endpoint leaf runs codex with its overrides and a receipt naming it; a provider id the config lacks rejects with no spawn', async t => {
  const { createCodexProvider } = await providerApi()
  const { createCodexResolveLeaf } = await selectionApi()
  const { endpointProviderArgs } = await execApi()
  const { encodeOutputContract } = await load('core/skills/native-runtime/schema.mjs')
  const dir = tempDir(t)
  mkdirSync(join(dir, 'cwd'))
  const config = await testConfig()
  const make = agentConfig => createCodexProvider({ codexBin: stubCodex(dir), cwd: join(dir, 'cwd'), env: { PATH: '/usr/bin:/bin' },
    runDir: join(dir, 'run'), skipGitRepoCheck: true, agentConfig })
  const schema = { type: 'object', properties: { verdict: { type: 'string', enum: ['PASS', 'FAIL'] } }, required: ['verdict'] }
  let n = 0
  const request = chosen => ({ callId: 'nr-' + String(++n).padStart(64, '0'), ...context('reviewer'), invocationId: 'inv', prompt: 'p',
    ...chosen, schema, wireSchema: encodeOutputContract(schema).wireSchema, deadlineMs: Date.now() + 30000, signal: new AbortController().signal })

  const onLocal = createCodexResolveLeaf(config, 'local')(context('reviewer'))
  const returned = await make(config).runLeaf(request(onLocal))
  assert.equal(returned.outcome, 'returned', JSON.stringify(returned))
  assert.deepEqual(returned.wire, { json: '{"verdict":"PASS"}' })
  assert.equal(returned.receipt.provider, onLocal.selection.provider)
  const [first] = argvs(dir)
  assert.ok(contains(first, endpointProviderArgs({ name: 'local', baseUrl: LOCAL })), first.join(' '))
  assert.ok(contains(first, ['--model', 'local-subagent']) && first.includes('--ignore-user-config'))

  const plain = await make(config).runLeaf(request(createCodexResolveLeaf(config)(context('reviewer'))))
  assert.equal(plain.receipt.provider, 'codex')
  assert.ok(!argvs(dir)[1].some(arg => arg.startsWith('model_provider')), 'a plain leaf names no provider')

  // Unknown, and changed since the resolver chose it: both reject before any file or process.
  const moved = await testConfig(c => { c.codex.endpoints.local.baseUrl = 'http://127.0.0.1:11435/v1' })
  for (const [selection, agentConfig] of [[{ ...onLocal.selection, provider: `codex@ghost:${'0'.repeat(12)}` }, config], [onLocal.selection, moved]]) {
    await assert.rejects(make(agentConfig).runLeaf(request({ ...onLocal, selection })), coded('INVALID_RUNTIME_INPUT'))
  }
  assert.equal(argvs(dir).length, 2, 'no spawn for a rejected request')
  assert.throws(() => createCodexProvider({ codexBin: stubCodex(dir), cwd: dir, env: {}, runDir: join(dir, 'r'), agentConfig: 'x' }), coded('INVALID_RUNTIME_INPUT'))
})

test('resume: a run paused on an endpoint resumes on it, and is refused (CONFLICT, nothing sent) on none, another or a moved one', async t => {
  const { createFileCheckpointStore } = await load('core/skills/native-runtime/checkpoint-store.mjs')
  const { createCodexResolveLeaf } = await selectionApi()
  const dir = join(tempDir(t), 'checkpoints')
  const config = await testConfig()
  const moved = await testConfig(c => { c.codex.endpoints.local.baseUrl = 'http://127.0.0.1:11435/v1' })
  const calls = []
  let limited = true
  const provider = { async runLeaf(req) {
    calls.push(req.agentType)
    if (req.agentType === 'reviewer' && limited) return { outcome: 'failed', code: 'USAGE_LIMIT', usage: null, receipt: { ...req.selection, invocationId: 'f' } }
    return completion(req, req.agentType === 'checker' ? pass() : review())
  } }
  const states = () => readdirSync(dir).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8')).state).sort()
  const attempt = async resolveLeaf => {
    const store = await createFileCheckpointStore({ dir })
    t.after(() => store.close())
    const f = await fixture(t, { checkpoints: store, provider, cap: 1, resolveLeaf })
    try { return await f.runtime.run('harness-repair', { repo: '/inert/project' }, { invocationId: 'g5-endpoint' }) }
    finally { await f.runtime.close(); await store.close() }
  }
  await assert.rejects(attempt(createCodexResolveLeaf(config, 'local')), coded('CONTROL_PAUSED'))
  assert.deepEqual(calls, ['checker', 'reviewer'])
  assert.deepEqual(states(), ['deferred', 'returned'])
  limited = false
  for (const resolveLeaf of [createCodexResolveLeaf(config), createCodexResolveLeaf(config, 'other'), createCodexResolveLeaf(moved, 'local')]) {
    calls.length = 0
    await assert.rejects(attempt(resolveLeaf), coded('CONFLICT'))
    assert.deepEqual(calls, [], 'nothing is sent under another endpoint')
    assert.deepEqual(states(), ['deferred', 'returned'], 'and no row changes')
  }
  const done = await attempt(createCodexResolveLeaf(config, 'local'))
  assert.equal(done.status, 'done')
  assert.equal(calls[0], 'reviewer')
  assert.ok(!calls.includes('checker'))
})

test('graph host (library): codexEndpoint is optional; malformed is exit 1, undefined in the config exit 2 before the run directory', async t => {
  const { runGraphHost } = await load('core/skills/native-runtime/graph-host.mjs')
  const dir = tempDir(t)
  let called = 0
  const provider = { async runLeaf() { called++; throw new Error('not reached') } }
  const options = codexEndpoint => ({ installationRoot: ROOT, workflowId: 'harness-repair', offeringId: 'dev', invocationId: 'inv-ep',
    args: { repo: join(dir, 'repo') }, runDir: join(dir, 'run'), provider, timeoutMs: 30000, maxConcurrentSubagents: 1, codexEndpoint })
  for (const bad of ['Local', '', 7, null, undefined, 'a'.repeat(33)]) {
    assert.deepEqual(await runGraphHost(options(bad)), { exitCode: 1, error: 'INVALID_HOST_INPUT' }, String(bad))
  }
  assert.deepEqual(await runGraphHost(options('ghost')), { exitCode: 2, error: 'ENDPOINT_UNKNOWN' })
  assert.equal(existsSync(join(dir, 'run')), false)
  assert.equal(called, 0)
})

// The CLI end to end in a copy of this tree whose agent-config.json defines `local`: the args-file key reaches the
// leaf argv and the checkpoint binding, and a second process under no endpoint or a moved URL is refused.
test('graph host (CLI): an endpoint run sends its overrides and binds its provider; a rerun on none or a moved URL is CONFLICT', async t => {
  const dir = tempDir(t)
  const tree = join(dir, 'tree')
  for (const part of ['core', 'scripts', 'graphs', 'spec', 'agent-config.json']) cpSync(join(ROOT, part), join(tree, part), { recursive: true })
  const writeConfig = baseUrl => {
    const config = JSON.parse(readFileSync(join(ROOT, 'agent-config.json'), 'utf8'))
    config.codex.endpoints = { local: endpoint(baseUrl) }
    writeFileSync(join(tree, 'agent-config.json'), JSON.stringify(config, null, 2))
  }
  writeConfig(LOCAL)
  const codex = join(dir, 'codex')
  writeFileSync(codex, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'argv.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } }) + '\\n')
  process.exit(1)
})
`)
  chmodSync(codex, 0o755)
  const run = codexEndpoint => {
    const file = join(dir, 'args.json')
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, installationRoot: tree, workflowId: 'harness-repair', offeringId: 'dev',
      invocationId: 'inv-cli-ep', args: { repo: join(dir, 'repo') }, runDir: join(dir, 'run'), timeoutMs: 120000, maxConcurrentSubagents: 1,
      codexBin: codex, cwd: dir, env: { PATH: '/usr/bin:/bin' }, limitWait: { everyMs: 1, maxMs: 0 }, ...(codexEndpoint ? { codexEndpoint } : {}) }))
    return spawnSync(process.execPath, [join(tree, 'core/skills/native-runtime/graph-host.mjs'), '--args-file', file], { encoding: 'utf8', timeout: 120000 })
  }
  const paused = run('local')
  assert.equal(paused.status, 3, paused.stderr)
  assert.equal(paused.stderr, '{"error":"USAGE_LIMIT_PAUSED"}\n')
  const [argv] = argvs(dir)
  assert.ok(contains(argv, ['-c', 'model_provider="pandastack-local"']) && contains(argv, ['--model', 'local-checker']), argv.join(' '))
  const rows = readdirSync(join(dir, 'run', 'checkpoints')).filter(n => n.endsWith('.json'))
    .map(n => JSON.parse(readFileSync(join(dir, 'run', 'checkpoints', n), 'utf8')))
  assert.deepEqual(rows.map(r => r.state), ['deferred'])
  assert.match(rows[0].binding.selection.provider, /^codex@local:[0-9a-f]{12}$/)

  const plain = run(undefined)
  assert.equal(plain.status, 3, plain.stderr)
  assert.equal(plain.stderr, '{"error":"CONFLICT"}\n')
  writeConfig('http://127.0.0.1:11435/v1')
  const movedRun = run('local')
  assert.equal(movedRun.stderr, '{"error":"CONFLICT"}\n')
  assert.equal(argvs(dir).length, 1, 'neither refused rerun spawned codex')

  // A config the host cannot use refuses an endpoint run before the run directory, whatever the read error was.
  rmSync(join(dir, 'run'), { recursive: true, force: true })
  writeFileSync(join(tree, 'agent-config.json'), '{ not json')
  const broken = run('local')
  assert.equal(broken.status, 2, broken.stderr)
  assert.equal(broken.stderr, '{"error":"AGENT_CONFIG_INVALID"}\n')
  rmSync(join(tree, 'agent-config.json'))
  const missing = run('local')
  assert.equal(missing.stderr, '{"error":"AGENT_CONFIG_INVALID"}\n')
  assert.equal(existsSync(join(dir, 'run')), false)
})
