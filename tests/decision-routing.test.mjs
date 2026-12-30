import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getEventListeners } from 'node:events'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { test, NO_LINUX_STORES } from '../scripts/workflow-harness.mjs'
import { createDecisionQueue } from '../core/skills/decisions/queue.mjs'
import { waitForDecision } from '../core/skills/decisions/routing.mjs'
import { main } from '../scripts/pandastack.mjs'

const revision = 'a'.repeat(40)
const request = (patch = {}) => ({ schemaVersion: 1, id: 'choice', runId: 'run', repo: '/project', revision,
  question: 'Which mode?', reason: 'Need a choice', options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
  recommendation: null, evidence: [], kind: 'question', scope: null, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, ...patch })
const reply = { answerId: 'answer', value: 'one', actor: 'Fixture user', at: '2026-01-01T00:00:01Z', revision }
const recipient = () => ({ repo: '/project', runId: 'run', revision, deliveryId: 'delivery' })
const code = expected => error => error.code === expected && !error.message.includes('PRIVATE_INPUT')
async function fixture(work, options) {
  const root = mkdtempSync(join(tmpdir(), 'decision-routing-unit-'))
  const store = join(root, 'queue'), queue = createDecisionQueue(store, options)
  try { await work(queue, root, store) } finally { queue.close(); rmSync(root, { recursive: true, force: true }) }
}

await test('wait snapshots the recipient, isolates requests, and replays delivery after reopen without ack', { skip: NO_LINUX_STORES }, () => fixture(async (queue, root, store) => {
  queue.request(request()); queue.request(request({ id: 'other', runId: 'other-run' }))
  const target = recipient(), controller = new AbortController()
  const delivered = await withWaitClock(async clock => {
    const waiting = clock.watch(waitForDecision({ queue, id: 'choice', recipient: target, pollMs: 5, timeoutMs: 500,
      signal: controller.signal }))
    await clock.waitForPoll()
    target.runId = 'other-run'; target.deliveryId = 'mutated'
    queue.answer('other', reply)
    assert.equal(queue.read('choice').delivery, null)
    queue.answer('choice', reply)
    clock.wake()
    return waiting
  })
  assert.equal(delivered.state, 'delivered'); assert.deepEqual(delivered.delivery, recipient()); assert.equal(delivered.ack, null)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const reopened = createDecisionQueue(store)
  try {
    assert.deepEqual(await waitForDecision({ queue: reopened, id: 'choice', recipient: recipient() }), delivered)
    assert.deepEqual(reopened.acknowledge('choice', recipient()), { created: true })
    assert.equal((await waitForDecision({ queue, id: 'choice', recipient: recipient() })).state, 'acknowledged')
  } finally { reopened.close() }
  assert.equal(queue.read('other').delivery, null)
}))

await test('wait rejects pending wrong/stale recipients, missing requests, cancellation, expiry and closed storage', { skip: NO_LINUX_STORES }, () => fixture(async queue => {
  queue.request(request())
  const opts = { queue, id: 'choice', recipient: recipient(), pollMs: 5, timeoutMs: 100 }
  await assert.rejects(waitForDecision({ ...opts, recipient: { ...recipient(), repo: '/elsewhere' } }), code('WRONG_RECIPIENT'))
  await assert.rejects(waitForDecision({ ...opts, recipient: { ...recipient(), revision: 'b'.repeat(40) } }), code('STALE'))
  await assert.rejects(waitForDecision({ ...opts, id: 'missing' }), code('NOT_FOUND'))
  await withWaitClock(async clock => {
    const waiting = clock.watch(waitForDecision(opts))
    await clock.waitForPoll()
    queue.cancel('choice', { reason: 'No longer needed' })
    clock.wake()
    await assert.rejects(waiting, code('CANCELLED'))
  })
  queue.request(request({ id: 'expired', expiresAt: '2026-01-01T00:00:02Z' }))
  await assert.rejects(waitForDecision({ ...opts, id: 'expired' }), code('EXPIRED'))
  queue.close()
  await assert.rejects(waitForDecision(opts), code('IO_ERROR'))
}))

async function withWaitClock(work, expectedDelay = 5) {
  const timers = createRequire(import.meta.url)('node:timers/promises')
  const delay = timers.setTimeout
  const now = Object.getOwnPropertyDescriptor(performance, 'now')
  let elapsed = 0, release, waiting
  const firstSleep = Promise.withResolvers()
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:02Z') })
  Object.defineProperty(performance, 'now', { configurable: true, value: () => elapsed })
  timers.setTimeout = ms => {
    assert.equal(ms, expectedDelay)
    assert.equal(release, undefined)
    return new Promise(resolve => {
      release = resolve
      firstSleep.resolve()
    })
  }
  syncBuiltinESMExports()
  try {
    return await work({
      set(ms) { elapsed = ms },
      watch(promise) {
        waiting = promise
        waiting.catch(() => {})
        return waiting
      },
      waitForPoll() {
        return Promise.race([firstSleep.promise, waiting.then(() => assert.fail('wait finished before its first poll'))])
      },
      wake() {
        assert.equal(typeof release, 'function')
        const resolve = release
        release = undefined
        resolve()
      },
    })
  } finally {
    // Let a suspended wait finish before restoring the clock and reporting any fixture error.
    elapsed = Infinity
    release?.()
    await waiting?.catch(() => {})
    timers.setTimeout = delay
    syncBuiltinESMExports()
    if (now) Object.defineProperty(performance, 'now', now)
    else delete performance.now
    mock.timers.reset()
  }
}

await test('wait checks cancellation once more when the first pending read exhausts the deadline', { skip: NO_LINUX_STORES }, () => fixture(async queue => {
  queue.request(request())
  await withWaitClock(async clock => {
    let calls = 0
    const observed = { deliver(...args) {
      try { return queue.deliver(...args) }
      finally { if (++calls === 1) clock.set(101) }
    } }
    const waiting = clock.watch(waitForDecision({ queue: observed, id: 'choice', recipient: recipient(),
      pollMs: 5, timeoutMs: 100 }))
    queue.cancel('choice', { reason: 'No longer needed' })
    await assert.rejects(waiting, code('CANCELLED'))
    assert.equal(calls, 2)
  })
}))

await test('late wake reads durable changes once, times out if still pending, and honors abort', { skip: NO_LINUX_STORES }, () => fixture(async queue => {
  for (const [id, outcome] of [['cancel', 'CANCELLED'], ['answer', 'delivered'], ['pending', 'TIMEOUT'], ['abort', 'CANCELLED']]) {
    queue.request(request({ id }))
    await withWaitClock(async clock => {
      const controller = new AbortController()
      let calls = 0
      const observed = { deliver(...args) { calls++; return queue.deliver(...args) } }
      const waiting = clock.watch(waitForDecision({ queue: observed, id, recipient: recipient(),
        pollMs: 5, timeoutMs: 100, signal: controller.signal }))
      await clock.waitForPoll()
      assert.equal(calls, 1)
      clock.set(1)
      if (id === 'cancel') queue.cancel(id, { reason: 'No longer needed' })
      if (id === 'answer') queue.answer(id, reply)
      if (id === 'abort') controller.abort()
      clock.set(101)
      clock.wake()
      if (outcome === 'delivered') assert.equal((await waiting).state, 'delivered')
      else await assert.rejects(waiting, code(outcome))
      assert.equal(calls, id === 'abort' ? 1 : 2)
    })
  }
}))

for (const [id, committedAt, outcome] of [
  ['timely-answer', '02.1000001', 'delivered'],
  ['late-answer', '02.120', 'TIMEOUT'],
  ['late-cancel', '02.120', 'TIMEOUT'],
]) {
  await test(`late final poll uses the queue clock for ${id}`, { skip: NO_LINUX_STORES }, async () => {
    let now = '2026-01-01T00:00:02.0000001Z'
    await fixture(async queue => {
      queue.request(request({ id }))
      await withWaitClock(async clock => {
        const waiting = clock.watch(waitForDecision({ queue, id, recipient: recipient(), pollMs: 5, timeoutMs: 100 }))
        await clock.waitForPoll()
        now = `2026-01-01T00:00:${committedAt}Z`
        clock.set(id === 'timely-answer' ? 100 : 120)
        if (id === 'late-cancel') queue.cancel(id, { reason: 'Past the wait deadline' })
        else queue.answer(id, reply)
        now = '2026-01-01T00:00:02.150Z'
        clock.set(150)
        clock.wake()
        if (outcome === 'delivered') assert.deepEqual((await waiting).answer, reply)
        else {
          await assert.rejects(waiting, code(outcome))
          assert.equal(queue.read(id).delivery, null)
        }
      })
    }, { now: () => now })
  })
}

await test('wait bounds timeout independently of poll interval and removes abort listeners', { skip: NO_LINUX_STORES }, () => fixture(async queue => {
  queue.request(request())
  const controller = new AbortController(), opts = { queue, id: 'choice', recipient: recipient(), signal: controller.signal, pollMs: 1000, timeoutMs: 15 }
  const start = performance.now()
  await assert.rejects(waitForDecision(opts), code('TIMEOUT'))
  assert.ok(performance.now() - start < 800, 'timeout must not wait a full poll interval')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const waiting = waitForDecision({ ...opts, timeoutMs: 1000 }); controller.abort(Error('PRIVATE_INPUT'))
  await assert.rejects(waiting, code('CANCELLED'))
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  queue.answer('choice', reply)
  await assert.rejects(waitForDecision(opts), code('CANCELLED'))
  assert.equal(queue.read('choice').delivery, null)
}))

for (const when of ['ordinary', 'final']) {
  await test(`wait timeout stays bounded with a held SQLite write lock during the ${when} poll`, { skip: NO_LINUX_STORES },
    () => fixture(async (queue, _root, store) => {
      queue.request(request())
      const blocker = new DatabaseSync(join(store, 'decisions.sqlite'))
      try {
        await withWaitClock(async clock => {
          const opts = { queue, id: 'choice', recipient: recipient(), pollMs: 5, timeoutMs: 15 }
          const started = process.hrtime.bigint()
          if (when === 'ordinary') blocker.exec('BEGIN IMMEDIATE')
          const result = clock.watch(waitForDecision(opts))
          if (when === 'final') blocker.exec('BEGIN IMMEDIATE')
          await clock.waitForPoll()
          clock.set(16)
          clock.wake()
          const error = await result.catch(error => error)
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
          assert.ok(elapsedMs < 800, `held lock exceeded wait bound: ${Math.round(elapsedMs)} ms (${error?.code})`)
          assert.equal(error?.code, 'TIMEOUT')
        })
      } finally { blocker.close() }
      queue.answer('choice', reply)
      assert.equal((await waitForDecision({ queue, id: 'choice', recipient: recipient(), timeoutMs: 0 })).state, 'delivered')
    }))
}

await test('wait rejects invalid bounds and shapes and never retries storage errors', async () => {
  let calls = 0
  const queue = { deliver() { calls++; throw Error('PRIVATE_INPUT') } }
  const opts = { queue, id: 'choice', recipient: recipient() }
  for (const value of [null, 0, -1, 1.5, NaN, Infinity, '10', 2147483648]) {
    await assert.rejects(waitForDecision({ ...opts, pollMs: value }), code('INVALID_DECISION'))
  }
  for (const value of [null, -1, 1.5, NaN, Infinity, '10', 2147483648]) {
    await assert.rejects(waitForDecision({ ...opts, timeoutMs: value }), code('INVALID_DECISION'))
  }
  for (const value of [null, {}, { ...opts, signal: {} }, { ...opts, extra: true }, { ...opts, recipient: null }]) {
    await assert.rejects(waitForDecision(value), code('INVALID_DECISION'))
  }
  assert.equal(calls, 0)
  await assert.rejects(waitForDecision(opts), code('IO_ERROR')); assert.equal(calls, 1)
})

async function cli(args) {
  const out = [], err = [], log = console.log, error = console.error
  console.log = value => out.push(value); console.error = value => err.push(value)
  try { return { status: await main(['decision', ...args]), out, err } }
  finally { console.log = log; console.error = error }
}

await test('decision CLI commands share native state, preserve inert input and require explicit ack', { skip: NO_LINUX_STORES }, () => fixture(async (queue, root, store) => {
  const file = join(root, 'request file.json'), who = join(root, 'recipient.json'), answerFile = join(root, 'answer.json'), marker = join(root, 'marker')
  const decision = request({ question: `Inert $(touch ${marker}) and \`touch ${marker}\`` })
  writeFileSync(file, JSON.stringify(decision)); writeFileSync(who, JSON.stringify(recipient())); writeFileSync(answerFile, JSON.stringify(reply))
  const run = async (command, ...args) => {
    const result = await cli([command, '--store', store, ...args])
    assert.equal(result.status, 0, result.err.join('\n')); assert.deepEqual(result.err, []); assert.equal(result.out.length, 1)
    return JSON.parse(result.out[0])
  }
  assert.deepEqual(await run('request', '--file', file), { created: true })
  assert.deepEqual(await run('request', '--file', file), { created: false })
  assert.equal((await run('list', '--repo', '/project', '--run-id', 'run')).length, 1)
  assert.deepEqual(await run('list', '--run-id', 'other'), [])
  assert.equal((await run('show', '--id', 'choice')).decision.question, decision.question)
  assert.equal(await run('show', '--id', 'missing'), null)
  assert.deepEqual(await run('answer', '--id', 'choice', '--file', answerFile), { created: true })
  assert.equal((await run('wait', '--id', 'choice', '--file', who, '--timeout-ms', '0')).state, 'delivered')
  assert.equal(queue.read('choice').ack, null)
  assert.deepEqual(await run('ack', '--id', 'choice', '--file', who), { created: true })
  assert.deepEqual(await run('ack', '--id', 'choice', '--file', who), { created: false })
  assert.equal((await run('wait', '--id', 'choice', '--file', who)).state, 'acknowledged')
  queue.request(request({ id: 'cancel' }))
  assert.deepEqual(await run('cancel', '--id', 'cancel', '--reason', 'Finished'), { created: true })
  assert.equal(queue.read('cancel').state, 'cancelled'); assert.equal(existsSync(marker), false)
}))

await test('decision CLI validates syntax before opening storage and redacts file/queue errors', { skip: NO_LINUX_STORES }, () => fixture(async (queue, root) => {
  const store = join(root, 'must-not-create'), base = ['--store', store]
  for (const args of [[], ['unknown', ...base], ['list', ...base, ...base], ['list', ...base, '--unknown', 'value'],
    ['show', ...base], ['list', ...base, '--id', 'choice'], ['list', '--store'], ['list', ...base, 'extra'],
    ...['NaN', '-1', '1.5', '1e2', '0x10', ' 1', '1\n', '2147483648'].map(n => ['wait', ...base, '--id', 'choice', '--file', 'unused', '--timeout-ms', n])]) {
    const result = await cli(args)
    assert.equal(result.status, 1); assert.deepEqual(result.out, []); assert.equal(JSON.parse(result.err[0]).error, 'INVALID_DECISION')
    assert.equal(existsSync(store), false)
  }
  const file = join(root, 'bad.json'); writeFileSync(file, '{"data":"PRIVATE_INPUT"')
  for (const path of [file, join(root, 'PRIVATE_INPUT')]) {
    const result = await cli(['request', ...base, '--file', path])
    assert.equal(result.status, 1); assert.deepEqual(result.out, []); assert.equal(result.err.length, 1)
    assert.ok(!result.err[0].includes('PRIVATE_INPUT')); assert.ok(!result.err[0].includes('JSON.parse'))
    assert.equal(existsSync(store), false)
  }
}))

await test('decision CLI waits for native answers and reports timeout/conflict safely without acknowledgment', { skip: NO_LINUX_STORES }, () => fixture(async (queue, root, store) => {
  queue.request(request())
  const who = join(root, 'recipient.json'); writeFileSync(who, JSON.stringify(recipient()))
  const args = ['wait', '--store', store, '--id', 'choice', '--file', who, '--timeout-ms']
  const timeout = await cli([...args, '0'])
  assert.equal(timeout.status, 1); assert.deepEqual(timeout.out, []); assert.deepEqual(JSON.parse(timeout.err[0]), { error: 'TIMEOUT' })
  assert.equal(queue.read('choice').delivery, null)
  const result = await withWaitClock(async clock => {
    const waiting = clock.watch(cli([...args, '1000']))
    await clock.waitForPoll()
    assert.equal(queue.read('choice').state, 'pending')
    queue.answer('choice', reply)
    clock.wake()
    return waiting
  }, 100)
  assert.equal(result.status, 0); assert.deepEqual(result.err, []); assert.equal(JSON.parse(result.out[0]).state, 'delivered')
  assert.equal(queue.read('choice').ack, null)
  writeFileSync(who, JSON.stringify({ ...recipient(), deliveryId: 'competing' }))
  const conflict = await cli([...args, '1000'])
  assert.equal(conflict.status, 1); assert.deepEqual(conflict.out, []); assert.deepEqual(JSON.parse(conflict.err[0]), { error: 'CONFLICT' })
  assert.equal(queue.read('choice').ack, null)
}))
