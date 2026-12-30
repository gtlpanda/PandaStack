// /dev on Codex when its host ends CHECKPOINT_UNCERTAIN: a save still open at the deadline can finish while the host
// closes, and then nothing is held. dev-native asks the store (qa-loop's nothingHeld), runs the same invocation once
// more, and says what to run if that ends the same way. A held call, a lock or an unreadable store stays a person's.
// The first case is the real host and store on the fake codex; the others put a stub in this file's own copied tree.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { DEV_NATIVE, INVOCATION_ID, NEW, ROOT, SOURCE, argsFile, assertError, assertReport, cliEnv, makeCase, order,
  state } from './dev-native-support.mjs'

const hostRuns = c => existsSync(join(c.dir, 'hosts')) ? readFileSync(join(c.dir, 'hosts'), 'utf8').length : 0
function start(c, file, env) {
  const child = spawn(process.execPath, [DEV_NATIVE, 'run', '--args-file', file], { env: { ...cliEnv(c), ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  return { child, done: new Promise(done => child.on('close', code => done({ code, stdout, stderr }))) }
}

await test('a save that outlasts the run: /dev finishes the same invocation by itself, and every leaf is called once', async () => {
  const c = makeCase()
  // Up to the plan only: each host run has 20 s, and the second must fit in it on a loaded machine too.
  const r = await start(c, argsFile(c, { ...NEW, approval: 'human', timeoutMs: 20000 }), { SLOW_SAVE_DIR: c.dir, SLOW_SAVE_HOSTS: '1',
    NODE_OPTIONS: `--import=${JSON.stringify(join(SOURCE, 'tests/fixtures/slow-checkpoint-save.mjs'))}` }).done
  assert.equal(hostRuns(c), 2, `the host ran twice; dev-native said ${r.stderr}`)
  assertReport(c, r, 'plan-ready')
  assert.deepEqual(order(c), ['planner', 'advisor'])
})

// The stub host: one entry of the plan per run. It leaves the entry's checkpoint files and ends with its error code;
// with `waits` it does so only when it is told to stop, as the real host does.
const HOST = join(dirname(DEV_NATIVE), 'dev-host.mjs')
writeFileSync(HOST, `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = process.env.DEV_STUB_DIR, { runDir, invocationId } = JSON.parse(readFileSync(process.argv[3], 'utf8'))
const plan = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'))
const end = () => {
  mkdirSync(runDir, { recursive: true })
  if (step.store === 'a file') writeFileSync(join(runDir, 'checkpoints'), '')
  else if (step.store) mkdirSync(join(runDir, 'checkpoints'), { recursive: true, mode: 0o700 })
  for (const [name, text] of Object.entries(step.store === 'a file' ? {} : step.store ?? {})) writeFileSync(join(runDir, 'checkpoints', name), text, { mode: 0o600 })
  process.stderr.write(JSON.stringify({ error: step.error }) + '\\n')
  process.exit(3)
}
if (JSON.stringify(plan).includes('waits')) for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, end)
appendFileSync(join(dir, 'hosts'), '.')
appendFileSync(join(dir, 'ids'), invocationId + '\\n')
const step = plan[Math.min(readFileSync(join(dir, 'hosts'), 'utf8').length, plan.length) - 1]
if (step.waits) setTimeout(() => { step.error = 'STOP_NOT_PASSED_ON'; end() }, 20000)
else end()
`)

const row = (digit, state, extra = {}) => {
  const callId = 'nr-' + digit.repeat(64)
  return { [`${callId}.json`]: JSON.stringify({ version: 1, callId, binding: { callId }, state, ...extra }) }
}
const saved = row('a', 'returned', { completion: { outcome: 'returned', wire: { json: '{}' }, usage: null, receipt: {} } })
const uncertain = store => ({ error: 'CHECKPOINT_UNCERTAIN', store })

// With DEV_STUB_STOP, the question to the store first sends its parent, dev-native, the signal a person's stop would.
const RECONCILE = join(ROOT, 'core/skills/native-runtime/graph-reconcile.mjs')
renameSync(RECONCILE, `${RECONCILE}.real.mjs`)
writeFileSync(RECONCILE, `import { spawnSync } from 'node:child_process'
if (process.env.DEV_STUB_STOP) process.kill(process.ppid, process.env.DEV_STUB_STOP)
process.exitCode = spawnSync(process.execPath, [import.meta.filename + '.real.mjs', ...process.argv.slice(2)], { stdio: 'inherit' }).status
`)

// Runs dev-native over `plan`; returns its result and the one invocation every host run was given.
async function stubbed(plan, during = () => {}, env = {}) {
  const c = makeCase(), file = argsFile(c, NEW)
  writeFileSync(join(c.dir, 'plan.json'), JSON.stringify(plan))
  const run = start(c, file, { DEV_STUB_DIR: c.dir, ...env })
  await during(c, run.child)
  const r = await run.done
  const ids = [...new Set(readFileSync(join(c.dir, 'ids'), 'utf8').trim().split('\n'))]
  assert.equal(ids.length, 1, 'one invocation')
  assert.match(ids[0], INVOCATION_ID)
  assert.ok(!state(c).includes('ledger.json'), 'no ledger is saved')
  return { r, runs: hostRuns(c), id: ids[0], file }
}
const toRun = ({ id, file }) => ({ invocationId: id,
  hint: `set "invocationId" to "${id}" in the args file, then: node ${DEV_NATIVE} run --args-file ${file}` })

await test('nothing held twice: exit 3 UNCERTAIN_NOTHING_HELD, naming the invocation and what to run, never a third run', async () => {
  const s = await stubbed([uncertain(saved)])
  assertError(s.r, 3, 'UNCERTAIN_NOTHING_HELD', toRun(s))
  assert.equal(s.runs, 2)
})

await test('a held call, a lock, or a store that is missing or cannot be read: CHECKPOINT_UNCERTAIN as before, and nothing more runs', async () => {
  const stores = { 'a saved call beside a held one': { ...saved, ...row('b', 'prepared') }, uncertain: row('a', 'uncertain', { code: 'RUNTIME_ABORTED' }),
    corrupt: { ...saved, [`nr-${'b'.repeat(64)}.json`]: 'not json' }, missing: undefined, unreadable: 'a file',
    lock: { ...saved, '.lock': JSON.stringify({ nonce: 'b'.repeat(64), pid: process.pid }) + '\n' } }
  for (const [label, store] of Object.entries(stores)) {
    const s = await stubbed([uncertain(store)])
    assert.equal(s.runs, 1, label)
    assertError(s.r, 3, 'CHECKPOINT_UNCERTAIN', { invocationId: s.id })
  }
})

await test('the one more run is reported as any run, and another error never gets one', async () => {
  const held = await stubbed([uncertain(saved), uncertain(row('a', 'prepared'))])
  assertError(held.r, 3, 'CHECKPOINT_UNCERTAIN', { invocationId: held.id })
  assert.equal(held.runs, 2)
  const other = await stubbed([{ error: 'RUNTIME_ABORTED', store: saved }])
  assertError(other.r, 3, 'RUNTIME_ABORTED', { invocationId: other.id })
  assert.equal(other.runs, 1)
})

await test('a run a person stopped is not started again: it says what to run', async () => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const s = await stubbed([{ ...uncertain(saved), waits: true }, uncertain(saved)], async (c, child) => {
      for (const end = Date.now() + 30000; hostRuns(c) === 0 && Date.now() < end;) await new Promise(done => setTimeout(done, 20))
      child.kill(signal)
    })
    assertError(s.r, 3, 'UNCERTAIN_NOTHING_HELD', toRun(s))
    assert.equal(s.runs, 1, signal)
  }
})

await test('a stop while the store is asked starts no other run either, and still says what to run', async () => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const s = await stubbed([uncertain(saved)], undefined, { DEV_STUB_STOP: signal })
    assertError(s.r, 3, 'UNCERTAIN_NOTHING_HELD', toRun(s))
    assert.equal(s.runs, 1, signal)
  }
})
