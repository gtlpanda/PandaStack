// G4 Part 1 (D133, spec/contracts/g4-limit-pause.md): on the CP-02d file store a usage-limited leaf is
// deferred, not failed. The run pauses (CONTROL_PAUSED, blocker paused_usage_limit; the graph host exits 3
// USAGE_LIMIT_PAUSED), and running the same invocation again sends that leaf again while every leaf that
// already returned replays. Every other failed code settles and replays exactly as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { ROOT, completion, pass, review, fixture, checkpointPort, reconArgs, research } from '../native-runtime/nr-02-runtime-support.mjs'

const load = rel => import(pathToFileURL(resolve(ROOT, rel)).href)
const storeApi = () => load('core/skills/native-runtime/checkpoint-store.mjs')
const PAUSE = { state: 'paused', blockers: ['paused_usage_limit'] }
// Part 2 makes the host wait for the reset by default; these cases test the pause itself (maxMs 0: no wait).
const NO_WAIT = { everyMs: 1, maxMs: 0 }
const RECEIPT = { provider: 'codex', model: 'fake-model', effort: 'high', invocationId: 'fake-call' }
const failed = code => ({ outcome: 'failed', code, usage: null, receipt: { ...RECEIPT } })
const RETURNED = { outcome: 'returned', wire: { json: '{}' }, usage: null, receipt: { ...RECEIPT } }
const callId = n => 'nr-' + n.toString(16).padStart(64, '0')
const binding = (id, label = 'reviewer') => ({ callId: id, invocationId: 'inv-g4', label })

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'g4-limit-pause-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const rowOf = (dir, id) => JSON.parse(readFileSync(join(dir, id + '.json'), 'utf8'))

// The harness-repair graph on a fake provider: checker, then reviewer, then qa-auditor. The reviewer's
// first call meets a usage limit while `limited` is set.
function limitedReviewer() {
  const state = { calls: [], limited: true }
  state.provider = {
    async runLeaf(req) {
      state.calls.push(req.agentType)
      if (req.agentType === 'reviewer' && state.limited) {
        return { outcome: 'failed', code: 'USAGE_LIMIT', usage: null, receipt: { ...req.selection, invocationId: 'fake-' + req.callId } }
      }
      return completion(req, req.agentType === 'checker' ? pass() : review())
    },
  }
  return state
}

test('store: a usage-limited settle is deferred and answers a pause; the next reserve sends the call again', async t => {
  const { createFileCheckpointStore, inspectCheckpoints, failHeldCheckpoint } = await storeApi()
  const dir = join(tempDir(t), 'checkpoints')
  const id = callId(1)
  const store = await createFileCheckpointStore({ dir })
  assert.deepEqual(await store.reserve(binding(id)), { state: 'dispatch' })
  const reply = await store.settle(id, failed('USAGE_LIMIT'))
  assert.deepEqual(reply, PAUSE)
  assert.deepEqual(rowOf(dir, id), { version: 1, callId: id, binding: binding(id), state: 'deferred', completion: failed('USAGE_LIMIT') })
  // A repeated equal settle answers the pause again, as a fresh object; any other completion conflicts.
  const again = await store.settle(id, failed('USAGE_LIMIT'))
  assert.deepEqual(again, PAUSE)
  assert.notEqual(again, reply)
  assert.notEqual(again.blockers, reply.blockers)
  await assert.rejects(store.settle(id, failed('AUTH')), { code: 'CONFLICT' })
  await assert.rejects(store.settle(id, RETURNED), { code: 'CONFLICT' })
  // Only a prepared row becomes uncertain.
  assert.equal(await store.uncertain(id, { code: 'RUNTIME_ABORTED' }), undefined)
  assert.equal(rowOf(dir, id).state, 'deferred')
  await store.close()

  // Inspected with its code; it is not held, so the operator cannot close it.
  const seen = await inspectCheckpoints({ dir })
  assert.deepEqual(seen.rows.map(r => [r.callId, r.state, r.code]), [[id, 'deferred', 'USAGE_LIMIT']])
  await assert.rejects(failHeldCheckpoint({ dir, callId: id, completion: failed('OPERATOR_ABANDONED') }), { code: 'NOT_HELD' })
  assert.equal(rowOf(dir, id).state, 'deferred')

  // A later run: a different binding conflicts and changes nothing; the same binding is dispatched again.
  const later = await createFileCheckpointStore({ dir })
  t.after(() => later.close())
  await assert.rejects(later.reserve(binding(id, 'another')), { code: 'CONFLICT' })
  assert.equal(rowOf(dir, id).state, 'deferred')
  assert.deepEqual(await later.reserve(binding(id)), { state: 'dispatch' })
  assert.deepEqual(rowOf(dir, id), { version: 1, callId: id, binding: binding(id), state: 'prepared' })
  assert.equal(await later.settle(id, RETURNED), undefined)
  assert.deepEqual(await later.reserve(binding(id)), { state: 'completed', completion: RETURNED })
})

test('store: every other failed code, and a returned leaf, settle and replay as before', async t => {
  const { createFileCheckpointStore } = await storeApi()
  const dir = join(tempDir(t), 'checkpoints')
  const store = await createFileCheckpointStore({ dir })
  t.after(() => store.close())
  const cases = [...['AUTH', 'BILLING', 'PROVIDER_REFUSAL', 'TIMEOUT', 'EXIT_NONZERO', 'OPERATOR_ABANDONED'].map(failed), RETURNED]
  for (const [n, given] of cases.entries()) {
    const id = callId(100 + n)
    assert.deepEqual(await store.reserve(binding(id)), { state: 'dispatch' })
    assert.equal(await store.settle(id, given), undefined, given.code)
    assert.equal(rowOf(dir, id).state, given.outcome, given.code)
    assert.deepEqual(await store.reserve(binding(id)), { state: 'completed', completion: given }, given.code)
  }
})

test('store: a deferred row holding anything but a failed USAGE_LIMIT completion is CORRUPT', async t => {
  const { createFileCheckpointStore, inspectCheckpoints } = await storeApi()
  const dir = join(tempDir(t), 'checkpoints')
  mkdirSync(dir, { mode: 0o700 })
  const bad = [
    { completion: failed('AUTH') },
    { completion: { ...failed('USAGE_LIMIT'), outcome: 'returned' } },
    { completion: RETURNED },
    {},
  ]
  const ids = bad.map((extra, n) => {
    const id = callId(200 + n)
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ version: 1, callId: id, binding: binding(id), state: 'deferred', ...extra }), { mode: 0o600 })
    return id
  })
  const seen = await inspectCheckpoints({ dir })
  assert.deepEqual(seen.rows.map(r => r.state), bad.map(() => 'corrupt'))
  const store = await createFileCheckpointStore({ dir })
  t.after(() => store.close())
  for (const id of ids) await assert.rejects(store.reserve(binding(id)), { code: 'CORRUPT' })
})

test('runtime on the file store: a usage limit pauses the run; the same invocation sends nothing that returned', async t => {
  const { createFileCheckpointStore } = await storeApi()
  const dir = join(tempDir(t), 'checkpoints')
  const fake = limitedReviewer()
  const run = f => f.runtime.run('harness-repair', { repo: '/inert/project' }, { invocationId: 'g4-pause' })

  const first = await createFileCheckpointStore({ dir })
  t.after(() => first.close())
  const paused = await fixture(t, { checkpoints: first, provider: fake.provider, cap: 1 })
  await assert.rejects(run(paused), e => {
    assert.equal(e.code, 'CONTROL_PAUSED')
    assert.deepEqual(e.blockers, ['paused_usage_limit'])
    return true
  })
  assert.deepEqual(fake.calls, ['checker', 'reviewer'])
  await paused.runtime.close()
  await first.close()
  assert.deepEqual(readdirSync(dir).filter(n => n.endsWith('.json')).map(n => rowOf(dir, n.slice(0, -5)).state).sort(), ['deferred', 'returned'])

  fake.calls.length = 0
  fake.limited = false
  const second = await createFileCheckpointStore({ dir })
  t.after(() => second.close())
  const resumed = await fixture(t, { checkpoints: second, provider: fake.provider, cap: 1 })
  const result = await run(resumed)
  assert.equal(result.status, 'done')
  assert.equal(fake.calls[0], 'reviewer')
  assert.ok(!fake.calls.includes('checker'), fake.calls.join())
})

test('runtime on the file store, parallel leaves: a running leaf settles, queued ones never start, the rerun sends only what did not return', async t => {
  const { createFileCheckpointStore, inspectCheckpoints } = await storeApi()
  const dir = join(tempDir(t), 'checkpoints')
  const calls = []
  let limited = true, pausedSeen
  const paused = new Promise(resolve => { pausedSeen = resolve })
  // recon-1b stays running until the store has answered the pause, so recon-1c and 1d are still queued when it lands.
  const provider = {
    async runLeaf(req) {
      calls.push(req.label)
      if (limited && req.label === 'recon-1a') {
        return { outcome: 'failed', code: 'USAGE_LIMIT', usage: null, receipt: { ...req.selection, invocationId: 'fake-' + req.callId } }
      }
      if (limited && req.label === 'recon-1b') await paused
      return completion(req, research(req))
    },
  }
  const signalling = store => ({
    reserve: (...a) => store.reserve(...a),
    settle: async (...a) => { const reply = await store.settle(...a); if (reply !== undefined) pausedSeen(); return reply },
    uncertain: (...a) => store.uncertain(...a),
  })
  const run = f => f.runtime.run('security-audit-flow', reconArgs(), { invocationId: 'g4-parallel' })

  const first = await createFileCheckpointStore({ dir })
  t.after(() => first.close())
  const before = await fixture(t, { checkpoints: signalling(first), provider, cap: 2 })
  await assert.rejects(run(before), e => e.code === 'CONTROL_PAUSED' && JSON.stringify(e.blockers) === '["paused_usage_limit"]')
  await before.runtime.close()
  await first.close()
  const rows = (await inspectCheckpoints({ dir })).rows
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.label, r.state])), { 'recon-1a': 'deferred', 'recon-1b': 'returned' })
  assert.deepEqual([...calls].sort(), ['recon-1a', 'recon-1b'], 'the queued leaves never started')

  calls.length = 0
  limited = false
  const second = await createFileCheckpointStore({ dir })
  t.after(() => second.close())
  await run(await fixture(t, { checkpoints: second, provider, cap: 2 }))
  assert.deepEqual([...calls].sort(), ['recon-1a', 'recon-1c', 'recon-1d'], 'recon-1b replays; the rest are sent')
})

test('runtime: paused_usage_limit is an allowed blocker in a sorted set; an unsorted set stays fatal', async t => {
  const settleWith = blockers => {
    const port = checkpointPort()
    const settle = port.settle
    port.settle = async (id, c) => { await settle(id, c); return { state: 'paused', blockers } }
    return port
  }
  const run = f => f.runtime.run('harness-repair', { repo: '/inert/project' }, { invocationId: 'g4-blockers' })
  const sorted = ['paused_budget', 'paused_uncertain', 'paused_usage_limit', 'report_stale']
  await assert.rejects(run(await fixture(t, { checkpoints: settleWith(sorted), cap: 1 })), e => {
    assert.equal(e.code, 'CONTROL_PAUSED')
    assert.deepEqual(e.blockers, sorted)
    return true
  })
  await assert.rejects(run(await fixture(t, { checkpoints: settleWith(['report_stale', 'paused_usage_limit']), cap: 1 })),
    { code: 'CHECKPOINT_ERROR' })
})

test('host: exit 3 USAGE_LIMIT_PAUSED and no result.json; the same invocation then finishes', async t => {
  const { runGraphHost } = await load('core/skills/native-runtime/graph-host.mjs')
  const dir = tempDir(t)
  const fake = limitedReviewer()
  const options = { installationRoot: ROOT, workflowId: 'harness-repair', offeringId: 'dev', invocationId: 'inv-g4',
    args: { repo: join(dir, 'repo') }, runDir: join(dir, 'run'), provider: fake.provider, timeoutMs: 30000, maxConcurrentSubagents: 1,
    limitWait: NO_WAIT }
  const resultFile = join(dir, 'run', 'result.json')
  const checkpoints = join(dir, 'run', 'checkpoints')

  assert.deepEqual(await runGraphHost(options), { exitCode: 3, error: 'USAGE_LIMIT_PAUSED' })
  assert.equal(existsSync(resultFile), false)
  assert.equal(existsSync(join(checkpoints, '.lock')), false, 'the run lock is released')
  assert.deepEqual(fake.calls, ['checker', 'reviewer'])

  fake.calls.length = 0
  fake.limited = false
  const done = await runGraphHost(options)
  assert.equal(done.exitCode, 0)
  assert.equal(done.status, 'done')
  assert.equal(JSON.parse(readFileSync(resultFile, 'utf8')).status, 'done')
  assert.equal(fake.calls[0], 'reviewer')
  assert.ok(!fake.calls.includes('checker'), fake.calls.join())
})

test('graph-reconcile: a deferred call is listed with its code and refused by fail (NOT_HELD), unchanged', async t => {
  const { runGraphHost } = await load('core/skills/native-runtime/graph-host.mjs')
  const dir = tempDir(t)
  const fake = limitedReviewer()
  const runDir = join(dir, 'run')
  assert.equal((await runGraphHost({ installationRoot: ROOT, workflowId: 'harness-repair', offeringId: 'dev', invocationId: 'inv-reconcile',
    args: { repo: join(dir, 'repo') }, runDir, provider: fake.provider, timeoutMs: 30000, maxConcurrentSubagents: 1, limitWait: NO_WAIT })).error, 'USAGE_LIMIT_PAUSED')
  const cli = (...argv) => spawnSync(process.execPath, [resolve(ROOT, 'core/skills/native-runtime/graph-reconcile.mjs'), ...argv], { encoding: 'utf8' })
  const listed = cli('list', '--run-dir', runDir)
  assert.equal(listed.status, 0, listed.stderr)
  const deferred = JSON.parse(listed.stdout).rows.filter(r => r.state === 'deferred')
  assert.deepEqual(deferred.map(r => [r.agentType, r.code]), [['reviewer', 'USAGE_LIMIT']])
  const row = join(runDir, 'checkpoints', deferred[0].callId + '.json')
  const before = readFileSync(row)
  const refused = cli('fail', '--run-dir', runDir, '--call-id', deferred[0].callId, '--confirm', deferred[0].callId)
  assert.equal(refused.status, 2)
  assert.equal(JSON.parse(refused.stderr.trim()).error, 'NOT_HELD')
  assert.deepEqual(readFileSync(row), before, 'the deferred row is unchanged')
})

test('host: a login failure is unchanged, an escalated result over a failed row', async t => {
  const { runGraphHost } = await load('core/skills/native-runtime/graph-host.mjs')
  const dir = tempDir(t)
  const provider = { async runLeaf(req) { return { outcome: 'failed', code: 'AUTH', usage: null, receipt: { ...req.selection, invocationId: 'fake-' + req.callId } } } }
  const outcome = await runGraphHost({ installationRoot: ROOT, workflowId: 'harness-repair', offeringId: 'dev', invocationId: 'inv-auth',
    args: { repo: join(dir, 'repo') }, runDir: join(dir, 'run'), provider, timeoutMs: 30000, maxConcurrentSubagents: 1 })
  assert.equal(outcome.exitCode, 0)
  assert.equal(outcome.status, 'escalate')
  assert.match(outcome.result.reason, /LEAF_FAILED \(AUTH\)/)
  const rows = join(dir, 'run', 'checkpoints')
  assert.deepEqual(readdirSync(rows).filter(n => n.endsWith('.json')).map(n => rowOf(rows, n.slice(0, -5)).state), ['failed'])
})
