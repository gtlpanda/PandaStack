// The /dev host's stderr is its one JSON error line, or nothing (spec/contracts/codex-parity-cp-02e.md, Output), and
// dev-native reports the code on it. A builder sandbox note that cannot be saved in the run directory must not break that,
// and must still be readable: it goes beside the run directory. When that fails too, the edit worker does not start.
// Wiring proof on the fake codex, like tests/codex-worker-gate.test.mjs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { MODE_FILE } from '../core/skills/native-runtime/codex-mode.mjs'
import { DEV_NATIVE, FAKE_CODEX, INVOCATION_ID, NEW, ROOT, argsFile, calls, cliEnv, leafEnv,
  makeCase } from './dev-native-support.mjs'

// The host waits 30 minutes after a usage limit unless the working time left is under its floor (graph-host.mjs
// attemptFloorMs: 10 s plus the 1 s leaf margin). With 11 s in all, the first pause always ends the run.
const NO_WAIT_MS = 11000
const HOST_RUN = 'dev-20261222T010203Z-12345678'

// Settings that make the host write each note. The gate is not installed in these cases, so "off" is always refused.
const UNCLEAR = '{', OFF = '{"builderSandbox":"off"}'
const WHY = { [UNCLEAR]: /must be exactly .* sandbox stays on/,
  [OFF]: /edit worker was not started: the review gate cannot be found/ }

// The fake codex, with a change: every call first puts a directory at each of `blocked`, paths that start with the run
// directory, so the host cannot save a note there. With `limited`, the edit worker (the only workspace-write leaf) hits a
// usage limit.
function blockingCodex(codex, blocked, limited = false) {
  rmSync(codex, { force: true })
  writeFileSync(codex, `#!${process.execPath}
const { join } = require('node:path'), argv = process.argv
const after = name => argv[argv.indexOf(name) + 1]
const runDir = join(after('--output-last-message'), '../..')
for (const end of ${JSON.stringify(blocked)}) require('node:fs').mkdirSync(runDir + end, { recursive: true })
if (!${limited} || after('--sandbox') !== 'workspace-write') require(${JSON.stringify(FAKE_CODEX)})
else {
  process.stdin.resume()
  process.stdin.on('end', () => {
    const error = { message: "You've hit your usage limit. Try again later." }
    process.stdout.write(JSON.stringify({ type: 'turn.failed', error }) + '\\n')
    process.exitCode = 1
  })
}
`)
  chmodSync(codex, 0o755)
}

function caseWith(setting, blocked, limited) {
  const c = makeCase(), home = join(c.dir, 'owner'), file = join(home, MODE_FILE)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, setting)
  blockingCodex(c.codex, blocked, limited)
  return { ...c, home }
}

function start(c, args) {
  return new Promise(done => {
    const child = spawn(process.execPath, args, { env: { ...cliEnv(c), HOME: c.home }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', code => done({ code, stdout, stderr }))
  })
}

// The host by itself, as dev-native starts it, so its own stderr can be read.
async function host(c) {
  const runDir = join(c.state, 'native-runs', HOST_RUN), file = join(c.dir, 'host.json')
  mkdirSync(dirname(runDir), { recursive: true })
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, installationRoot: ROOT, workflowId: 'dev-build', offeringId: 'dev',
    invocationId: HOST_RUN, args: { repo: c.repo, task: NEW.task, approval: 'advisor' }, runDir, codexBin: c.codex,
    cwd: c.repo, env: leafEnv(c), timeoutMs: 60000, maxConcurrentSubagents: 1 }))
  return { ...await start(c, [join(dirname(DEV_NATIVE), 'dev-host.mjs'), '--args-file', file]), runDir }
}
const editWorkers = c => calls(c).filter(call => call.role === 'implementer').length

await test('a usage-limit pause keeps its own code when the builder sandbox note cannot be saved', async () => {
  const c = caseWith(UNCLEAR, ['/builder-sandbox.txt'], true)
  const r = await start(c, [DEV_NATIVE, 'run', '--args-file', argsFile(c, { ...NEW, timeoutMs: NO_WAIT_MS })])
  assert.deepEqual([r.code, r.stdout], [3, ''], `the run did not end on the usage limit: stderr ${r.stderr.trim()}`)
  const { error, invocationId } = JSON.parse(r.stderr)
  assert.match(invocationId, INVOCATION_ID)
  const runDir = join(c.state, 'native-runs', invocationId)
  assert.ok(statSync(join(runDir, 'builder-sandbox.txt')).isDirectory(), 'the note cannot be saved')
  assert.equal(error, 'USAGE_LIMIT_PAUSED',
    `dev-native lost the host's own error code: exit ${r.code}, stderr ${r.stderr.trim()}`)
  assert.match(readFileSync(`${runDir}.builder-sandbox.txt`, 'utf8'), WHY[UNCLEAR])
})

const NOTES = [[UNCLEAR, 'builder-sandbox.txt', 'done', 1], [OFF, 'builder-refused.txt', 'escalate', 0]]
for (const [setting, name, status, started] of NOTES) {
  await test(`${name} that cannot be saved is readable beside the run directory, and stderr stays empty`, async () => {
    const c = caseWith(setting, [`/${name}`]), r = await host(c), beside = `${r.runDir}.${name}`
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, JSON.stringify({ status }) + '\n', ''])
    assert.match(readFileSync(beside, 'utf8'), WHY[setting])
    assert.match(readFileSync(beside, 'utf8'), new RegExp(`${name} could not be written: EISDIR`))
    assert.equal(statSync(beside).mode & 0o777, 0o600)
    assert.equal(editWorkers(c), started)
  })
  await test(`${name} that cannot be saved in either place stops the edit worker, and stderr stays empty`, async () => {
    const c = caseWith(setting, [`/${name}`, `.${name}`]), r = await host(c)
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '{"status":"escalate"}\n', ''])
    assert.equal(editWorkers(c), 0)
    // An unsaved sandbox reason stops the worker, so the refusal carries it.
    if (setting === UNCLEAR) assert.match(readFileSync(join(r.runDir, 'builder-refused.txt'), 'utf8'), WHY[UNCLEAR])
  })
}

await test('a note that can be saved in the run directory is saved only there', async () => {
  const c = caseWith(UNCLEAR, []), r = await host(c)
  assert.deepEqual([r.code, r.stderr], [0, ''])
  assert.match(readFileSync(join(r.runDir, 'builder-sandbox.txt'), 'utf8'), WHY[UNCLEAR])
  assert.equal(statSync(`${r.runDir}.builder-sandbox.txt`, { throwIfNoEntry: false }), undefined)
})
