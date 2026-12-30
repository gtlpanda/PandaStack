// The machine setting that lets the owner run Codex builder sessions without its sandbox, and the one launch option it
// turns into. Anything short of a clear "off" in the machine file keeps the sandbox on.
import { test } from '../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODE_FILE, readBuilderSandbox } from '../core/skills/native-runtime/codex-mode.mjs'
import { codexExecArgs, reviewGateArgs } from '../core/skills/native-runtime/codex-exec.mjs'

const MODE_URL = new URL('../core/skills/native-runtime/codex-mode.mjs', import.meta.url).href
const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
const BASE = { sandbox: 'workspace-write', model: 'm', reasoningEffort: 'high' }
function withHome(content, fn) {
  const home = mkdtempSync(join(tmpdir(), 'codex-mode-'))
  const file = join(home, MODE_FILE)
  try {
    mkdirSync(join(file, '..'), { recursive: true })
    if (content !== null) writeFileSync(file, content)
    return fn({ env: { HOME: home }, file, home })
  } finally { rmSync(home, { recursive: true, force: true }) }
}

await test('no machine file, or no usable HOME, keeps the sandbox on', () => {
  withHome(null, ({ env }) => assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: 'on', source: 'default' }))
  for (const env of [{}, { HOME: '' }, { HOME: 'relative/home' }]) {
    assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: 'on', source: 'default' }, JSON.stringify(env))
  }
})
await test('the environment is always passed in, never read from the process', () => {
  for (const bad of [undefined, {}, { env: null }, { env: 'HOME=/x' }]) assert.throws(() => readBuilderSandbox(bad), { code: 'INVALID_CODEX_MODE' })
})
await test('the machine file turns the sandbox off, or on', () => {
  for (const value of ['off', 'on']) {
    withHome(JSON.stringify({ builderSandbox: value }), ({ env }) => assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: value, source: 'machine' }))
  }
})
// Anything unclear keeps the sandbox on, and says why.
const keptOn = (got, source, why) => {
  assert.deepEqual([got.builderSandbox, got.source], ['on', source])
  assert.match(got.reason, why)
}
await test('a machine file that is not exactly right keeps the sandbox on and says why, naming the file', () => {
  for (const bad of ['', '{', 'null', '[]', '"off"', '{}', '{"builderSandbox":false}', '{"builderSandbox":"OFF"}', '{"builderSandbox":"off "}',
    '{"builderSandbox":["off"]}', '{"buildersandbox":"off"}', '{"builderSandbox":"off","hunt":"off"}', '{"builderSandbox":"off"} x', '\ufeff{"builderSandbox":"off"}',
    // Repeated keys, in either order and however they are spelled: JSON.parse keeps only the last one.
    '{"builderSandbox":"on","builderSandbox":"off"}', '{"builderSandbox":"off","builderSandbox":"on"}', '{"builderSandbox":"off","builderSandbox":"off"}',
    '{"\\u0062uilderSandbox":"on","builderSandbox":"off"}', `{"builderSandbox":"off"}${' '.repeat(5000)}`]) {
    withHome(bad, ({ env, file }) => {
      const got = readBuilderSandbox({ env })
      keptOn(got, 'machine', /must be exactly|larger than/)
      assert.ok(got.reason.includes(file), bad.slice(0, 80))
    })
  }
})
await test('ordinary spacing is fine, and a clear setting gives no reason', () => {
  for (const good of ['{ "builderSandbox" : "off" }\n', '{\r\n\t"builderSandbox": "off"\r\n}\r\n']) {
    withHome(good, ({ env }) => assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: 'off', source: 'machine' }))
  }
})
await test('a machine path that is not a readable regular file keeps the sandbox on and says why', () => {
  withHome(null, ({ env, file }) => { mkdirSync(file); keptOn(readBuilderSandbox({ env }), 'machine', /not a regular file/) })
  withHome(null, ({ env, file }) => { symlinkSync('/dev/zero', file); keptOn(readBuilderSandbox({ env }), 'machine', /not a regular file/) })
  if (process.getuid?.() !== 0) withHome('{"builderSandbox":"off"}', ({ env, file }) => { chmodSync(file, 0); keptOn(readBuilderSandbox({ env }), 'machine', /EACCES/) })
  withHome(null, ({ env, file, home }) => {
    symlinkSync(join(home, 'missing'), file)
    assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: 'on', source: 'default' })
  })
  withHome(null, ({ env, file, home }) => {
    writeFileSync(join(home, 'real.json'), '{"builderSandbox":"off"}'); symlinkSync(join(home, 'real.json'), file)
    assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: 'off', source: 'machine' })
  })
})
await test('a named pipe at the machine path answers at once, sandbox on', () => withHome(null, ({ home, file }) => {
  assert.equal(spawnSync('mkfifo', [file]).status, 0)
  // In a child with a deadline, so a reader that blocks fails this test instead of hanging the suite.
  const code = `import { readBuilderSandbox as read } from ${JSON.stringify(MODE_URL)}
    console.log(JSON.stringify([undefined, 'on'].map(repoValue => read({ env: { HOME: ${JSON.stringify(home)} }, repoValue }))))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(r.status, 0, r.stderr || String(r.signal))
  const [plain, forced] = JSON.parse(r.stdout)
  keptOn(plain, 'machine', /not a regular file/)
  keptOn(forced, 'repository', /not a regular file/)
}))
await test('a repository can force the sandbox on and can never turn it off', () => withHome('{"builderSandbox":"off"}', ({ env }) => {
  assert.deepEqual(readBuilderSandbox({ env, repoValue: 'on' }), { builderSandbox: 'on', source: 'repository' })
  assert.deepEqual(readBuilderSandbox({ env, repoValue: undefined }), { builderSandbox: 'off', source: 'machine' })
  for (const repoValue of ['off', '', null, false, 'ON', {}]) keptOn(readBuilderSandbox({ env, repoValue }), 'repository', /can only set/)
}))
await test('a broken machine file is still named when the repository forces the sandbox on', () => {
  withHome('{', ({ env }) => keptOn(readBuilderSandbox({ env, repoValue: 'on' }), 'repository', /must be exactly/))
})

const reviewGate = { key: '/<session-flags>/config.toml:pre_tool_use:0:0', command: 'node "/h/bughunt/gate.mjs" || exit 2', hash: `sha256:${'a'.repeat(64)}` }
await test('unsandboxed swaps the sandbox flag for the bypass flag, adds the review gate and changes nothing else', () => {
  const plain = codexExecArgs(BASE), open = codexExecArgs({ ...BASE, unsandboxed: true, reviewGate })
  const at = plain.indexOf('--sandbox')
  assert.deepEqual(open, [...plain.slice(0, at), BYPASS, ...plain.slice(at + 2, -1), ...reviewGateArgs(reviewGate), '-'])
  assert.equal(open.includes('--sandbox'), false)
})
await test('without the option, or with false, the arguments are what they were', () => {
  const expected = ['exec', '--json', '--color', 'never', '--sandbox', 'workspace-write', '--ignore-user-config',
    '-c', 'approval_policy="never"', '--model', 'm', '-c', 'model_reasoning_effort="high"', '-']
  assert.deepEqual(codexExecArgs(BASE), expected)
  for (const unsandboxed of [false, undefined]) assert.deepEqual(codexExecArgs({ ...BASE, unsandboxed }), expected)
})
await test('a read-only or network step can never be unsandboxed', () => {
  for (const extra of [{ sandbox: 'read-only' }, { networkAccess: true }]) {
    assert.throws(() => codexExecArgs({ ...BASE, reviewGate, ...extra, unsandboxed: true }), { code: 'INVALID_CODEX_EXEC_INPUT' })
  }
  for (const unsandboxed of ['true', 1, null, 'off', {}]) {
    assert.throws(() => codexExecArgs({ ...BASE, unsandboxed, reviewGate }), { code: 'INVALID_CODEX_EXEC_INPUT' }, JSON.stringify(unsandboxed))
  }
})
