// CP-09e2 acceptance (spec/contracts/codex-parity-cp-09.md, D129): autobuild and /build-app launch Codex
// through core's codexExecArgs and runCodexExec. Core gains the two things they need and keeps every
// existing caller unchanged. The launches themselves stay pinned by cp-09a and cp-09e1.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const { codexExecArgs, runCodexExec } = await import(pathToFileURL(resolve(ROOT, 'core/skills/native-runtime/codex-exec.mjs')))
const BASE = { sandbox: 'read-only', model: 'm', reasoningEffort: 'low' }
const temp = () => mkdtempSync(join(realpathSync(tmpdir()), 'cp09e2-'))

// A child that copies its stdin to a file, so a test sees exactly what it was sent.
function stub(dir) {
  const bin = join(dir, 'stub.mjs')
  writeFileSync(bin, `#!/usr/bin/env node\nimport { readFileSync, writeFileSync } from 'node:fs'\nwriteFileSync(process.env.STUB_OUT, readFileSync(0, 'utf8'))\n`)
  chmodSync(bin, 0o755)
  return bin
}

test('ignoreUserConfig: on by default and when true, left out only when false, refused when not a boolean', () => {
  assert.equal(codexExecArgs(BASE).filter(arg => arg === '--ignore-user-config').length, 1)
  assert.equal(codexExecArgs({ ...BASE, ignoreUserConfig: true }).filter(arg => arg === '--ignore-user-config').length, 1)
  const off = codexExecArgs({ ...BASE, ignoreUserConfig: false })
  assert.ok(!off.includes('--ignore-user-config'))
  assert.deepEqual(off, codexExecArgs(BASE).filter(arg => arg !== '--ignore-user-config'), 'nothing else changes')
  for (const bad of ['false', 0, null, 1]) {
    assert.throws(() => codexExecArgs({ ...BASE, ignoreUserConfig: bad }), /INVALID_CODEX_EXEC_INPUT/, String(bad))
  }
})

test('onSpawn runs once, with the child, before the prompt is written; its callback gets the write result', async () => {
  const dir = temp(), out = join(dir, 'stdin.txt')
  const seen = []
  const code = await runCodexExec(stub(dir), [], {
    cwd: dir, env: { PATH: process.env.PATH, STUB_OUT: out }, input: 'THE PROMPT', logFile: join(dir, 'log.jsonl'), timeoutMs: 30_000,
    onSpawn: child => {
      seen.push({ pid: typeof child.pid, ended: child.stdin.writableEnded })
      return error => seen.push({ written: error ?? null })
    },
  })
  assert.equal(code, 0)
  assert.deepEqual(seen, [{ pid: 'number', ended: false }, { written: null }])
  assert.equal(readFileSync(out, 'utf8'), 'THE PROMPT')
})

test('onSpawn may return nothing; a child that cannot start still resolves 127', async () => {
  const dir = temp()
  let calls = 0
  assert.equal(await runCodexExec(stub(dir), [], { cwd: dir, env: { PATH: process.env.PATH, STUB_OUT: join(dir, 'o') }, logFile: join(dir, 'a.jsonl'), timeoutMs: 30_000, onSpawn: () => { calls += 1 } }), 0)
  assert.equal(await runCodexExec(join(dir, 'missing'), [], { cwd: dir, env: {}, logFile: join(dir, 'b.jsonl'), timeoutMs: 30_000, onSpawn: () => { calls += 1 } }), 127)
  assert.equal(calls, 2)
})

test('an onSpawn that throws rejects with its error at once, and the child does not outlive it', async () => {
  const dir = temp(), pidFile = join(dir, 'pid')
  const bin = join(dir, 'sleeper.mjs')
  writeFileSync(bin, '#!/usr/bin/env node\nsetTimeout(() => {}, 60_000)\n')
  chmodSync(bin, 0o755)
  const started = Date.now()
  await assert.rejects(runCodexExec(bin, [], { cwd: dir, env: { PATH: process.env.PATH }, logFile: join(dir, 'log.jsonl'), timeoutMs: 60_000,
    onSpawn: child => { writeFileSync(pidFile, String(child.pid)); throw new Error('tracking failed') } }), /tracking failed/)
  assert.ok(Date.now() - started < 10_000, 'not held until the 60 s deadline')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  let alive = true
  for (let i = 0; i < 50 && alive; i++) {
    try { process.kill(pid, 0); await new Promise(r => setTimeout(r, 100)) } catch { alive = false }
  }
  assert.equal(alive, false, 'the child was killed')
})

test('an onSpawn that is not a function is refused before any file or process exists', async () => {
  const dir = temp()
  for (const bad of ['hook', {}, 1]) {
    await assert.rejects(runCodexExec(stub(dir), [], { cwd: dir, env: {}, logFile: join(dir, 'never.jsonl'), timeoutMs: 1000, onSpawn: bad }), /INVALID_CODEX_EXEC_INPUT/)
  }
  assert.equal(existsSync(join(dir, 'never.jsonl')), false)
})

test('autobuild builds and spawns Codex only through core', () => {
  const source = readFileSync(join(ROOT, 'graphs/autobuild/tool/lib/codex.mjs'), 'utf8')
  assert.match(source, /import \{[^}]*\bcodexExecArgs\b[^}]*\brunCodexExec\b[^}]*\} from ['"][./]*core\/skills\/native-runtime\/codex-exec\.mjs['"]/)
  assert.doesNotMatch(source, /\bspawn\(/, 'no spawner of its own')
  assert.doesNotMatch(source, /['"]--color['"]|['"]exec['"],\s*['"]--json['"]/, 'no argv builder of its own')
})

test('autobuild\'s session logs are owner-only, as core writes them', async () => {
  const { project, KIT } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/test-fixtures/project.mjs')))
  const { loadConfig } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/lib/config.mjs')))
  const { runCodex } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/lib/codex.mjs')))
  const root = project(['F-1'])
  const config = loadConfig(root, { AUTOBUILD_BACKEND: 'codex', AUTOBUILD_CODEX_BIN: join(KIT, 'test-fixtures', 'fake-codex.mjs') })
  const logFile = join(root, 'probe.jsonl')
  await runCodex(config, { role: 'probe', prompt: 'Reply OK.', logFile }) // its exit code is not the point here
  assert.equal(statSync(logFile).mode & 0o777, 0o600)
  assert.equal(statSync(`${logFile}.stderr`).mode & 0o777, 0o600)
})

test('a spawn that throws (an env value holding NUL) resolves 127 without calling onSpawn', async () => {
  const dir = temp()
  let calls = 0
  assert.equal(await runCodexExec(stub(dir), [], { cwd: dir, env: { BAD: 'a\0b' }, logFile: join(dir, 'log.jsonl'), timeoutMs: 30_000, onSpawn: () => { calls += 1 } }), 127)
  assert.equal(calls, 0)
})

test('autobuild refuses a Codex reasoning effort core cannot pass when it loads the config, not mid-run', async () => {
  const { project } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/test-fixtures/project.mjs')))
  const { loadConfig } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/lib/config.mjs')))
  const root = project(['F-1'])
  const file = join(root, 'autobuild.json')
  const base = JSON.parse(readFileSync(file, 'utf8'))
  for (const bad of ['High', 'x-high', 5, null]) {
    writeFileSync(file, JSON.stringify({ ...base, codex: { reasoningEffort: bad } }))
    assert.throws(() => loadConfig(root, { AUTOBUILD_BACKEND: 'codex' }), /codex\.reasoningEffort/, String(bad))
  }
  writeFileSync(file, JSON.stringify({ ...base, codex: { reasoningEffort: 'xhigh' } }))
  assert.equal(loadConfig(root, { AUTOBUILD_BACKEND: 'codex' }).codex.reasoningEffort, 'xhigh')
  writeFileSync(file, JSON.stringify({ ...base, codex: { reasoningEffort: 'High' } }))
  assert.doesNotThrow(() => loadConfig(root, { AUTOBUILD_BACKEND: 'claude' }), 'Claude never passes it to Codex')
})

test('autobuild still refuses a config with no subagent concurrency instead of dropping the flag', async () => {
  const { codexArgs } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/lib/codex.mjs')))
  const config = { model: 'm', probeModel: 'p', subagentModel: 's', codex: { reasoningEffort: 'low' }, frozen: [], writable: [] }
  // The probe's rules need nothing else from the config.
  assert.throws(() => codexArgs({ ...config, maxConcurrentSubagents: undefined }, { prompt: 'x', role: 'probe' }), /maxConcurrentSubagents/)
  assert.ok(codexArgs({ ...config, maxConcurrentSubagents: 2 }, { prompt: 'x', role: 'probe' }).args.includes('agents.max_concurrent_threads_per_session=2'))
})
