// A Codex launch without a sandbox leaves its own new record, `<log>.<time>-<id>.unsandboxed`, saved before the session
// starts. No launch ever changes or removes a file that was already there, except the logs it is told to write.
import { test } from '../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexExecArgs, runCodexExec } from '../core/skills/native-runtime/codex-exec.mjs'

const BASE = { sandbox: 'workspace-write', model: 'm', reasoningEffort: 'high' }
const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
const SAFE = codexExecArgs(BASE), OPEN = codexExecArgs({ ...BASE, unsandboxed: true, reviewGate: { key: '/<session-flags>/config.toml:pre_tool_use:0:0', command: 'node "/h/bughunt/gate.mjs" || exit 2', hash: `sha256:${'a'.repeat(64)}` } })
const RECORD = /^log\.jsonl\.\d+-[0-9a-f]{8}\.unsandboxed$/
const ROOT_USER = process.getuid?.() === 0
// The stub leaves `ran` behind, and `seen` when a record was already there as it started.
async function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-mode-record-')), logFile = join(dir, 'log.jsonl'), bin = join(dir, 'codex')
  try {
    writeFileSync(bin, '#!/bin/sh\ntouch ran\nfor f in log.jsonl.*.unsandboxed; do [ -f "$f" ] && touch seen; done\necho new\nexit 0\n'); chmodSync(bin, 0o755)
    const launch = (args, extra = {}) => runCodexExec(bin, args, { cwd: dir, env: { PATH: process.env.PATH }, logFile, timeoutMs: 30_000, ...extra })
    await fn({ dir, launch, logFile, records: () => readdirSync(dir).filter(f => RECORD.test(f)).sort(),
      read: name => readFileSync(join(dir, name), 'utf8'), ran: () => existsSync(join(dir, 'ran')) })
  } finally { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }) }
}

await test('an unsandboxed launch is recorded before it starts, owner-only, with its time', () => fixture(async ({ dir, launch, records, read }) => {
  assert.equal(await launch(OPEN), 0)
  assert.ok(existsSync(join(dir, 'seen')))
  const [name, ...more] = records()
  assert.deepEqual(more, [])
  assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
  assert.match(read(name), /^\d{4}-\d\d-\d\dT[\d:.]+Z\n$/)
}))
await test('a sandboxed launch leaves no record and no other new file', () => fixture(async ({ dir, launch }) => {
  assert.equal(await launch(SAFE), 0)
  assert.deepEqual(readdirSync(dir).sort(), ['codex', 'log.jsonl', 'log.jsonl.stderr', 'ran'])
}))
await test('every spelling Codex accepts that turns the sandbox off is recorded', () => fixture(async ({ launch, records }) => {
  const full = 'danger-full-access'
  const off = [['--sandbox', full], [`--sandbox=${full}`], ['-s', full], [`-s=${full}`], [`-s${full}`], [BYPASS], ['--yolo'],
    ['-c', `sandbox_mode="${full}"`], ['-c', `sandbox_mode=${full}`], ['--config', `sandbox_mode = '${full}'`], [`--config=sandbox_mode="${full}"`], [`-csandbox_mode="${full}"`],
    ['-c', `profiles.x.sandbox_mode="${full}"`],
    // A mode that is not one of the two known ones is recorded too: a record too many, never one too few.
    ['--sandbox', 'something-new'], ['--sandbox']]
  for (const [i, args] of off.entries()) {
    assert.equal(await launch(['exec', ...args]), 0)
    assert.equal(records().length, i + 1, args.join(' '))
  }
}))
await test('a sandboxed launch, however it is spelled, is not recorded', () => fixture(async ({ launch, records }) => {
  for (const args of [['--sandbox', 'read-only'], ['--sandbox=workspace-write'], ['-s', 'read-only'], ['-s=workspace-write'], ['-sread-only'],
    ['-c', 'sandbox_mode="read-only"'], ['--sandbox', 'read-only', '-c', 'sandbox_workspace_write.network_access=true'], ['--skip-git-repo-check'],
    // After `--` everything is prompt text.
    ['--sandbox', 'read-only', '--', BYPASS, '--sandbox=danger-full-access'], ['--model', 'danger-full-access', '--sandbox', 'read-only']]) {
    assert.equal(await launch(['exec', ...args]), 0)
    assert.deepEqual(records(), [], args.join(' '))
  }
}))
await test('the record can be read by its owner whatever the umask, and by no one else', () => fixture(async ({ launch, records, read, dir }) => {
  for (const mask of [0o400, 0o777, 0o000]) {
    const seen = new Set(records()), before = process.umask(mask)
    try { assert.equal(await launch(OPEN), 0) } finally { process.umask(before) }
    const [name] = records().filter(n => !seen.has(n))
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, mask.toString(8))
    assert.match(read(name), /^\d{4}-/)
  }
}))
await test('a file of the caller\'s named <log>.unsandboxed is never touched, sandboxed or not', () => fixture(async ({ launch, logFile, read }) => {
  writeFileSync(`${logFile}.unsandboxed`, 'a retained log\n')
  for (const args of [SAFE, OPEN]) {
    assert.equal(await launch(args), 0)
    assert.equal(read('log.jsonl.unsandboxed'), 'a retained log\n')
  }
}))
await test('earlier records survive every later launch on the same log', () => fixture(async ({ launch, records, read }) => {
  await launch(OPEN)
  const [first] = records(), text = read(first)
  await launch(SAFE)
  assert.deepEqual(records(), [first])
  await launch(OPEN)
  assert.equal(records().length, 2)
  assert.equal(read(first), text)
}))
await test('a launch whose log cannot be opened keeps the old log and its record', () => fixture(async ({ launch, logFile, records, read, dir }) => {
  if (ROOT_USER) return // root ignores the read-only mode
  await launch(OPEN)
  const [first] = records(), record = read(first), log = read('log.jsonl')
  rmSync(join(dir, 'ran')); chmodSync(logFile, 0o400)
  for (const args of [SAFE, OPEN]) {
    await assert.rejects(launch(args))
    assert.deepEqual([read(first), read('log.jsonl')], [record, log])
  }
}))
await test('an unsandboxed launch that cannot be recorded does not start, and changes nothing', () => fixture(async ({ dir, launch, logFile, read, ran }) => {
  if (ROOT_USER) return
  writeFileSync(logFile, 'old log\n'); writeFileSync(`${logFile}.1-aaaaaaaa.unsandboxed`, 'old record\n')
  const before = readdirSync(dir).sort()
  chmodSync(dir, 0o500)
  await assert.rejects(launch(OPEN))
  assert.deepEqual([ran(), readdirSync(dir).sort(), read('log.jsonl'), read('log.jsonl.1-aaaaaaaa.unsandboxed')], [false, before, 'old log\n', 'old record\n'])
}))
await test('a launch already stopped starts nothing and records nothing', () => fixture(async ({ launch, records, ran }) => {
  assert.equal(await launch(OPEN, { signal: AbortSignal.abort() }), 130)
  assert.deepEqual([records(), ran()], [[], false])
}))
await test('an endpoint address that contains the setting\'s name is not read as the setting', () => fixture(async ({ launch, records }) => {
  for (const baseUrl of ['https://gateway.example/api.sandbox_mode=read-only/v1', 'https://gateway.example/api.sandbox_mode=danger-full-access/v1', 'https://gateway.example/sandbox_mode=x']) {
    const args = codexExecArgs({ ...BASE, endpoint: { name: 'gateway', baseUrl } })
    assert.ok(args.some(arg => arg.includes(baseUrl)))
    assert.equal(await launch(args), 0)
    assert.deepEqual(records(), [], baseUrl)
  }
}))
await test('a config value that is not plain text and names the setting is recorded', () => fixture(async ({ launch, records }) => {
  const off = ['profiles={x.sandbox_mode="danger-full-access"}', 'profiles.x={sandbox_mode="danger-full-access"}', '"a=b".sandbox_mode="danger-full-access"', 'x="a".sandbox_mode="danger-full-access"']
  for (const [i, value] of off.entries()) {
    assert.equal(await launch(['exec', '-c', value]), 0)
    assert.equal(records().length, i + 1, value)
  }
}))
await test('a launch that never started leaves no record, and earlier files as they were', () => fixture(async ({ dir, launch, logFile, records, read, ran }) => {
  await launch(OPEN)
  const [first] = records(), record = read(first), log = read('log.jsonl')
  rmSync(join(dir, 'ran'))
  if (!ROOT_USER) { // root ignores the read-only mode
    chmodSync(logFile, 0o400)
    await assert.rejects(launch(OPEN))
    assert.deepEqual([records(), read(first), read('log.jsonl'), ran()], [[first], record, log, false])
    chmodSync(logFile, 0o600)
  }
  rmSync(join(dir, 'codex'))
  assert.equal(await launch(OPEN), 127)
  assert.deepEqual([records(), read(first), ran()], [[first], record, false])
}))
await test('a session that started keeps its record when it fails or its caller\'s hook throws', () => fixture(async ({ dir, launch, records }) => {
  await assert.rejects(launch(OPEN, { onSpawn: () => { throw new Error('tracking failed') } }), /tracking failed/)
  assert.equal(records().length, 1)
  writeFileSync(join(dir, 'codex'), '#!/bin/sh\nexit 127\n')
  assert.equal(await launch(OPEN), 127)
  assert.equal(records().length, 2)
}))
await test('a record whose permissions cannot be set is removed, and the launch does not start', () => fixture(async ({ launch, logFile, records, read, ran }) => {
  writeFileSync(logFile, 'old log\n')
  const real = fs.fchmodSync
  fs.fchmodSync = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }) }; syncBuiltinESMExports()
  try { await assert.rejects(launch(OPEN), /not permitted/) } finally { fs.fchmodSync = real; syncBuiltinESMExports() }
  assert.deepEqual([records(), ran(), read('log.jsonl')], [[], false, 'old log\n'])
}))
