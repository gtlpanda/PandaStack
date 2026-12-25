// Contract of host-verify.mjs launch(argv, opts): spawn options, exit rules, caps, deadline, abort, cleanup and fd3.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { launch } from '../graphs/dev/skills/dev/host-verify.mjs'

const failed = { message: 'Verifier failed' }
const run = (script, opts = {}) =>
  launch([process.execPath, '-e', script], { cwd: process.cwd(), env: {}, deadline: Date.now() + 10000, ...opts })
// Replace spawn process-wide; every test() is awaited, so no real-spawn test overlaps it.
async function withSpawn(makeChild, fn) {
  const original = childProcess.spawn, calls = []
  try {
    childProcess.spawn = (...args) => { calls.push(args); return makeChild() }
    syncBuiltinESMExports()
    await fn(calls)
  } finally {
    childProcess.spawn = original
    syncBuiltinESMExports()
  }
}

await test('launch runs argv[0] with the argv tail, the given cwd and only the given env', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'launch-')))
  try {
    const script = 'console.log(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), ' +
      'probe: process.env.PANDA_PROBE, home: process.env.HOME }))'
    const result = await launch([process.execPath, '-e', script, 'alpha', 'beta'],
      { cwd, env: { PANDA_PROBE: 'set' }, deadline: Date.now() + 10000 })
    assert.equal(result.code, 0)
    // JSON drops undefined, so an inherited HOME shows up as an extra key.
    assert.deepEqual(JSON.parse(result.stdout), { args: ['alpha', 'beta'], cwd, probe: 'set' })
    assert.equal(Object.hasOwn(result, 'fd3'), false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

await test('exit 1 is an ordinary result and any other non-zero exit is a verifier failure', async () => {
  for (const [script, expected] of [["process.stdout.write('one'); process.exitCode = 1", { code: 1, stdout: 'one' }],
    ['process.exitCode = 2', null]]) {
    if (expected) assert.deepEqual(await run(script), expected)
    else await assert.rejects(run(script), failed)
  }
})

await test('fd3: true captures the child fd 3 bytes as UTF-8, apart from stdout', async () => {
  const script = "require('fs').writeSync(3, 'héllo fd3 ✓'); console.log('out')"
  assert.deepEqual(await run(script, { fd3: true }), { code: 0, stdout: 'out\n', fd3: 'héllo fd3 ✓' })
})

await test('a past deadline or an aborted signal refuses before spawn', async () => {
  await withSpawn(() => assert.fail('spawn was called'), async calls => {
    await assert.rejects(run('', { deadline: Date.now() - 1 }), { message: 'Invalid host verification' })
    await assert.rejects(run('', { signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.equal(calls.length, 0)
  })
})

await test('the deadline and a mid-run abort each stop a running child', async () => {
  const aborted = () => { const c = new AbortController(); setTimeout(() => c.abort(), 200); return { signal: c.signal } }
  for (const opts of [() => ({ deadline: Date.now() + 300 }), aborted]) {
    const start = Date.now()
    await assert.rejects(run('setTimeout(() => {}, 30000)', opts()), failed)
    assert.ok(Date.now() - start < 10000)
  }
})

await test('more than 1 MiB on stdout, stderr or fd 3 fails the call', async () => {
  const toFd3 = "const fs = require('fs'), b = Buffer.alloc(1048577); for (let o = 0; o < b.length;) " +
    "try { o += fs.writeSync(3, b, o) } catch (e) { if (e.code !== 'EAGAIN') throw e }"
  for (const [script, fd3] of [["process.stdout.write('x'.repeat(1048577))", false],
    ["process.stderr.write('x'.repeat(1048577))", false], [toFd3, true]]) {
    await assert.rejects(run(script, { fd3 }), failed)
  }
})

await test('a child that never closes after SIGKILL rejects uncertain and every pipe is destroyed', async () => {
  for (const fd3 of [false, true]) {
    const kills = [], stdout = new PassThrough(), stderr = new PassThrough(), extra = new PassThrough()
    const makeChild = () => {
      setImmediate(() => stdout.write(Buffer.alloc(1048577)))
      return Object.assign(new EventEmitter(), { stdout, stderr, kill: s => kills.push(s), unref() {} },
        fd3 ? { stdio: [null, stdout, stderr, extra] } : {})
    }
    await withSpawn(makeChild, () => assert.rejects(run('', { fd3 }), { message: 'Verifier cleanup uncertain', uncertain: true }))
    assert.deepEqual(kills, ['SIGKILL'])
    for (const stream of fd3 ? [stdout, stderr, extra] : [stdout, stderr]) assert.equal(stream.destroyed, true)
  }
})

await test('a spawn that fails before its pipes exist rejects with the spawn error and exact options', async () => {
  for (const fd3 of [false, true]) {
    const error = Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })
    const argv = [process.execPath, '-e', ''], cwd = process.cwd(), env = {}
    const makeChild = () => {
      const child = Object.assign(new EventEmitter(), fd3 ? { stdout: {}, stderr: {} } : {})
      process.nextTick(() => child.emit('error', error))
      return child
    }
    await withSpawn(makeChild, async calls => {
      assert.equal(await launch(argv, { cwd, env, deadline: Date.now() + 10000, fd3 }).catch(e => e), error)
      const stdio = fd3 ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']
      assert.deepEqual(calls, [[argv[0], argv.slice(1), { cwd, env, shell: false, stdio }]])
      assert.equal(calls[0][2].env, env)
    })
  }
})
await test('every verifier failure names its reason: exit, overflow, deadline, abort, spawn or stream', async () => {
  const aborted = () => { const c = new AbortController(); setTimeout(() => c.abort(), 200); return { signal: c.signal } }
  for (const [script, opts, reason] of [['process.exitCode = 2', () => ({}), 'exit'],
    ["process.stdout.write('x'.repeat(1048577))", () => ({}), 'overflow'],
    ['setTimeout(() => {}, 30000)', () => ({ deadline: Date.now() + 300 }), 'deadline'],
    ['setTimeout(() => {}, 30000)', aborted, 'abort']]) await assert.rejects(run(script, opts()), { ...failed, reason }, reason)
  for (const [emit, reason] of [[c => c.emit('error', Error('spawn EAGAIN')), 'spawn'],
    [c => c.stdout.emit('error', Error('read EIO')), 'stream']]) {
    const makeChild = () => {
      const c = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} })
      c.kill = () => setImmediate(() => c.emit('close', null))
      setImmediate(() => emit(c))
      return c
    }
    await withSpawn(makeChild, () => assert.rejects(run(''), { ...failed, reason }, reason))
  }
})
await test('a launch has one outcome by fixed precedence: abort, deadline, signal, spawn, stream, overflow, exit', async () => {
  // A real child killed by a signal it did not get from launch.
  await assert.rejects(run("process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 30000)"), { ...failed, reason: 'signal' })
  // Fake children: the events fire in rising precedence, and the child closes only after the last one.
  const steps = {
    overflow: c => c.stdout.write(Buffer.alloc(1048577)), stream: c => c.stdout.emit('error', Error('read EIO')),
    spawn: c => c.emit('error', Error('spawn EAGAIN')), abort: (c, controller) => controller.abort(),
  }
  // [events in order, expected reason, deadline ms or null, the signal the child closes with]
  for (const [order, reason, deadlineMs = null, by = 'SIGKILL'] of [[['overflow', 'stream'], 'stream'],
    [['stream', 'spawn'], 'spawn'], [['overflow', 'abort'], 'abort'], [['overflow'], 'deadline', 100],
    [['spawn', 'abort'], 'abort'], [['overflow'], 'signal', null, 'SIGTERM']]) {
    const controller = new AbortController()
    const makeChild = () => {
      // kill() reports delivery the way ChildProcess.kill does.
      const c = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {}, kill: () => true })
      setImmediate(() => {
        for (const name of order) steps[name](c, controller)
        setTimeout(() => c.emit('close', null, by), deadlineMs ? deadlineMs + 100 : 20)
      })
      return c
    }
    const opts = { signal: controller.signal, deadline: Date.now() + (deadlineMs ?? 10000) }
    await withSpawn(makeChild, () => assert.rejects(run('', opts), { ...failed, reason }, order.join('+') + ' ' + by))
  }
})
await test('a SIGKILL launch did not deliver, because its kill failed, is an outside signal', async () => {
  // The child already died from an outside SIGKILL: kill() returns false, then buffered output overflows.
  const makeChild = () => {
    const c = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} })
    c.kill = () => false
    setImmediate(() => {
      c.stdout.write(Buffer.alloc(1048577))
      setTimeout(() => c.emit('close', null, 'SIGKILL'), 20)
    })
    return c
  }
  await withSpawn(makeChild, () => assert.rejects(run(''), { ...failed, reason: 'signal' }))
})
if (summary().fail) process.exitCode = 1
