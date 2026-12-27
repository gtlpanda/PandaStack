// An unsandboxed /dev edit worker carries the review gate on its command line, or it does not start. Wiring proof on
// the fake codex: that Codex itself blocks a merge with these exact arguments was checked by hand on Codex 0.180.0.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { codexExecArgs } from '../core/skills/native-runtime/codex-exec.mjs'
import { MODE_FILE } from '../core/skills/native-runtime/codex-mode.mjs'
import { ourHook, trustedReviewGate } from '../graphs/hunt/skills/bughunt/codex-hook.mjs'
import { DEV_NATIVE, FAKE_CODEX, NEW, WORK, argsFile, calls, cliEnv, leafEnv, makeCase } from './dev-native-support.mjs'

const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
const BASE = { sandbox: 'workspace-write', model: 'm', reasoningEffort: 'high' }
const GATE = { key: '/h/.codex/hooks.json:pre_tool_use:0:0', hash: 'sha256:' + 'a'.repeat(64) }
const OVERRIDE = gate => `hooks={state={${JSON.stringify(gate.key)}={trusted_hash=${JSON.stringify(gate.hash)}}}}`
const invalid = { code: 'INVALID_CODEX_EXEC_INPUT' }

await test('an unsandboxed launch that ignores user config needs the gate, and carries it', () => {
  assert.throws(() => codexExecArgs({ ...BASE, unsandboxed: true }), invalid)
  const args = codexExecArgs({ ...BASE, unsandboxed: true, reviewGate: GATE })
  const at = args.indexOf('--enable')
  assert.deepEqual(args.slice(at, at + 4), ['--enable', 'hooks', '-c', OVERRIDE(GATE)])
  assert.ok(args.includes(BYPASS) && args.includes('--ignore-user-config'))
})
await test('a gate that is malformed, or on a sandboxed launch, is rejected', () => {
  for (const reviewGate of [null, {}, 'x', { key: GATE.key }, { ...GATE, key: 'relative:pre_tool_use:0:0' }, { ...GATE, key: '/h/hooks.json' },
    { ...GATE, key: '/h\n:pre_tool_use:0:0' }, { ...GATE, hash: '' }, { ...GATE, hash: 'sha256:x' }, { ...GATE, extra: 1 }]) {
    assert.throws(() => codexExecArgs({ ...BASE, unsandboxed: true, reviewGate }), invalid, JSON.stringify(reviewGate))
  }
  assert.throws(() => codexExecArgs({ ...BASE, reviewGate: GATE }), invalid)
})

// A home with our hook installed, and a codex whose app-server reports it with `hook` changes; any other call is the fake codex.
function install(dir, codex, hook = {}) {
  const home = join(dir, 'home'), gate = join(home, '.agents/skills/bughunt/gate.mjs'), hooksFile = join(home, '.codex/hooks.json')
  for (const file of [gate, hooksFile, codex]) mkdirSync(dirname(file), { recursive: true })
  writeFileSync(gate, '')
  writeFileSync(hooksFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [ourHook(gate)] }] } }))
  const listed = { key: `${hooksFile}:pre_tool_use:0:0`, source: 'user', command: ourHook(gate).command, trustStatus: 'trusted', currentHash: GATE.hash, ...hook }
  rmSync(codex, { force: true })
  writeFileSync(codex, `#!${process.execPath}
if (process.argv[2] !== 'app-server') require(${JSON.stringify(FAKE_CODEX)})
else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  if (id) console.log(JSON.stringify({ id, result: method === 'hooks/list' ? { data: [{ hooks: [${JSON.stringify(listed)}] }] } : {} }))
})
`)
  chmodSync(codex, 0o755)
  return { home, gate, hooksFile, key: listed.key, env: { HOME: home, PATH: process.env.PATH } }
}
const scratch = () => mkdtempSync(join(WORK, 'gate-'))

await test('the installed, trusted gate is returned with its key and hash', async () => {
  const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin)
  assert.deepEqual(await trustedReviewGate({ codexBin, env: c.env }), { key: c.key, hash: GATE.hash })
})
await test('a gate that is untrusted, changed, unlisted, missing on disk or switched off is refused with the reason', async () => {
  const refused = async (change, why, hook) => {
    const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin, hook)
    const env = { ...c.env, ...change(c) }
    await assert.rejects(trustedReviewGate({ codexBin, env }), why)
  }
  await refused(() => ({}), /untrusted/, { trustStatus: 'untrusted' })
  await refused(() => ({}), /modified/, { trustStatus: 'modified' })
  await refused(() => ({}), /missing/, { command: 'node other' })
  await refused(() => ({}), /missing/, { source: 'project' })
  await refused(() => ({}), /no hash/, { currentHash: '' })
  await refused(c => { unlinkSync(c.gate) }, /gate\.mjs/)
  await refused(c => { writeFileSync(c.hooksFile, '{}') }, /not exactly/)
  await refused(() => ({ PANDASTACK_REVIEW_GATE: '0' }), /PANDASTACK_REVIEW_GATE/)
  await refused(() => ({ PANDASTACK_GATE_GH: '/x/gh' }), /PANDASTACK_GATE_GH/)
  await refused(() => ({ HOME: '' }), /HOME/)
})

// One whole /dev run. `setting` is the owner's machine file; the args file's own environment names another home.
async function dev({ setting, hook, argsEnv = {} }) {
  const c = makeCase(), owner = join(c.dir, 'owner'), installed = install(c.dir, c.codex, hook)
  mkdirSync(dirname(join(owner, MODE_FILE)), { recursive: true })
  if (setting) writeFileSync(join(owner, MODE_FILE), setting)
  const file = argsFile(c, { ...NEW, env: { ...leafEnv(c), HOME: installed.home, ...argsEnv } })
  const child = spawn(process.execPath, [DEV_NATIVE, 'run', '--args-file', file], { env: { ...cliEnv(c), HOME: owner }, stdio: 'ignore' })
  await new Promise(done => child.on('close', done))
  const runs = join(c.repo, '.git/harness-dev/native-runs')
  const said = name => readdirSync(runs, { recursive: true }).filter(f => f.endsWith(name)).map(f => readFileSync(join(runs, f), 'utf8'))
  return { ...installed, calls: calls(c), refusals: said('builder-refused.txt'), notes: said('builder-sandbox.txt') }
}
const edits = r => r.calls.filter(x => x.role === 'implementer')

await test('with the setting off, only the edit worker loses its sandbox, and its command line carries the gate', async () => {
  const r = await dev({ setting: '{"builderSandbox":"off"}' })
  assert.equal(edits(r).length, 1)
  for (const { argv } of edits(r)) {
    assert.ok(argv.includes(BYPASS))
    assert.ok(argv.includes(OVERRIDE({ key: r.key, hash: GATE.hash })), 'an unsandboxed worker without the gate')
  }
  const others = r.calls.filter(x => x.role !== 'implementer')
  assert.ok(others.length >= 4)
  for (const { role, argv } of others) assert.deepEqual([argv.includes(BYPASS), argv[argv.indexOf('--sandbox') + 1]], [false, 'read-only'], role)
})
await test('with no setting, nothing changes; an args file cannot choose the setting', async () => {
  const c = scratch(), other = join(c, MODE_FILE)
  mkdirSync(dirname(other), { recursive: true }); writeFileSync(other, '{"builderSandbox":"off"}')
  const r = await dev({ argsEnv: { HOME: c } })
  assert.equal(edits(r).length, 1)
  assert.deepEqual([edits(r)[0].argv.includes(BYPASS), edits(r)[0].argv.includes('--enable')], [false, false])
})
await test('an untrusted gate stops the edit worker and says why', async () => {
  const r = await dev({ setting: '{"builderSandbox":"off"}', hook: { trustStatus: 'untrusted' } })
  assert.equal(edits(r).length, 0)
  assert.ok(r.calls.length > 0, 'the run got as far as the build')
  assert.match(r.refusals.join(), /untrusted/)
})
await test('an unclear setting runs the edit worker sandboxed and says why', async () => {
  for (const setting of ['{', '{"builderSandbox":"on","builderSandbox":"off"}']) {
    const r = await dev({ setting })
    assert.equal(edits(r).length, 1)
    assert.deepEqual([edits(r)[0].argv.includes(BYPASS), edits(r)[0].argv.includes('--sandbox')], [false, true])
    assert.deepEqual(r.refusals, [])
    assert.match(r.notes.join(), /must be exactly.*sandbox stays on/)
  }
})
