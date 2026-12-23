import test from 'node:test'
import assert from 'node:assert/strict'
import { collectFixtureEvidence, runIsolatedDiscovery, validateFixtureSnapshots } from '../optional/site-qa/fixture-evidence.mjs'

test('discovery filters explicit environments and only invokes a valid wrapper inside the deadline', async () => {
  const argv = ['node', 'fixture.mjs', ''], timeoutMs = 50
  const request = { argv, baseEnv: {}, timeoutMs }, wrapped = ['isolated', ...argv]
  const result = { ok: true, status: 0, error: null, stdout: '  ready\r\n\n', out: 'private stderr' }
  const calls = [], privateError = () => { throw Error('private dependency failure') }
  const deps = {
    wrapIsolation: (...args) => { calls.push(['wrap', ...args]); return wrapped },
    deadline: async (ms, op) => { calls.push(['deadline', ms]); return op() },
    invoke: (...args) => { calls.push(['invoke', ...args]); return result }
  }
  for (const baseEnv of [{}, Object.assign(Object.create(null), { PATH: '/bin', GH_TOKEN: 'private' })]) {
    calls.length = 0
    assert.equal(await runIsolatedDiscovery({ ...request, baseEnv }, deps), result.stdout)
    const env = { CI: 'true', NO_COLOR: '1', ...(baseEnv.PATH && { PATH: '/bin' }) }
    assert.deepEqual(calls, [['wrap', argv, timeoutMs], ['deadline', timeoutMs], ['invoke', wrapped, { env, timeoutMs }]])
  }
  for (const [scenario, input] of [
    ['omitted baseEnv', { argv, timeoutMs }],
    ...[undefined, null, [], 'PATH=/bin', new Date(), { PATH: 1 }, { get PATH() { throw Error('private value') } }]
      .map(baseEnv => ['malformed baseEnv', { ...request, baseEnv }]),
    ['symbol-keyed entry', { ...request, baseEnv: { [Symbol('PATH')]: '/bin' } }],
    ['non-enumerable entry with a non-string value', { ...request, baseEnv: Object.defineProperty({}, 'PATH', { value: 1 }) }],
    ['filtered entry with a non-string value', { ...request, baseEnv: { GH_TOKEN: 1 } }],
    ['environment inspection throws', { ...request, baseEnv: new Proxy({}, { ownKeys: privateError }) }],
    ['environment filtering throws', { ...request, baseEnv: new Proxy({ PATH: '/bin' }, { get: privateError }) }],
    ...[[], ['', 'arg'], ['node', 'bad\0arg'], ['node', , 'x'], ['node', 1]].map(argv => ['invalid argv', { ...request, argv }]),
    ...[0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1].map(timeoutMs => ['invalid timeout', { ...request, timeoutMs }])
  ]) {
    calls.length = 0
    await assert.rejects(runIsolatedDiscovery(input, deps), { message: 'Invalid fixture discovery request' }, scenario)
    assert.deepEqual(calls, [], scenario)
  }
  const unavailable = () => { throw Object.assign(Error('private isolation detail'), { code: 'ISOLATION_UNAVAILABLE' }) }
  for (const [stage, replacement, expectedCalls] of [
    ...[unavailable, privateError, ...[null, argv, ['', ...argv], ['isolated', 'other'], ['bad\0', ...argv]]
      .map(value => () => value)].map(replace => ['wrapIsolation', replace, []]),
    ['deadline', privateError, ['wrap']],
    ...[privateError, ...[{ ok: false }, { status: 1 }, { error: 'private' }, { stdout: 12 }, { error: undefined }]
      .map(patch => () => ({ ...result, ...patch }))].map(replace => ['invoke', replace, ['wrap', 'deadline']])
  ]) {
    calls.length = 0
    const message = stage === 'wrapIsolation' ? 'Fixture isolation failed' : 'Fixture invocation failed'
    const fake = (...args) => { calls.push([stage, ...args]); return replacement(...args) }
    await assert.rejects(runIsolatedDiscovery(request, { ...deps, [stage]: fake }), error => {
      assert.equal(error.message, message)
      assert.equal('cause' in error, false)
      assert.deepEqual(new Set(Reflect.ownKeys(error)), new Set(['stack', 'message']))
      assert.doesNotMatch(error.stack, /private (dependency|isolation|stderr)|ready|ISOLATION_UNAVAILABLE/)
      return true
    })
    assert.deepEqual(calls.map(([name]) => name), [...expectedCalls, stage])
    if (stage === 'invoke') assert.deepEqual(calls.at(-1)[1], wrapped)
  }
})

test('discovery invokes only inside the held deadline and rejects before a late result', async () => {
  const gate = Promise.withResolvers(), expiry = Promise.withResolvers(), pending = Promise.withResolvers()
  const calls = [], turn = () => new Promise(resolve => setImmediate(resolve))
  const discovery = runIsolatedDiscovery({ argv: ['node'], baseEnv: {}, timeoutMs: 50 }, {
    wrapIsolation: argv => ['isolated', ...argv],
    async deadline(ms, run) {
      calls.push(ms)
      await gate.promise
      return Promise.race([run(), expiry.promise])
    },
    invoke() { calls.push('invoke'); return pending.promise }
  })
  const rejected = assert.rejects(discovery, { message: 'Fixture invocation failed' })
  await turn()
  assert.deepEqual(calls, [50])
  gate.resolve()
  await turn()
  assert.deepEqual(calls, [50, 'invoke'])
  expiry.reject(Error('private expiry'))
  await rejected
  pending.resolve({ ok: true, status: 0, error: null, stdout: 'late' })
  await turn()
  assert.deepEqual(calls, [50, 'invoke'])
})

const expected = { stateDir: '/synthetic', head: 'a'.repeat(40), mergeBase: 'b'.repeat(40), testFile: 'tests/help.test.mjs', timeoutMs: 50 }
const arms = ['head', 'merge-base']
function snapshots({ head, mergeBase, testFile } = expected) {
  return [100, 200].map((startedAt, index) => {
    const completedAt = startedAt + 2
    return { startedAt, completedAt, record: { finding_id: 'F1', head, test_file: testFile,
      verdict: 'REPRODUCED', reason: 'Synthetic result', at: new Date(index ? completedAt : startedAt).toISOString(),
      runs: arms.map((arm, i) => ({ kind: 'repro', arm, sha: i ? mergeBase : head, exit: 1 - i, marker: !i,
        timedOut: false, error: null, network: 'blocked, loopback up', processes: 'own PID namespace',
        log: { path: `evidence/logs/run-${index}${i}/${arm}.out`, bytes: 40, sha256: 'c'.repeat(64), complete: true } }))
    } }
  })
}

test('collection reads detached evidence in operation order and stops before a failed stage read', async () => {
  const { stateDir, timeoutMs } = expected
  const goodLine = 'RECHECK F1: REPRODUCED (the ledger said confirmed)'
  const correction = 'RECHECK F1: corrected confirmed -> reproduced'
  const summary = 'RECHECK: CORRECTED 1'
  const invalid = {
    prior: [goodLine.replace('confirmed', 'candidate')], reversed: [correction, goodLine],
    unrelated: [goodLine, 'other'], repeated: [goodLine, correction, correction],
    malformed: [goodLine, correction + ' ', summary], wrong: [goodLine, correction.replace('confirmed', 'candidate'), summary],
    'no correction': [goodLine], 'no summary': [goodLine, correction], 'wrong summary': [goodLine, correction, 'RECHECK: PASS']
  }
  for (const args of [[], [null]]) {
    const request = { argv: ['node'], baseEnv: {}, timeoutMs }
    await assert.rejects(runIsolatedDiscovery(request, ...args), { name: 'Error', message: 'Fixture isolation failed' })
    await assert.rejects(collectFixtureEvidence(expected, ...args), { name: 'Error', message: 'Fixture repro failed' })
  }
  const stages = [['now'], ['repro', stateDir, 'F1', { timeoutMs }], ['now'], ['read', stateDir, 'F1'],
    ['now'], ['recheck', stateDir, { timeoutMs }], ['now'], ['read', stateDir, 'F1']]
  const mismatches = {
    'capture path mismatch': { path: 'evidence/logs/run-other/head.out' },
    'capture digest mismatch': { sha256: 'd'.repeat(64) },
    'capture byte count mismatch': { bytes: 41 }
  }
  for (const [scenario, callsExpected, message, testFile = expected.testFile] of [
    ['success', 8], ['repro throws', 3, 'Fixture repro failed'], ['repro verdict', 3, 'Fixture repro failed'],
    ['JavaScript test path', 8, undefined, 'tests/help.test.js'], ['CommonJS test path', 8, undefined, 'tests/help.cjs'],
    ['repro arms', 3, 'Fixture repro failed'],
    ...Object.keys(mismatches).map(scenario => [scenario, 4, 'Fixture repro failed']),
    ['recheck throws', 7, 'Fixture recheck failed'], ['recheck checked', 7, 'Fixture recheck failed'],
    ['recheck corrected', 7, 'Fixture recheck failed'],
    ['recheck verdict', 7, 'Fixture recheck failed'], ['recheck duplicate', 7, 'Fixture recheck failed'],
    ['recheck non-string line', 7, 'Fixture recheck failed'],
    ...Object.keys(invalid).map(scenario => [scenario, 7, 'Fixture recheck failed']),
    ['invalid clock', 1, 'Fixture repro failed'], ['backwards clock', 3, 'Fixture repro failed'],
    ['stale repro', 4, 'Fixture repro failed'], ['future repro', 4, 'Fixture repro failed'],
    ['invalid completion', 3, 'Fixture repro failed'], ['stale recheck', 8, 'Fixture recheck failed']
  ]) {
    const target = { ...expected, testFile }
    const calls = [], pair = snapshots(target), [first, second] = pair, original = snapshots(target)
    const times = pair.flatMap(s => [s.startedAt, s.completedAt])
    if (scenario === 'invalid clock') times[0] = 100.5
    if (scenario === 'backwards clock') times[1] = 99
    if (scenario === 'invalid completion') times[1] = Infinity
    if (scenario === 'stale repro') first.record.at = new Date(first.startedAt - 1).toISOString()
    if (scenario === 'future repro') first.record.at = new Date(first.completedAt + 1).toISOString()
    if (scenario === 'stale recheck') second.record.at = new Date(second.startedAt - 1).toISOString()
    let reads = 0
    const deps = {
      now: () => { calls.push(['now']); return times.shift() },
      repro: async (...args) => {
        calls.push(['repro', ...args])
        if (scenario === 'repro throws') throw Error('private repro output')
        const runs = structuredClone(first.record.runs)
        if (scenario === 'repro arms') runs[1].exit = 1
        return { id: 'F1', verdict: scenario === 'repro verdict' ? 'ERROR' : 'REPRODUCED', runs }
      },
      recheck: async (...args) => {
        calls.push(['recheck', ...args])
        first.record.runs[0].log.bytes = 99
        if (scenario === 'recheck throws') throw Error('private recheck output')
        const lines = invalid[scenario] ?? [goodLine, correction, summary]
        if (scenario === 'recheck verdict') lines.shift()
        if (scenario === 'recheck duplicate') lines.push(goodLine)
        // A boxed string lets an unchecked prefix filter run without throwing.
        if (scenario === 'recheck non-string line') lines.push(Object('other recheck output'))
        return { checked: scenario === 'recheck checked' ? 2 : 1, corrected: scenario === 'recheck corrected' ? 0 : 1, lines }
      },
      readEvidenceRecord: (...args) => {
        calls.push(['read', ...args])
        const { record } = pair[reads++]
        if (reads === 1 && mismatches[scenario]) Object.assign(record.runs[0].log, mismatches[scenario])
        return record
      }
    }
    const collected = collectFixtureEvidence(target, deps)
    if (message) await assert.rejects(collected, { message }, scenario)
    else {
      await assert.doesNotReject(collected, scenario)
      const detached = await collected
      assert.deepEqual(detached, original, 'recheck cannot change the first snapshot')
      second.record.runs[0].log.bytes = 99
      assert.deepEqual(detached[1], original[1], `${scenario}: reader cannot change the second snapshot`)
    }
    assert.deepEqual(calls, stages.slice(0, callsExpected), scenario)
    if (scenario === 'success') for (const patch of [
      { stateDir: ' ' }, { timeoutMs: 0 }, { head: expected.mergeBase }, { head: 'a'.repeat(64) },
      { head: 'abc' }, { mergeBase: 'B'.repeat(40) }, { testFile: '../help.test.mjs' }
    ]) {
      calls.length = 0
      await assert.rejects(collectFixtureEvidence({ ...expected, ...patch }, deps), { message: 'Invalid fixture evidence request' })
      assert.deepEqual(calls, [])
    }
  }
})

test('snapshot validation requires exact arms, fresh distinct captures and inclusive clock windows', () => {
  for (const length of [40, 64]) {
    const target = { ...expected, head: 'a'.repeat(length), mergeBase: 'b'.repeat(length) }
    const pair = snapshots(target)
    assert.doesNotThrow(() => validateFixtureSnapshots(target, pair))
    pair[0].completedAt = pair[0].startedAt
    assert.doesNotThrow(() => validateFixtureSnapshots(target, pair), 'same millisecond')
  }
  for (const [target, fields] of [
    [p => p[0].record, { at: [new Date(99).toISOString(), new Date(103).toISOString()] }],
    [p => p[1], { record: [null], startedAt: [99, 200.5], completedAt: [199, Infinity] }],
    [p => p[1].record, { finding_id: ['F2'], head: [expected.mergeBase, 'a'.repeat(12)], test_file: ['other.test.mjs'],
      verdict: ['ERROR'], reason: [' '], at: [new Date(199).toISOString(), new Date(203).toISOString(), '1970-01-01T00:00:00.200+00:00'],
      runs: [[], [...snapshots()[1].record.runs, null], snapshots()[1].record.runs.reverse()] }],
    [p => p[1].record.runs[0], { kind: ['fix'], arm: ['base'], sha: [expected.mergeBase, 'a'.repeat(12)],
      exit: [-1, 0, 1.5], marker: [false], error: ['setup'], timedOut: [true], network: ['not blocked'], processes: ['runner only'], log: [null] }],
    [p => p[1].record.runs[1], { sha: [expected.head], exit: [null, 1], marker: [true] }],
    [p => p[1].record.runs[1].log, { complete: [false], bytes: [0, 1.5, Number.MAX_SAFE_INTEGER + 1], sha256: ['C'.repeat(64), 'c'],
      path: ['evidence/logs/run-00/merge-base.out', 'evidence/logs/run-10/merge-base.out', 'evidence/logs/run-11/head.out', 'evidence/logs/../run-11/merge-base.out'] }]
  ]) for (const [key, values] of Object.entries(fields)) for (const value of values) {
    const pair = snapshots()
    target(pair)[key] = value
    assert.throws(() => validateFixtureSnapshots(expected, pair), { message: 'Invalid fixture evidence snapshots' }, `${key}: ${value}`)
  }
})
