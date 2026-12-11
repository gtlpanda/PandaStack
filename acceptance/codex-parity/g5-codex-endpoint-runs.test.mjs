// G5.2b (D138, spec/contracts/g5-codex-endpoints.md "A run of several steps"): a graph wrapper's run spans several
// host invocations, so its first step records the endpoint (core/skills/native-runtime/run-endpoint.mjs) and every
// later step must name the same one. These are the record's rules; each wrapper's own test drives them end to end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../native-runtime/nr-02-runtime-support.mjs'

const load = rel => import(pathToFileURL(resolve(ROOT, rel)).href)
const runApi = () => load('core/skills/native-runtime/run-endpoint.mjs')
const configApi = () => load('scripts/agent-config.mjs')
const coded = code => error => error?.code === code

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'g5-endpoint-runs-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const endpoint = (baseUrl, tag) => ({ baseUrl, orchestrator: { model: `${tag}-orchestrator` },
  advisor: { model: `${tag}-advisor`, effort: 'high' }, subagents: { model: `${tag}-subagent`, effort: 'medium' },
  probe: { model: `${tag}-probe` }, agentOverrides: {} })
// The shipped config plus endpoints `local` and `other`; `patch` edits it before validation.
async function configWith(patch = c => c) {
  const { readAgentConfig, validateAgentConfig } = await configApi()
  const config = readAgentConfig()
  config.codex.endpoints = { local: endpoint('http://127.0.0.1:11434/v1', 'local'), other: endpoint('https://models.example.com/v1', 'other') }
  patch(config)
  return validateAgentConfig(config)
}
const reader = config => () => config
const RECORD = 'codex-endpoint.json'

test('isEndpointName: the args-file rule, with lookalikes and non-strings refused', async () => {
  const { isEndpointName } = await runApi()
  for (const ok of ['local', 'a', 'my-endpoint-2', 'a'.repeat(32)]) assert.equal(isEndpointName(ok), true, ok)
  for (const bad of ['', 'Local', '1local', '-local', 'lo_cal', 'lo cal', 'local\n', ' local', 'a'.repeat(33), 'codex@local',
    null, undefined, 0, 1, true, {}, [], ['local'], new String('local')]) {
    assert.equal(isEndpointName(bad), false, JSON.stringify(bad) ?? String(bad))
  }
})

test('resolveRunEndpoint: none, a defined endpoint with the binding provider, ENDPOINT_UNKNOWN, AGENT_CONFIG_INVALID', async () => {
  const { resolveRunEndpoint } = await runApi()
  const { codexEndpoint } = await load('core/skills/native-runtime/codex-endpoints.mjs')
  const config = await configWith()
  let reads = 0
  assert.equal(resolveRunEndpoint(undefined, () => { reads++; return config }), null)
  assert.equal(reads, 0, 'a run with no endpoint never reads the config')
  const local = resolveRunEndpoint('local', reader(config))
  assert.deepEqual(local, codexEndpoint(config, 'local'))
  assert.match(local.provider, /^codex@local:[0-9a-f]{12}$/)
  assert.throws(() => resolveRunEndpoint('ghost', reader(config)), coded('ENDPOINT_UNKNOWN'))
  assert.throws(() => resolveRunEndpoint('toString', reader(config)), coded('ENDPOINT_UNKNOWN'), 'an inherited key is not an endpoint')
  assert.throws(() => resolveRunEndpoint('local', () => { throw new Error('ENOENT') }), coded('AGENT_CONFIG_INVALID'))
  // The shipped config defines no endpoint.
  assert.throws(() => resolveRunEndpoint('local'), coded('ENDPOINT_UNKNOWN'))
})

test('write then check: the record is 0600 and exact; the same name continues; none, another name or a dropped name refuse', async t => {
  const { resolveRunEndpoint, writeRunEndpoint, checkRunEndpoint } = await runApi()
  const dir = tempDir(t)
  const config = await configWith()
  const local = resolveRunEndpoint('local', reader(config))
  writeRunEndpoint(dir, local)
  assert.equal(readFileSync(join(dir, RECORD), 'utf8'), `${JSON.stringify({ provider: local.provider })}\n`)
  assert.equal(statSync(join(dir, RECORD)).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir), [RECORD], 'no temporary file is left')
  assert.equal(checkRunEndpoint(dir, 'local', reader(config)), 'local')
  assert.throws(() => checkRunEndpoint(dir, undefined, reader(config)), coded('ENDPOINT_MISMATCH'), 'a dropped name refuses')
  assert.throws(() => checkRunEndpoint(dir, 'other', reader(config)), coded('ENDPOINT_MISMATCH'), 'another defined name refuses')
  assert.throws(() => checkRunEndpoint(dir, 'ghost', reader(config)), coded('ENDPOINT_MISMATCH'), 'a name the run did not record refuses')
  // A first step on another endpoint replaces the record; one on none removes it.
  writeRunEndpoint(dir, resolveRunEndpoint('other', reader(config)))
  assert.equal(checkRunEndpoint(dir, 'other', reader(config)), 'other')
  writeRunEndpoint(dir, null)
  assert.deepEqual(readdirSync(dir), [])
  assert.equal(checkRunEndpoint(dir, undefined, reader(config)), undefined)
  assert.throws(() => checkRunEndpoint(dir, 'local', reader(config)), coded('ENDPOINT_MISMATCH'), 'a run on none cannot gain one')
  writeRunEndpoint(dir, null) // removing an absent record is not an error
})

test('check: no record (a run from before G5.2b, or a missing state directory) is none, and reads no config', async t => {
  const { checkRunEndpoint } = await runApi()
  const dir = tempDir(t)
  const fail = () => { throw new Error('the config was read') }
  assert.equal(checkRunEndpoint(dir, undefined, fail), undefined)
  assert.equal(checkRunEndpoint(join(dir, 'absent'), undefined, fail), undefined)
  writeFileSync(join(dir, 'file'), '')
  assert.equal(checkRunEndpoint(join(dir, 'file'), undefined, fail), undefined, 'a path through a file is absent')
  assert.throws(() => checkRunEndpoint(dir, 'local', fail), coded('ENDPOINT_MISMATCH'))
})

test('check: a recorded endpoint the config removed is ENDPOINT_UNKNOWN; a moved base URL is ENDPOINT_CHANGED; a broken config is AGENT_CONFIG_INVALID', async t => {
  const { resolveRunEndpoint, writeRunEndpoint, checkRunEndpoint } = await runApi()
  const dir = tempDir(t)
  writeRunEndpoint(dir, resolveRunEndpoint('local', reader(await configWith())))
  const removed = await configWith(c => { delete c.codex.endpoints.local })
  assert.throws(() => checkRunEndpoint(dir, 'local', reader(removed)), coded('ENDPOINT_UNKNOWN'))
  const moved = await configWith(c => { c.codex.endpoints.local.baseUrl = 'http://127.0.0.1:8080/v1' })
  assert.throws(() => checkRunEndpoint(dir, 'local', reader(moved)), coded('ENDPOINT_CHANGED'))
  // A model edit keeps the same overrides, so the record still matches (the checkpoint binding catches a model edit).
  const remodelled = await configWith(c => { c.codex.endpoints.local.subagents.model = 'local-other-subagent' })
  assert.equal(checkRunEndpoint(dir, 'local', reader(remodelled)), 'local')
  assert.throws(() => checkRunEndpoint(dir, 'local', () => { throw new Error('bad') }), coded('AGENT_CONFIG_INVALID'))
  // The name is compared before the config is read.
  assert.throws(() => checkRunEndpoint(dir, undefined, () => { throw new Error('bad') }), coded('ENDPOINT_MISMATCH'))
})

test('check: a record that is not exactly what write makes is ENDPOINT_RECORD_INVALID, never none', async t => {
  const { checkRunEndpoint } = await runApi()
  const dir = tempDir(t)
  const config = await configWith()
  const good = '{"provider":"codex@local:0123456789ab"}'
  const bad = [
    '', 'not json', 'null', '[]', '"codex@local:0123456789ab"', '{}', '{"provider":null}', '{"provider":1}',
    '{"provider":"codex"}', '{"provider":"codex@local"}', '{"provider":"codex@Local:0123456789ab"}',
    '{"provider":"codex@local:0123456789AB"}', '{"provider":"codex@local:0123456789a"}', '{"provider":"codex@local:0123456789abc"}',
    '{"provider":" codex@local:0123456789ab"}', '{"provider":"codex@local:0123456789ab\\n"}',
    '{"provider":"codex@local:0123456789ab","extra":1}', '{"__proto__":{"provider":"codex@local:0123456789ab"}}',
  ]
  for (const text of bad) {
    writeFileSync(join(dir, RECORD), text)
    for (const name of [undefined, 'local']) {
      assert.throws(() => checkRunEndpoint(dir, name, reader(config)), coded('ENDPOINT_RECORD_INVALID'), `${JSON.stringify(text)} as ${name}`)
    }
  }
  writeFileSync(join(dir, RECORD), Buffer.from([0x7b, 0xff, 0x7d]))
  assert.throws(() => checkRunEndpoint(dir, undefined, reader(config)), coded('ENDPOINT_RECORD_INVALID'), 'invalid UTF-8')
  writeFileSync(join(dir, RECORD), `{"provider":"codex@local:0123456789ab"}${' '.repeat(5000)}`)
  assert.throws(() => checkRunEndpoint(dir, undefined, reader(config)), coded('ENDPOINT_RECORD_INVALID'), 'oversized')
  rmSync(join(dir, RECORD))
  mkdirSync(join(dir, RECORD))
  assert.throws(() => checkRunEndpoint(dir, undefined, reader(config)), coded('ENDPOINT_RECORD_INVALID'), 'a directory')
  rmSync(join(dir, RECORD), { recursive: true })
  writeFileSync(join(dir, 'target.json'), good)
  symlinkSync(join(dir, 'target.json'), join(dir, RECORD))
  assert.throws(() => checkRunEndpoint(dir, undefined, reader(config)), coded('ENDPOINT_RECORD_INVALID'), 'a symbolic link')
  // Whitespace JSON allows is still the same record.
  rmSync(join(dir, RECORD))
  writeFileSync(join(dir, RECORD), `\n { "provider" : "codex@local:0123456789ab" } \n`)
  assert.throws(() => checkRunEndpoint(dir, 'local', reader(config)), coded('ENDPOINT_CHANGED'), 'parsed, then the digest is checked')
})

test('write: a missing directory is IO_ERROR with nothing left behind; an unreadable record is IO_ERROR', async t => {
  const { resolveRunEndpoint, writeRunEndpoint, checkRunEndpoint } = await runApi()
  const dir = tempDir(t)
  const config = await configWith()
  const local = resolveRunEndpoint('local', reader(config))
  assert.throws(() => writeRunEndpoint(join(dir, 'absent'), local), coded('IO_ERROR'))
  assert.equal(existsSync(join(dir, 'absent')), false)
  // The temporary file is written, then the rename onto a non-empty directory fails: the temporary file is removed.
  const blocked = join(dir, 'blocked')
  mkdirSync(join(blocked, RECORD), { recursive: true })
  writeFileSync(join(blocked, RECORD, 'keep'), '')
  assert.throws(() => writeRunEndpoint(blocked, local), coded('IO_ERROR'))
  assert.deepEqual(readdirSync(blocked), [RECORD], 'no temporary file is left')
  assert.throws(() => writeRunEndpoint(blocked, null), coded('IO_ERROR'), 'none cannot remove a directory either')
  rmSync(blocked, { recursive: true })
  if (process.getuid?.() !== 0) {
    writeRunEndpoint(dir, local)
    chmodSync(join(dir, RECORD), 0o000)
    assert.throws(() => checkRunEndpoint(dir, 'local', reader(config)), coded('IO_ERROR'))
    chmodSync(join(dir, RECORD), 0o600)
  }
})

test('RUN_ENDPOINT_EXITS: every refusal this module throws has an exit, 2 except IO_ERROR (3)', async () => {
  const { RUN_ENDPOINT_EXITS } = await runApi()
  assert.deepEqual(RUN_ENDPOINT_EXITS, { ENDPOINT_MISMATCH: 2, ENDPOINT_UNKNOWN: 2, ENDPOINT_CHANGED: 2, ENDPOINT_RECORD_INVALID: 2,
    AGENT_CONFIG_INVALID: 2, IO_ERROR: 3 })
  assert.equal(Object.isFrozen(RUN_ENDPOINT_EXITS), true)
})

// G5.2b-2: the two helpers every wrapper shares, so the first-or-later rule and the exit map live in one place.
test('runEndpointStep: a first step resolves (null is none, nothing read for none), a later one checks the record and has nothing to record', async t => {
  const { runEndpointStep, writeRunEndpoint } = await runApi()
  const config = await configWith()
  const dir = tempDir(t)
  assert.deepEqual(runEndpointStep(dir, undefined, true, () => { throw new Error('read') }), { name: undefined, chosen: null })
  const first = runEndpointStep(dir, 'local', true, reader(config))
  assert.equal(first.name, 'local')
  assert.match(first.chosen.provider, /^codex@local:[0-9a-f]{12}$/)
  assert.equal(existsSync(join(dir, RECORD)), false, 'resolving writes nothing')
  assert.throws(() => runEndpointStep(dir, 'ghost', true, reader(config)), coded('ENDPOINT_UNKNOWN'))
  // A later step with no record is none; then against the record the first step's caller writes.
  assert.deepEqual(runEndpointStep(dir, undefined, false, reader(config)), { name: undefined, chosen: undefined })
  assert.throws(() => runEndpointStep(dir, 'local', false, reader(config)), coded('ENDPOINT_MISMATCH'))
  writeRunEndpoint(dir, first.chosen)
  assert.deepEqual(runEndpointStep(dir, 'local', false, reader(config)), { name: 'local', chosen: undefined })
  for (const name of [undefined, 'other']) assert.throws(() => runEndpointStep(dir, name, false, reader(config)), coded('ENDPOINT_MISMATCH'))
})

test('runEndpointCall: the value passes through; each refusal becomes the wrapper\'s own with its exit; any other throw is IO_ERROR 3', async () => {
  const { RUN_ENDPOINT_EXITS, runEndpointCall } = await runApi()
  const refuse = (code, exit) => Object.assign(new Error('refused'), { wrapped: [code, exit] })
  const caught = fn => { try { runEndpointCall(fn, refuse) } catch (error) { return error.wrapped } return 'no throw' }
  assert.equal(runEndpointCall(() => 'value', refuse), 'value')
  for (const [code, exit] of Object.entries(RUN_ENDPOINT_EXITS)) {
    assert.deepEqual(caught(() => { throw Object.assign(new Error(code), { code }) }), [code, exit], code)
  }
  for (const thrown of [new Error('plain'), Object.assign(new Error('fs'), { code: 'ENOENT' }), Object.assign(new Error('x'), { code: 'toString' }), null, 'text']) {
    assert.deepEqual(caught(() => { throw thrown }), ['IO_ERROR', 3], String(thrown?.code ?? thrown))
  }
})

// G5.2b-2b: for a wrapper that tells its first step by the files it finds (/release-pr, then the QA loop).
test('hasRunEndpoint: anything at the record\'s path is a record (a dangling link, a directory), so a damaged one is checked, never none', async t => {
  const { hasRunEndpoint, resolveRunEndpoint, writeRunEndpoint } = await runApi()
  const dir = tempDir(t)
  assert.equal(hasRunEndpoint(join(dir, 'absent')), false, 'a missing state directory holds none')
  writeFileSync(join(dir, 'file'), '')
  assert.equal(hasRunEndpoint(join(dir, 'file')), false, 'nor does a file where the directory would be')
  const run = join(dir, 'run')
  mkdirSync(run)
  assert.equal(hasRunEndpoint(run), false)
  writeRunEndpoint(run, resolveRunEndpoint('local', reader(await configWith())))
  assert.equal(hasRunEndpoint(run), true)
  rmSync(join(run, RECORD))
  symlinkSync(join(dir, 'nowhere'), join(run, RECORD))
  assert.equal(hasRunEndpoint(run), true, 'a dangling link counts')
  rmSync(join(run, RECORD))
  mkdirSync(join(run, RECORD))
  assert.equal(hasRunEndpoint(run), true, 'so does a directory')
  if (process.getuid?.() !== 0) {
    chmodSync(run, 0o000)
    try { assert.throws(() => hasRunEndpoint(run), coded('IO_ERROR'), 'a directory it cannot search') } finally { chmodSync(run, 0o700) }
  }
})
