// The machine setting that lets the owner run Codex builder sessions without its sandbox, and the one launch option it
// turns into. Anything short of a clear "off" in the machine file keeps the sandbox on or stops with an error.
import { test } from '../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODE_FILE, readBuilderSandbox } from '../core/skills/native-runtime/codex-mode.mjs'
import { codexExecArgs } from '../core/skills/native-runtime/codex-exec.mjs'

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
await test('a machine file that is not exactly right stops with an error naming the file', () => {
  for (const bad of ['', '{', 'null', '[]', '"off"', '{}', '{"builderSandbox":false}', '{"builderSandbox":"OFF"}', '{"builderSandbox":"off "}',
    '{"builderSandbox":["off"]}', '{"buildersandbox":"off"}', '{"builderSandbox":"off","hunt":"off"}']) {
    withHome(bad, ({ env, file }) => assert.throws(() => readBuilderSandbox({ env }),
      e => e.code === 'INVALID_CODEX_MODE' && e.message.includes(file), bad))
  }
})
await test('a machine path that cannot be read as a file stops with an error, never off', () => {
  withHome(null, ({ env, file }) => { mkdirSync(file); assert.throws(() => readBuilderSandbox({ env }), { code: 'INVALID_CODEX_MODE' }) })
  withHome(null, ({ env, file, home }) => {
    symlinkSync(join(home, 'missing'), file)
    assert.deepEqual(readBuilderSandbox({ env }), { builderSandbox: 'on', source: 'default' })
  })
})
await test('a repository can force the sandbox on and can never turn it off', () => withHome('{"builderSandbox":"off"}', ({ env }) => {
  assert.deepEqual(readBuilderSandbox({ env, repoValue: 'on' }), { builderSandbox: 'on', source: 'repository' })
  assert.deepEqual(readBuilderSandbox({ env, repoValue: undefined }), { builderSandbox: 'off', source: 'machine' })
  for (const repoValue of ['off', '', null, false, 'ON', {}]) {
    assert.throws(() => readBuilderSandbox({ env, repoValue }), { code: 'INVALID_CODEX_MODE' }, JSON.stringify(repoValue))
  }
}))
await test('a broken machine file is reported even when the repository forces the sandbox on', () => {
  withHome('{', ({ env }) => assert.throws(() => readBuilderSandbox({ env, repoValue: 'on' }), { code: 'INVALID_CODEX_MODE' }))
})

await test('unsandboxed swaps the sandbox flag for the bypass flag and changes nothing else', () => {
  const plain = codexExecArgs(BASE), open = codexExecArgs({ ...BASE, unsandboxed: true })
  const at = plain.indexOf('--sandbox')
  assert.deepEqual(open, [...plain.slice(0, at), BYPASS, ...plain.slice(at + 2)])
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
    assert.throws(() => codexExecArgs({ ...BASE, ...extra, unsandboxed: true }), { code: 'INVALID_CODEX_EXEC_INPUT' })
  }
  for (const unsandboxed of ['true', 1, null, 'off', {}]) {
    assert.throws(() => codexExecArgs({ ...BASE, unsandboxed }), { code: 'INVALID_CODEX_EXEC_INPUT' }, JSON.stringify(unsandboxed))
  }
})
