// G4 part 2 (D135, spec/contracts/g4-limit-pause.md "Part 2"): after a usage-limit pause the graph host waits,
// then runs the same invocation again in-process. The attempt is the probe; the store is closed while it waits;
// timeoutMs bounds working time only; the wait has its own cap; an abort ends a wait at once, still resumable.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, completion, pass, review } from '../native-runtime/nr-02-runtime-support.mjs'

const HOST = resolve(ROOT, 'core/skills/native-runtime/graph-host.mjs')
const load = rel => import(pathToFileURL(resolve(ROOT, rel)).href)
const host = async options => (await load('core/skills/native-runtime/graph-host.mjs')).runGraphHost(options)

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'g4-limit-wait-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const limited = req => ({ outcome: 'failed', code: 'USAGE_LIMIT', usage: null, receipt: { ...req.selection, invocationId: 'fake-' + req.callId } })

// harness-repair on a fake provider: checker, reviewer, qa-auditor. The reviewer is limited for its first `times`
// calls; `checkerMs` delays the first checker; a reviewer call past `hangAfter` hangs until its signal aborts and
// calls `onHang` first. Each reviewer call records its time and the deadline the runtime gave it.
function fakeProvider({ times = Infinity, checkerMs = 0, slowMs = 0, hangAfter = Infinity, onHang = () => {} } = {}) {
  const state = { calls: [], reviewerAt: [], deadlines: [] }
  state.provider = {
    async runLeaf(req) {
      state.calls.push(req.agentType)
      if (req.agentType === 'checker' && checkerMs && count(state.calls, 'checker') === 1) await new Promise(done => setTimeout(done, checkerMs))
      if (req.agentType === 'reviewer') {
        state.reviewerAt.push(Date.now())
        state.deadlines.push(req.deadlineMs)
        const n = state.reviewerAt.length
        if (n > hangAfter) {
          // A well-behaved provider: settles on its signal, including one already aborted.
          const settled = new Promise(done => {
            if (req.signal.aborted) done(limited(req))
            else req.signal.addEventListener('abort', () => done(limited(req)), { once: true })
          })
          onHang(n)
          return settled
        }
        if (n <= times) {
          if (n === 1 && slowMs) await new Promise(done => setTimeout(done, slowMs))
          return limited(req)
        }
      }
      return completion(req, req.agentType === 'checker' ? pass() : review())
    },
  }
  return state
}
const optionsFor = (dir, provider, patch = {}) => ({ installationRoot: ROOT, workflowId: 'harness-repair', offeringId: 'dev',
  invocationId: 'inv-wait', args: { repo: join(dir, 'repo') }, runDir: join(dir, 'run'), provider, timeoutMs: 30000,
  maxConcurrentSubagents: 1, ...patch })
const lockOf = dir => join(dir, 'run', 'checkpoints', '.lock')
const count = (calls, type) => calls.filter(c => c === type).length
async function until(check, what, ms = 20000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(done => setTimeout(done, 10))
  }
}
// Starts the host and resolves once its first attempt has ended and it is waiting: one reviewer call made and the
// run lock released. A store left open through the wait would make the second attempt come first, and fail this.
async function startAndReachWait(dir, fake, options) {
  const run = { settled: false }
  run.outcome = host(options).then(outcome => { run.settled = true; return outcome })
  await until(() => fake.reviewerAt.length >= 1 && existsSync(join(dir, 'run', 'checkpoints')), 'the first limited call')
  await until(() => !existsSync(lockOf(dir)) || fake.reviewerAt.length > 1 || run.settled, 'the wait')
  assert.equal(fake.reviewerAt.length, 1, 'the lock was released before any second attempt')
  assert.equal(run.settled, false, 'the host is waiting, not finished')
  return run
}

test('defaults: every 30 minutes, for up to 26 hours (autobuild\'s); the working-time floor is 10 s or a quarter of timeoutMs', async () => {
  const { LIMIT_WAIT_DEFAULTS, attemptFloorMs } = await load('core/skills/native-runtime/graph-host.mjs')
  assert.deepEqual(LIMIT_WAIT_DEFAULTS, { everyMs: 1800000, maxMs: 93600000 })
  assert.deepEqual([3000, 40000, 60000, 10800000].map(ms => attemptFloorMs(ms)), [10000, 10000, 15000, 2700000])
})

test('with no limitWait the host waits by default (it is still waiting well after the attempt), and an abort ends it', async t => {
  const dir = tempDir(t)
  const controller = new AbortController()
  const fake = fakeProvider()
  const run = await startAndReachWait(dir, fake, optionsFor(dir, fake.provider, { signal: controller.signal }))
  await new Promise(done => setTimeout(done, 300))
  assert.equal(run.settled, false, 'maxMs 0 would have returned at once')
  controller.abort()
  assert.deepEqual(await run.outcome, { exitCode: 3, error: 'USAGE_LIMIT_PAUSED' })
})

test('a limit that clears: the host waits, sends the deferred leaf again on the same invocation, and finishes', async t => {
  const dir = tempDir(t)
  const fake = fakeProvider({ times: 2 })
  const outcome = await host(optionsFor(dir, fake.provider, { limitWait: { everyMs: 60, maxMs: 1000 } }))
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome))
  assert.equal(outcome.status, 'done')
  assert.equal(JSON.parse(readFileSync(join(dir, 'run', 'result.json'), 'utf8')).invocationId, 'inv-wait')
  // The checker returned once and replayed after; the reviewer was the probe, every everyMs.
  assert.deepEqual([count(fake.calls, 'checker'), count(fake.calls, 'reviewer'), count(fake.calls, 'qa-auditor')], [1, 3, 1])
  for (let i = 1; i < fake.reviewerAt.length; i++) assert.ok(fake.reviewerAt[i] - fake.reviewerAt[i - 1] >= 55, 'waited everyMs')
  assert.equal(existsSync(lockOf(dir)), false)
})

test('the wait cap: still limited when another wait would pass maxMs ends USAGE_LIMIT_PAUSED; maxMs 0 never waits', async t => {
  const capped = fakeProvider()
  const dir = tempDir(t)
  assert.deepEqual(await host(optionsFor(dir, capped.provider, { limitWait: { everyMs: 30, maxMs: 70 } })), { exitCode: 3, error: 'USAGE_LIMIT_PAUSED' })
  assert.equal(count(capped.calls, 'reviewer'), 3, 'one attempt, then two waits of 30 ms within 70')
  assert.equal(existsSync(join(dir, 'run', 'result.json')), false)
  const once = fakeProvider()
  assert.deepEqual(await host(optionsFor(tempDir(t), once.provider, { limitWait: { everyMs: 1, maxMs: 0 } })), { exitCode: 3, error: 'USAGE_LIMIT_PAUSED' })
  assert.equal(count(once.calls, 'reviewer'), 1)
})

test('while it waits the store is closed: no lock, nothing held, so a crash then holds nothing', async t => {
  const dir = tempDir(t)
  const { inspectCheckpoints } = await load('core/skills/native-runtime/checkpoint-store.mjs')
  const fake = fakeProvider({ times: 1 })
  const run = await startAndReachWait(dir, fake, optionsFor(dir, fake.provider, { limitWait: { everyMs: 1500, maxMs: 5000 } }))
  const report = await inspectCheckpoints({ dir: join(dir, 'run', 'checkpoints') })
  assert.equal(report.lock, null)
  assert.deepEqual(report.rows.map(r => r.state).sort(), ['deferred', 'returned'])
  assert.equal((await run.outcome).status, 'done')
})

test('another process takes the run directory during the wait: the run ends exit 4 OWNER_BUSY', async t => {
  const dir = tempDir(t)
  const { createFileCheckpointStore } = await load('core/skills/native-runtime/checkpoint-store.mjs')
  const fake = fakeProvider({ times: 1 })
  const run = await startAndReachWait(dir, fake, optionsFor(dir, fake.provider, { limitWait: { everyMs: 1500, maxMs: 5000 } }))
  const other = await createFileCheckpointStore({ dir: join(dir, 'run', 'checkpoints') })
  t.after(() => other.close())
  assert.deepEqual(await run.outcome, { exitCode: 4, error: 'OWNER_BUSY' })
  assert.equal(count(fake.calls, 'reviewer'), 1, 'nothing was sent again')
})

test('an abort during the wait ends it at once as USAGE_LIMIT_PAUSED, resumable, with no timer or listener left', async t => {
  const dir = tempDir(t)
  const controller = new AbortController()
  const fake = fakeProvider()
  const timers = () => process.getActiveResourcesInfo().filter(r => r === 'Timeout').length
  const before = timers()
  const run = await startAndReachWait(dir, fake, optionsFor(dir, fake.provider, { limitWait: { everyMs: 60000, maxMs: 600000 }, signal: controller.signal }))
  const aborted = Date.now()
  controller.abort()
  assert.deepEqual(await run.outcome, { exitCode: 3, error: 'USAGE_LIMIT_PAUSED' })
  assert.ok(Date.now() - aborted < 2000, 'the 60 s wait ended at the abort')
  assert.ok(timers() <= before, 'the wait left no timer behind')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'no abort listener left')
  // Still resumable: the same invocation, limit gone, finishes.
  const after = fakeProvider({ times: 0 })
  assert.equal((await host(optionsFor(dir, after.provider, { limitWait: { everyMs: 1, maxMs: 0 } }))).status, 'done')
  assert.equal(count(after.calls, 'checker'), 0, 'the checker replayed')
})

test('an abort during a later attempt keeps the runtime\'s own code, not USAGE_LIMIT_PAUSED', async t => {
  const dir = tempDir(t)
  const controller = new AbortController()
  // First attempt: limited. Second attempt: the reviewer hangs, and the abort comes from inside it.
  const fake = fakeProvider({ times: 1, hangAfter: 1, onHang: () => controller.abort() })
  const outcome = await host(optionsFor(dir, fake.provider, { limitWait: { everyMs: 50, maxMs: 1000 }, signal: controller.signal }))
  assert.equal(count(fake.calls, 'reviewer'), 2, 'the abort came during the second attempt')
  assert.equal(outcome.exitCode, 3)
  assert.ok(['RUNTIME_ABORTED', 'CHECKPOINT_UNCERTAIN', 'DISPATCH_UNCERTAIN'].includes(outcome.error), outcome.error)
})

test('timeoutMs bounds working time: a later attempt\'s deadline is less only the earlier attempt\'s work, not the wait', async t => {
  // The first attempt works at least 1.5 s (a slow checker); then a 4 s wait. A deadline counting the wait would be
  // at least 5.5 s short of timeoutMs; one resetting each attempt would be short by only the time to the reviewer.
  const fake = fakeProvider({ times: 1, checkerMs: 1500 })
  const outcome = await host(optionsFor(tempDir(t), fake.provider, { timeoutMs: 120000, limitWait: { everyMs: 4000, maxMs: 10000 } }))
  assert.equal(outcome.status, 'done', JSON.stringify(outcome))
  const short = 120000 - (fake.deadlines[1] - fake.reviewerAt[1])
  assert.ok(short >= 1500, `the second attempt's deadline excludes the first attempt's work (short by ${short} ms)`)
  assert.ok(short < 5500, `the wait was not counted (short by ${short} ms)`)
})

test('below the working-time floor after a paused attempt, the run stops paused for a rerun with full time', async t => {
  // A 12 s bound has a 10 s floor: the first attempt works 2.5 s before its limit, leaving 9.5 s, so no wait.
  const slow = fakeProvider({ slowMs: 2500 })
  assert.deepEqual(await host(optionsFor(tempDir(t), slow.provider, { timeoutMs: 12000, limitWait: { everyMs: 50, maxMs: 5000 } })),
    { exitCode: 3, error: 'USAGE_LIMIT_PAUSED' })
  assert.equal(count(slow.calls, 'reviewer'), 1)
})

test('limitWait is checked: any other shape is exit 1 INVALID_HOST_INPUT before anything runs (library and CLI)', async t => {
  const bad = [null, 'x', 5, [], {}, { everyMs: 1 }, { maxMs: 0 }, { everyMs: 0, maxMs: 0 }, { everyMs: 1.5, maxMs: 0 },
    { everyMs: 1, maxMs: -1 }, { everyMs: 86400001, maxMs: 0 }, { everyMs: 1, maxMs: 604800001 }, { everyMs: 1, maxMs: 0, extra: 1 },
    { everyMs: '1', maxMs: 0 }]
  for (const limitWait of bad) {
    const dir = tempDir(t)
    const fake = fakeProvider()
    assert.deepEqual(await host(optionsFor(dir, fake.provider, { limitWait })), { exitCode: 1, error: 'INVALID_HOST_INPUT' }, JSON.stringify(limitWait))
    assert.deepEqual(fake.calls, [])
    assert.equal(existsSync(join(dir, 'run')), false)
  }
  const dir = tempDir(t)
  const file = join(dir, 'args.json')
  writeFileSync(file, JSON.stringify({ ...cliArgs(dir, join(dir, 'no-codex')), limitWait: { everyMs: 0, maxMs: 0 } }))
  const refused = spawnSync(process.execPath, [HOST, '--args-file', file], { encoding: 'utf8', timeout: 120000 })
  assert.equal(refused.status, 1)
  assert.equal(refused.stderr, '{"error":"INVALID_HOST_INPUT"}\n')
})

// The host CLI end to end, on the real Codex provider with a fake `codex` that always reports a usage limit.
const cliArgs = (dir, codexBin, limitWait) => ({ schemaVersion: 1, installationRoot: ROOT, workflowId: 'harness-repair', offeringId: 'dev',
  invocationId: 'inv-cli', args: { repo: join(dir, 'repo') }, runDir: join(dir, 'run'), timeoutMs: 120000, maxConcurrentSubagents: 1,
  codexBin, cwd: dir, env: { PATH: '/usr/bin:/bin' }, ...(limitWait ? { limitWait } : {}) })
function limitedCodex(dir) {
  const bin = join(dir, 'codex')
  writeFileSync(bin, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'codex-calls'))}, 'call\\n')
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } }) + '\\n')
  process.exit(1)
})
`)
  chmodSync(bin, 0o755)
  return bin
}
const codexCalls = dir => existsSync(join(dir, 'codex-calls')) ? readFileSync(join(dir, 'codex-calls'), 'utf8').split('\n').filter(Boolean).length : 0
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

test('CLI: a real usage limit (fake codex) is waited out per limitWait, then exit 3 USAGE_LIMIT_PAUSED', async t => {
  const dir = tempDir(t)
  const file = join(dir, 'args.json')
  writeFileSync(file, JSON.stringify(cliArgs(dir, limitedCodex(dir), { everyMs: 200, maxMs: 450 })))
  const r = spawnSync(process.execPath, [HOST, '--args-file', file], { encoding: 'utf8', timeout: 120000 })
  assert.equal(r.status, 3, r.stderr)
  assert.equal(r.stderr, '{"error":"USAGE_LIMIT_PAUSED"}\n')
  assert.equal(codexCalls(dir), 3, 'one attempt and two waits of 200 ms within 450')
})

test('CLI: a host whose parent dies stops at its wait and never sends the deferred leaf again', async t => {
  const dir = tempDir(t)
  const file = join(dir, 'args.json')
  writeFileSync(file, JSON.stringify(cliArgs(dir, limitedCodex(dir), { everyMs: 4000, maxMs: 60000 })))
  // A parent that starts the host, records its pid, and is then killed alone (as a QA loop killed by pid would be).
  const pidFile = join(dir, 'host.pid')
  const parent = spawnSync(process.execPath, ['-e', `
    const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, [${JSON.stringify(HOST)}, '--args-file', ${JSON.stringify(file)}], { stdio: 'ignore' })
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
    child.unref()
    const lock = ${JSON.stringify(join(dir, 'run', 'checkpoints', '.lock'))}, calls = ${JSON.stringify(join(dir, 'codex-calls'))}
    const fs = require('node:fs')
    const tick = setInterval(() => { if (fs.existsSync(calls) && fs.existsSync(${JSON.stringify(join(dir, 'run', 'checkpoints'))}) && !fs.existsSync(lock)) { clearInterval(tick); process.kill(process.pid, 'SIGKILL') } }, 20)
  `], { timeout: 60000 })
  assert.equal(parent.signal, 'SIGKILL', 'the parent was killed once the host was waiting')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  await until(() => !alive(pid), 'the orphaned host to exit', 10000)
  await new Promise(done => setTimeout(done, 4500))
  assert.equal(codexCalls(dir), 1, 'the deferred leaf was never sent again')
  assert.equal(existsSync(lockOf(dir)), false)
})

test('CLI: the floor adds the provider\'s own margin (graceMs + 500), so a large graceMs stops paused instead of a resumed TIMEOUT', async t => {
  // Hunt F1. timeoutMs 40 s with graceMs 30 s: the floor is 10 s + 30.5 s, more than the ~39 s left after the
  // first attempt, so the run stops paused. Without the margin it would resume with a leaf budget of under 9 s.
  const dir = tempDir(t)
  const file = join(dir, 'args.json')
  writeFileSync(file, JSON.stringify({ ...cliArgs(dir, limitedCodex(dir), { everyMs: 200, maxMs: 450 }), timeoutMs: 40000, graceMs: 30000 }))
  const r = spawnSync(process.execPath, [HOST, '--args-file', file], { encoding: 'utf8', timeout: 120000 })
  assert.equal(r.status, 3, r.stderr)
  assert.equal(r.stderr, '{"error":"USAGE_LIMIT_PAUSED"}\n')
  assert.equal(codexCalls(dir), 1, 'no resumed attempt below the floor')
  const { attemptFloorMs } = await load('core/skills/native-runtime/graph-host.mjs')
  assert.deepEqual([attemptFloorMs(100000, 30500), attemptFloorMs(40000, 30500), attemptFloorMs(3000)], [55500, 40500, 10000])
})
