// An unsandboxed Codex session carries the review gate's whole definition on its command line, or it does not start.
// Wiring proof on the fake codex. That Codex runs a hook given this way, blocks on it, and blocks when the gate file is gone was
// checked by hand on Codex 0.180.0 (retro 129).
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { codexExecArgs, reviewGateArgs } from '../core/skills/native-runtime/codex-exec.mjs'
import { MODE_FILE } from '../core/skills/native-runtime/codex-mode.mjs'
import { ourHook, trustedReviewGate } from '../graphs/hunt/skills/bughunt/codex-hook.mjs'
import { DEV_NATIVE, FAKE_CODEX, NEW, WORK, argsFile, calls, cliEnv, leafEnv, makeCase } from './dev-native-support.mjs'

const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
const BASE = { sandbox: 'workspace-write', model: 'm', reasoningEffort: 'high' }
const carried = gate => `node "${gate}" || exit 2`
const KEY = '/<session-flags>/config.toml:pre_tool_use:0:0'
const GATE = { key: KEY, command: carried('/h/.agents/skills/bughunt/gate.mjs'), hash: 'sha256:' + 'b'.repeat(64) }
const DEFINITION = command => `PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(command)},timeout=30}]}]`
const OVERRIDE = gate => `hooks={${DEFINITION(gate.command)},state={${JSON.stringify(KEY)}={trusted_hash=${JSON.stringify(gate.hash)}}}}`
const invalid = { code: 'INVALID_CODEX_EXEC_INPUT' }

await test('an unsandboxed launch needs the gate, and carries its whole definition', () => {
  for (const ignoreUserConfig of [undefined, true, false]) assert.throws(() => codexExecArgs({ ...BASE, unsandboxed: true, ignoreUserConfig }), invalid)
  const args = codexExecArgs({ ...BASE, unsandboxed: true, reviewGate: GATE })
  const at = args.indexOf('--enable')
  assert.deepEqual(args.slice(at, at + 4), ['--enable', 'hooks', '-c', OVERRIDE(GATE)])
  assert.ok(args.includes(BYPASS) && args.includes('--ignore-user-config'))
})
await test('a gate that is malformed, or on a sandboxed launch, is rejected', () => {
  const commands = ['', 'true', 'node "/h/bughunt/gate.mjs"', carried('bughunt/gate.mjs'), carried('/h/other.mjs'), carried('/h$(id)/bughunt/gate.mjs'),
    carried('/h`id`/bughunt/gate.mjs'), carried('/h"/bughunt/gate.mjs'), carried('/h\\/bughunt/gate.mjs'), carried('/h\n/bughunt/gate.mjs'),
    `${GATE.command}; true`, `true; ${GATE.command}`]
  for (const reviewGate of [null, {}, 'x', { key: KEY, command: GATE.command }, { ...GATE, key: '/h/.codex/hooks.json:pre_tool_use:0:0' }, { ...GATE, key: 'x' }, ...commands.map(command => ({ ...GATE, command })),
    { ...GATE, hash: '' }, { ...GATE, hash: 'sha256:x' }, { ...GATE, extra: 1 }]) {
    assert.throws(() => codexExecArgs({ ...BASE, unsandboxed: true, reviewGate }), invalid, JSON.stringify(reviewGate))
  }
  assert.throws(() => codexExecArgs({ ...BASE, reviewGate: GATE }), invalid)
})

// A home with our hook installed, and a codex whose app-server reports it with `hook` changes; any other call is the fake codex.
// `before` is code to run ahead of the fake codex. Codex lists the hook given with -c as the session's own. `stall` makes the listing hang, and even ignore a polite stop.
function install(dir, codex, hook = {}, { skills = '.agents/skills', session = {}, stall = false, before = '' } = {}) {
  const home = join(dir, 'home'), gate = join(home, skills, 'bughunt/gate.mjs'), hooksFile = join(home, '.codex/hooks.json')
  for (const file of [gate, hooksFile, codex]) mkdirSync(dirname(file), { recursive: true })
  writeFileSync(gate, '')
  writeFileSync(hooksFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [ourHook(gate)] }] } }))
  const listed = { key: `${hooksFile}:pre_tool_use:0:0`, source: 'user', command: ourHook(gate).command, trustStatus: 'trusted', currentHash: 'sha256:' + 'a'.repeat(64), ...hook }
  rmSync(codex, { force: true })
  writeFileSync(codex, `#!${process.execPath}
if (process.argv[2] !== 'app-server') { ${before}; require(${JSON.stringify(FAKE_CODEX)}) }
else {
  const given = /command=("(?:[^"\\\\]|\\\\.)*")/.exec(process.argv.join(' '))
  const own = given ? [{ key: ${JSON.stringify(KEY)}, source: 'sessionFlags', matcher: 'Bash', command: JSON.parse(given[1]), currentHash: ${JSON.stringify(GATE.hash)}, ...${JSON.stringify(session)} }] : []
  if (${stall}) { process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'server.pid'))}, String(process.pid)); setTimeout(() => process.exit(), 30000) }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line)
    if (id && !(${stall} && method === 'hooks/list')) console.log(JSON.stringify({ id, result: method === 'hooks/list' ? { data: [{ hooks: [${JSON.stringify(listed)}, ...own] }] } : {} }))
  })
}
`)
  chmodSync(codex, 0o755)
  return { home, gate, hooksFile, key: listed.key, env: { HOME: home, PATH: process.env.PATH } }
}
const scratch = () => mkdtempSync(join(WORK, 'gate-'))

await test('the installed, trusted gate is returned as the definition the session carries', async () => {
  const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin)
  assert.deepEqual(await trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env: c.env }), { key: KEY, command: carried(c.gate), hash: GATE.hash })
})
await test('the gate the installer registered is found in any skills directory', async () => {
  const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin, {}, { skills: 'my skills' })
  assert.deepEqual(await trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env: c.env }), { key: KEY, command: carried(c.gate), hash: GATE.hash })
})
// A second registered gate, in front of the installed one, as an earlier install in the usual directory leaves it.
function addOlderGate(c, gate) {
  const file = JSON.parse(readFileSync(c.hooksFile, 'utf8'))
  file.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [ourHook(gate)] })
  writeFileSync(c.hooksFile, JSON.stringify(file))
}
await test('an older gate that is gone, or that Codex does not trust, does not hide the trusted one', async () => {
  for (const onDisk of [false, true]) {
    const dir = scratch(), codexBin = join(dir, 'codex'), key = join(dir, 'home/.codex/hooks.json') + ':pre_tool_use:1:0'
    const c = install(dir, codexBin, { key }, { skills: 'my skills' }), older = join(c.home, '.agents/skills/bughunt/gate.mjs')
    addOlderGate(c, older)
    if (onDisk) { mkdirSync(dirname(older), { recursive: true }); writeFileSync(older, '') }
    assert.equal((await trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env: c.env })).command, carried(c.gate), String(onDisk))
    unlinkSync(c.gate)
    await assert.rejects(trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env: c.env }), /review gate is .* Also: .*not installed: no file at .*my skills/)
  }
})
await test('an explicit CODEX_HOME needs no HOME', async () => {
  const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin), env = { CODEX_HOME: dirname(c.hooksFile), PATH: process.env.PATH }
  assert.equal((await trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env })).command, carried(c.gate))
  await assert.rejects(trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env: { ...env, CODEX_HOME: 'x' } }), /absolute/)
})
await test('a hooks file that is a named pipe or a directory is refused at once, by the check and by the installer', () => {
  const HOOK = fileURLToPath(new URL('../graphs/hunt/skills/bughunt/codex-hook.mjs', import.meta.url))
  for (const make of [file => assert.equal(spawnSync('mkfifo', [file]).status, 0), file => mkdirSync(file)]) {
    const dir = scratch(), c = install(dir, join(dir, 'codex'))
    unlinkSync(c.hooksFile); make(c.hooksFile)
    // In a process of its own: a read that waits for a writer would stop this one too.
    const check = `import(${JSON.stringify(HOOK)}).then(m => m.trustedReviewGate({ codexBin: '/no/codex', env: ${JSON.stringify(c.env)} })).catch(e => { console.error(e.message); process.exit(1) })`
    for (const args of [['-e', check], [HOOK, 'merge', '--codex-home', dirname(c.hooksFile), '--gate', c.gate]]) {
      const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' })
      assert.deepEqual([r.status, r.signal], [1, null], args[1].slice(0, 60))
      assert.match(r.stderr, /not a regular file/)
    }
  }
})
await test('the carried gate blocks every command when the gate file is gone or crashes, and passes its answer on otherwise', () => {
  const dir = scratch(), gate = join(dir, 'bughunt/gate.mjs'), hook = () => spawnSync('sh', ['-c', carried(gate)], { encoding: 'utf8' })
  assert.equal(hook().status, 2, 'missing')
  mkdirSync(dirname(gate)); writeFileSync(gate, 'throw new Error("x")'); assert.equal(hook().status, 2, 'crashed')
  writeFileSync(gate, 'console.log("deny")'); assert.deepEqual([hook().status, hook().stdout], [0, 'deny\n'])
})
await test('a gate that is untrusted, changed, unlisted, missing on disk or switched off is refused with the reason', async () => {
  const refused = async (change, why, hook, more) => {
    const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin, hook, more)
    const env = { ...c.env, ...change(c) }
    await assert.rejects(trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env }), why)
  }
  await refused(() => ({}), /untrusted/, { trustStatus: 'untrusted' })
  await refused(() => ({}), /modified/, { trustStatus: 'modified' })
  await refused(() => ({}), /missing/, { command: 'node other' })
  await refused(() => ({}), /missing/, { source: 'project' })
  for (const session of [{ currentHash: '' }, { command: 'true' }, { matcher: 'Read' }, { source: 'project' }]) await refused(() => ({}), /did not accept/, {}, { session })
  await refused(c => { unlinkSync(c.gate) }, /gate\.mjs/)
  await refused(c => { writeFileSync(c.hooksFile, '{}') }, /missing/)
  await refused(c => { unlinkSync(c.hooksFile) }, /missing/)
  await refused(c => { writeFileSync(c.hooksFile, readFileSync(c.hooksFile, 'utf8').replace('"timeout":30', '"timeout":1')) }, /not exactly/)
  await refused(() => ({ PANDASTACK_REVIEW_GATE: '0' }), /PANDASTACK_REVIEW_GATE/)
  await refused(() => ({ PANDASTACK_GATE_GH: '/x/gh' }), /PANDASTACK_GATE_GH/)
  await refused(() => ({ HOME: '' }), /HOME/)
})

// One whole /dev run. `setting` is the owner's machine file; the args file's own environment names another home.
async function dev({ setting, hook, argsEnv = {}, before }) {
  const c = makeCase(), owner = join(c.dir, 'owner'), installed = install(c.dir, c.codex, hook, { before })
  mkdirSync(dirname(join(owner, MODE_FILE)), { recursive: true })
  if (setting) writeFileSync(join(owner, MODE_FILE), setting)
  const file = argsFile(c, { ...NEW, env: { ...leafEnv(c), HOME: installed.home, ...argsEnv } })
  const child = spawn(process.execPath, [DEV_NATIVE, 'run', '--args-file', file], { env: { ...cliEnv(c), HOME: owner }, stdio: 'ignore' })
  await new Promise(done => child.on('close', done))
  const runs = join(c.repo, '.git/harness-dev/native-runs')
  const said = name => readdirSync(runs, { recursive: true }).filter(f => f.endsWith(name)).map(f => join(runs, f)).filter(f => statSync(f).isFile()).map(f => readFileSync(f, 'utf8'))
  return { ...installed, calls: calls(c), refusals: said('builder-refused.txt'), notes: said('builder-sandbox.txt') }
}
const edits = r => r.calls.filter(x => x.role === 'implementer')

await test('with the setting off, only the edit worker loses its sandbox, and its command line carries the gate', async () => {
  const r = await dev({ setting: '{"builderSandbox":"off"}' })
  assert.equal(edits(r).length, 1)
  for (const { argv } of edits(r)) {
    assert.ok(argv.includes(BYPASS))
    assert.ok(argv.includes(OVERRIDE({ command: carried(r.gate), hash: GATE.hash })), 'an unsandboxed worker without the gate')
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
await test('a reason that cannot be saved in the run directory is saved beside it and does not stop the sandboxed worker', async () => {
  const before = `const fs = require('node:fs'), at = process.argv.indexOf('--output-last-message'); fs.mkdirSync(require('node:path').join(process.argv[at + 1], '../../builder-sandbox.txt'), { recursive: true })`
  const r = await dev({ setting: '{', before })
  assert.deepEqual([r.notes.length, edits(r).length], [1, 1])
  assert.match(r.notes[0], /must be exactly.*sandbox stays on.*builder-sandbox\.txt could not be written/)
  assert.deepEqual([edits(r)[0].argv.includes(BYPASS), edits(r)[0].argv.includes('--sandbox')], [false, true])
})

const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
await test('a stalled gate check ends with its session: on a cancel, and when the time is up, with no process left', async () => {
  for (const limit of [() => ({ signal: AbortSignal.timeout(1500) }), () => ({ timeoutMs: 1500 })]) {
    const dir = scratch(), codexBin = join(dir, 'codex'), c = install(dir, codexBin, {}, { stall: true }), began = Date.now()
    await assert.rejects(trustedReviewGate({ gateArgs: reviewGateArgs, codexBin, env: c.env, ...limit() }), /cancelled|did not answer/)
    assert.ok(Date.now() - began < 8000, 'waited for its own 20 seconds')
    assert.equal(alive(Number(readFileSync(join(dir, 'server.pid'), 'utf8'))), false)
  }
  await assert.rejects(trustedReviewGate({ gateArgs: reviewGateArgs, codexBin: '/no/codex', env: install(scratch(), join(scratch(), 'codex')).env, signal: AbortSignal.abort() }), /cancelled/)
})
