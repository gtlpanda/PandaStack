// An older registered gate whose path cannot be read must not hide the installed, trusted one.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { reviewGateArgs } from '../core/skills/native-runtime/codex-exec.mjs'
import { trustedReviewGate } from '../graphs/hunt/skills/bughunt/codex-hook.mjs'

const HOOK = fileURLToPath(new URL('../graphs/hunt/skills/bughunt/codex-hook.mjs', import.meta.url))
const FAKE_SERVER = fileURLToPath(new URL('../graphs/hunt/tests/fixtures/fake-codex-app-server.mjs', import.meta.url))
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'gate-unreadable-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))

await test('an older gate behind a symlink loop does not hide the trusted one', async () => {
  const home = join(WORK, 'home'), codexHome = join(home, '.codex'), codexBin = join(WORK, 'codex')
  const older = join(home, '.agents/skills/bughunt/gate.mjs'), installed = join(home, 'my skills/bughunt/gate.mjs')
  for (const dir of [codexHome, dirname(installed)]) mkdirSync(dir, { recursive: true })
  writeFileSync(installed, '')
  writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SERVER}" "$@"\n`, { mode: 0o755 })

  // Both gates are registered by the installer's own command, the older one first; only the installed one is trusted.
  for (const [verb, gate] of [['merge', older], ['merge', installed], ['trust', installed]]) {
    const r = spawnSync(process.execPath, [HOOK, verb, '--codex-home', codexHome, '--gate', gate], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, PANDASTACK_CODEX_BIN: codexBin } })
    assert.equal(r.status, 0, `${verb}: ${r.stderr}`)
  }

  // What Codex lists for the hook the session itself carries.
  const own = { key: '/<session-flags>/config.toml:pre_tool_use:0:0', source: 'sessionFlags', matcher: 'Bash', command: `node "${installed}" || exit 2`, currentHash: `sha256:${'b'.repeat(64)}` }
  const env = { HOME: home, PATH: process.env.PATH, FAKE_EXTRA_HOOKS: JSON.stringify([own]) }
  const lookup = () => trustedReviewGate({ codexBin, env, gateArgs: reviewGateArgs })
  const expected = { key: own.key, command: own.command, hash: own.currentHash }

  // With the older file simply gone, the trusted gate is found: the setup is sound.
  assert.deepEqual(await lookup(), expected)

  symlinkSync('.agents', join(home, '.agents'))
  assert.throws(() => statSync(older), { code: 'ELOOP' })
  const found = await lookup().catch(error => ({ error: error.message }))
  assert.deepEqual(found, expected, `an older gate that cannot be read hides the trusted one: ${found.error}`)
})
await test('a gate that cannot be read, alone, refuses with its path and the way out', async () => {
  const home = join(WORK, 'alone'), codexHome = join(home, '.codex'), gate = join(home, 'skills/bughunt/gate.mjs')
  mkdirSync(codexHome, { recursive: true })
  const merged = spawnSync(process.execPath, [HOOK, 'merge', '--codex-home', codexHome, '--gate', gate], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } })
  assert.equal(merged.status, 0, merged.stderr)
  symlinkSync('skills', join(home, 'skills'))
  await assert.rejects(trustedReviewGate({ codexBin: '/no/codex', env: { HOME: home, PATH: process.env.PATH }, gateArgs: reviewGateArgs }),
    error => error.message.includes(gate) && /cannot be read: ELOOP.*install\.sh --codex/.test(error.message))
})
