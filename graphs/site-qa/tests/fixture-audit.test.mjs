import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ledgerProblems, readLedger, reconcile, REPRODUCED_CONFIDENCE, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { reference, writePrivate } from '../../../core/skills/verify/retention.mjs'
import { markerFor, readEvidenceRecord } from '../../hunt/skills/bughunt/evidence.mjs'
import { auditFixture, runFixtureAudit } from '../optional/site-qa/fixture-audit.mjs'
import { renderFixtureTest } from '../optional/site-qa/fixture-browser.mjs'
import { baseLine, confirmFixtureRegression, headLine } from '../optional/site-qa/fixture-finding.mjs'
import { loadFixture } from '../optional/site-qa/fixture-loader.mjs'

const target = { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) }
const fixtureId = 'site-qa-fixture', assertion = { method: 'GET', path: '/help', expectedStatus: 200 }
const executablePath = '/mock browser/chromium', testFile = 'tests/bughunt-f1.test.mjs'
const checkout = fs.realpathSync(new URL('../../../', import.meta.url))
const ready = helpStatus => ({ ready: true, path: '/help', homeStatus: 200, helpStatus })
const json = path => JSON.parse(fs.readFileSync(path, 'utf8'))
const paths = state => ['intake.json', 'ledger.json', 'repro/F1/repro.json', 'repro/F1/files/' + testFile].map(file => join(state, file))
const counts = (...mocks) => mocks.map(mock => mock.mock.callCount())

function setup(t, change = () => {}) {
  const mkdtemp = fs.mkdtempSync, root = mkdtemp(join(fs.realpathSync(tmpdir()), 'audit-test-'))
  const [repo, parent, common] = ['repo', 'temp', 'common'].map(dir => fs.mkdirSync(join(root, dir), { recursive: true }))
  const nodeModules = join(repo, 'node_modules'), sentinel = join(parent, 'qa-status')
  fs.writeFileSync(sentinel, 'unchanged')
  const allocate = t.mock.method(fs, 'mkdtempSync', mkdtemp), git = { ...target, tree: '', status: 0 }
  t.mock.method(cp, 'spawnSync', (cmd, args, { env }) => {
    assert.deepEqual([cmd, env.GIT_DIR, env.GIT_WORK_TREE, env.CI], ['git', undefined, undefined, 'true'])
    const queries = {
      [JSON.stringify(['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'])]: common + '\n',
      [JSON.stringify(['-C', repo, 'rev-parse', 'HEAD', 'HEAD^'])]: git.head + '\n' + git.mergeBase + '\n',
      [JSON.stringify(['-C', repo, 'ls-tree', '--full-tree', '--name-only', target.head, '--', testFile])]: git.tree
    }
    assert.ok(Object.hasOwn(queries, JSON.stringify(args)), JSON.stringify(args))
    return { status: git.status, stdout: queries[JSON.stringify(args)] }
  })
  for (const [key, value] of Object.entries({ TMPDIR: parent, GIT_DIR: '/wrong', GIT_WORK_TREE: '/wrong' })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(root, { recursive: true, force: true }) })
  const options = { mode: 'regression', executablePath, nodeModules }, skepticCalls = [], produced = []
  const sample = t.mock.fn(async (request, consume) => {
    assert.deepEqual([request.executablePath, request.nodeModules], [executablePath, nodeModules])
    fs.mkdirSync(nodeModules, { recursive: true })
    const healthy = request.mode === 'healthy'
    const handoff = { repo, ...target, fixtureId, assertion: { ...assertion },
      headSamples: [ready(healthy ? 200 : 404), ready(healthy ? 200 : 404)], baseSamples: [ready(200), ready(200)] }
    handoff.ledger = healthy ? null : await confirmFixtureRegression({ ...handoff,
      sources: { head: headLine + '\n', mergeBase: baseLine + '\n' }, diff: { ...target, files: [
        { path: 'help.mjs', status: 'M', addedLines: [[1, headLine]], removedLines: [[1, baseLine]] }
      ] } }, claim => { skepticCalls.push(claim); return request.skeptic(new Proxy(claim, { get: () => assert.fail('skeptic read the claim') })) })
    produced.push(handoff)
    try { change(handoff); return await consume(handoff) }
    finally { fs.rmSync(repo, { recursive: true }) }
  })
  const stage = t.mock.fn(), recheck = t.mock.fn()
  return { repo, parent, common, nodeModules, git, sample, stage, recheck, allocate, skepticCalls, produced,
    run: (patch, overrides) => auditFixture({ ...options, ...patch }, { withFixtureSamples: sample, stage, recheck, ...overrides }),
    clean: () => { assert.deepEqual(fs.readdirSync(parent), ['qa-status']); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged') } }
}

await test('validates options before sampling and detaches healthy measurements without staging', async t => {
  const s = setup(t)
  for (const [patch, deps] of [[{ mode: 'other' }], [{ executablePath: 'relative' }], [{ executablePath: '/bad\0path' }],
    [{ nodeModules: 'relative' }], [{ nodeModules: '/bad\0path' }], [{}, { withFixtureSamples: null }],
    [{}, { stage: false }], [{}, { recheck: false }]]) {
    await assert.rejects(s.run(patch, deps), { name: 'TypeError', message: 'Invalid fixture audit options' })
  }
  assert.equal(s.sample.mock.callCount(), 0)
  const result = await s.run({ mode: 'healthy' })
  s.produced[0].assertion.path = '/changed'
  assert.deepEqual(result, { target, fixtureId, assertion, result: null })
  assert.deepEqual([...counts(s.allocate, s.stage, s.recheck), s.skepticCalls.length], [0, 0, 0, 0])
  s.clean()
})

await test('rejects contradictory or missing handoffs before allocation, including accepted ledger evidence fields', async t => {
  const cases = [
    ...[undefined, null].map(value => [String(value), d => { d.ledger = value }, 'Missing regression fixture ledger']),
    ['malformed', d => { d.ledger.runs = false }], ['wrong key', d => { d.ledger.key = 'other' }],
    ['ledger target', d => { d.ledger.target.mergeBase = target.head }],
    ...['c'.repeat(40), target.mergeBase, 'a'.repeat(64), 'a'].map(head => [`head ${head}`, d => { d.head = head }]),
    ['fixture', d => { d.fixtureId = 'other' }], ['assertion', d => { d.assertion.path = '/' }],
    ['sample route', d => { d.headSamples[1].path = '/' }], ['not ready', d => { d.baseSamples[0].ready = false }],
    ['base status', d => { d.baseSamples[1].helpStatus = 404 }], ['head status', d => { d.headSamples[0].helpStatus = 200 }],
    ['home status', d => { d.headSamples[0].homeStatus = 404 }], ['sparse pair', d => { delete d.baseSamples[0] }],
    ...Object.entries({ finding_id: 'F2', verification_status: 'candidate', stale: true, confidence: 78,
      head: target.mergeBase, file_path: 'other.mjs', line_range: [1, 2], evidence: [{ file: 'help.mjs', line: 1, quote: baseLine }]
    }).map(([key, value]) => [key, d => { d.ledger.findings[0][key] = value }]),
    ...Object.entries({ reproduction_artifact: { verdict: 'REPRODUCED' },
      test_results: [{ kind: 'repro', arm: 'head', sha: target.head, exit: 2, timedOut: false, marker: true, error: null }]
    }).map(([key, value]) => [key, d => { d.ledger.findings[0][key] = value; assert.deepEqual(ledgerProblems(d.ledger), []) }])
  ]
  let alter
  const s = setup(t, d => alter(d))
  for (const [label, change, message = 'Contradictory fixture handoff'] of cases) {
    alter = change
    await assert.rejects(s.run(), { message }, label)
  }
  assert.deepEqual([...counts(s.allocate, s.stage, s.recheck), s.skepticCalls.length], [0, 0, 0, cases.length])
  s.clean()
})

await test('awaits private staging and guards the actual recheck boundary with a private baseline', async t => {
  const s = setup(t, d => { d.ledger.findings[0].description = 'An alternate description.' })
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), opts = { timeoutMs: 7 }, data = { checked: 1 }
  const consumer = async ({ expected, confirmed, publishedDir, recheck }) => {
    entered.resolve({ expected, publishedDir, recheck })
    await release.promise
    confirmed.findings[0].verification_status = 'candidate'
    assert.throws(() => recheck(publishedDir, opts), /Fixture staged files rejected/)
    return recheck(expected.stateDir, opts)
  }
  const run = s.run({}, { stage: consumer, recheck: s.recheck })
  const { expected, publishedDir, recheck } = await Promise.race([entered.promise, run])
  const { stateDir } = expected, root = dirname(stateDir), [intake, ledger, spec, artifact] = paths(stateDir)
  try {
    assert.deepEqual([expected, fs.statSync(root).mode & 0o777], [{ ...target, stateDir, testFile }, 0o700])
    assert.deepEqual([dirname(root), fs.readdirSync(root).sort(), fs.readdirSync(publishedDir)], [s.parent, ['published', 'staging'], []])
    assert.ok(fs.existsSync(s.nodeModules))
    s.recheck.mock.mockImplementation((state, forwarded) => {
      assert.equal(state, stateDir)
      assert.equal(forwarded, opts)
      assert.deepEqual([json(intake), json(spec)], [{ repo: s.repo, key: fixtureId, target }, { test_file: testFile }])
      assert.deepEqual([fs.lstatSync(artifact).isFile(), fs.readFileSync(artifact)], [true, Buffer.from(renderFixtureTest(executablePath, loadFixture))])
      const original = s.produced[0].ledger, stored = json(ledger), [finding] = stored.findings
      assert.deepEqual([original.findings[0].reproduction_artifact, original.findings[0].test_results], [null, []])
      const { how_it_fails, ...metadata } = finding.reproduction_artifact
      assert.deepEqual(metadata, { written: true, test_file: testFile, path: artifact, verdict: null, reason: '' })
      assert.match(how_it_fails, /^(?=[^\n]*404)(?=[^\n]*BUGHUNT-F1)[^\n]+$/)
      finding.reproduction_artifact = null
      assert.deepEqual(stored, original)
      return data
    })
  } finally { release.resolve() }
  const output = await run
  data.checked = 2
  assert.deepEqual(output, { target, fixtureId, assertion, result: { checked: 1 } })
  assert.throws(() => recheck(stateDir, opts), /Fixture staged files rejected/)
  assert.deepEqual([s.recheck.mock.callCount(), s.skepticCalls.length, fs.existsSync(s.repo)], [1, 1, false])
  s.clean()
})

await test('cleans up setup and callback failures and blocks changed staging before recheck', async t => {
  const s = setup(t), error = Error('stage rejected'), denied = Object.assign(Error('write denied'), { code: 'EACCES' })
  const open = fs.openSync, hunt = fs.mkdirSync(join(dirname(s.repo), 'hunt'), { recursive: true })
  fs.symlinkSync(hunt, join(s.common, 'bughunt'))
  for (const parent of [s.repo, s.nodeModules, hunt, checkout]) {
    process.env.TMPDIR = parent
    await assert.rejects(s.run(), /Fixture temp parent excluded/)
  }
  process.env.TMPDIR = s.parent
  s.git.status = 1
  await assert.rejects(s.run(), /Fixture Git failed/)
  Object.assign(s.git, { status: 0, tree: testFile + '\n' })
  await assert.rejects(s.run(), /Fixture staged files rejected/)
  s.git.tree = ''
  assert.deepEqual(counts(s.allocate, s.stage, s.recheck), [0, 0, 0])
  const failWrite = t.mock.method(fs, 'openSync', (path, ...args) => {
    if (String(path).endsWith('/repro.json')) throw denied
    return open(path, ...args)
  })
  try { await assert.rejects(s.run(), actual => actual === denied) }
  finally { failWrite.mock.restore() }
  s.clean()
  await assert.rejects(s.run({}, { stage: async () => { await Promise.resolve(); throw error } }), actual => actual === error)
  s.clean()
  for (const [label, mutate] of [
    ['removed', (_, a) => fs.unlinkSync(a)], ['changed bytes', (_, a) => fs.appendFileSync(a, 'changed')],
    ['replacement', (_, a) => { fs.renameSync(a, a + '.old'); fs.copyFileSync(a + '.old', a) }],
    ['symlink', (_, a) => { fs.renameSync(a, a + '.old'); fs.symlinkSync(a + '.old', a) }],
    ['spec', state => fs.writeFileSync(paths(state)[2], '{"test_file":"other.test.mjs"}')],
    ['intake', state => fs.writeFileSync(paths(state)[0], JSON.stringify({ ...json(paths(state)[0]), target: {} }))],
    ['ledger', state => { const path = paths(state)[1], doc = json(path); doc.findings[0].verification_status = 'candidate'; fs.writeFileSync(path, JSON.stringify(doc)) }],
    ['Git drift', () => { s.git.mergeBase = 'c'.repeat(40) }]
  ]) {
    const stage = t.mock.fn(async ({ expected: { stateDir }, recheck }) => {
      await Promise.resolve().then(() => mutate(stateDir, paths(stateDir)[3]))
      return recheck(stateDir, {})
    })
    await assert.rejects(s.run({}, { stage }), /Fixture staged files rejected/, label)
    assert.deepEqual(counts(stage, s.recheck), [1, 0], label)
    s.clean()
  }
})

const summaryLines = ['RECHECK F1: REPRODUCED (the ledger said confirmed)', 'RECHECK F1: corrected confirmed -> reproduced', 'RECHECK: CORRECTED 1']
const denied = Object.assign(Error('write denied'), { code: 'EACCES' }), failed = Error('mock runner or publisher failed')
async function production(t, exercise) {
  const s = setup(t), { mkdirSync, openSync, readFileSync, rmSync } = fs
  let d
  const destination = path => fs.existsSync(path)
    ? { exists: true, bytes: readFileSync(path), ino: fs.lstatSync(path, { bigint: true }).ino } : { exists: false, bytes: null, ino: null }
  t.mock.method(fs, 'mkdirSync', (path, ...args) => {
    const result = mkdirSync(path, ...args), root = s.allocate.mock.calls.at(-1)?.result
    if (!d || d.root || !root || path !== join(root, 'published')) return result
    Object.assign(d, { root, state: join(root, 'staging'), path: join(path, 'ledger.json') })
    if (d.seeded) fs.writeFileSync(d.path, 'sentinel\0bytes')
    d.before = destination(d.path); return result
  })
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (d?.fault === 'denied' && d.before && path === paths(d.state)[2]) throw denied
    return openSync(path, ...args)
  })
  t.mock.method(fs, 'rmSync', (path, ...args) => {
    if (path === d?.root) d.after = destination(d.path)
    return rmSync(path, ...args)
  })
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (d?.staged && path === paths(d.state)[1]) d.events.push('staged read')
    if (d?.staged && d.logs.includes(path) && args[0] === 'utf8') d.events.push(path)
    return readFileSync(path, ...args)
  })
  syncBuiltinESMExports()
  function measure(index) {
    const { state, fault } = d, at = 100 * (index + 1)
    const runs = ['head', 'merge-base'].map((arm, i) => {
      const n = index * 2 + i, path = join(state, 'evidence', 'logs', 'run-' + (index ? 'B' : 'A') + i, arm + '.out')
      const marker = i === 0 || (!index && fault === 'marked base')
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writePrivate(path, (marker !== (fault === 'marker ' + n) ? markerFor('F1') : 'clean') + ' sample\n'); d.logs.push(path)
      const log = reference(state, path)
      if (fault === 'byte count ' + n) log.bytes++
      return { kind: 'repro', arm, sha: i ? target.mergeBase : target.head, exit: i ? 0 : index + 1,
        marker, timedOut: false, error: null, network: 'blocked, loopback up', processes: 'own PID namespace', log }
    })
    if (index ? fault === 'nonzero base' : fault === 'bad head') runs[index].exit = index ? 2 : 0
    if (index && fault === 'duplicate') runs[0].log = d.snapshots[0].record.runs[0].log
    const record = { finding_id: 'F1', head: target.head, test_file: testFile, verdict: 'REPRODUCED', runs,
      reason: index ? 'second observation' : 'first observation', at: new Date(index && fault === 'stale' ? 100 : at).toISOString() }
    d.snapshots.push({ record: structuredClone(record), startedAt: at, completedAt: at + 1 })
    if (fault !== 'missing record' || index) fs.writeFileSync(join(state, 'evidence', 'F1.json'), JSON.stringify(record))
    return record
  }
  const run = (fault = '', seeded = false, patch = {}, overrides = {}) => {
    d = { fault, seeded, events: [], logs: [], snapshots: [] }
    const times = [100, 101, 200, 201], check = (state, opts) => assert.deepEqual(
      [state, opts, process.umask(), json(paths(state)[0]).target, json(paths(state)[2]).test_file], [d.state, { timeoutMs: 7 }, 0o022, target, testFile])
    const deps = { withFixtureSamples: s.sample, now: () => times.shift(),
      repro(state, id, opts) {
        d.events.push('repro'); check(state, opts); assert.equal(id, 'F1')
        if (fault === 'repro throws') throw failed
        const { verdict, reason, runs } = measure(0), art = paths(state)[3]
        if (fault === 'missing artifact') fs.unlinkSync(art)
        if (fault === 'edited artifact') fs.appendFileSync(art, 'edit')
        if (fault === 'run metadata') runs[0].command = ['different']
        return d.first = { id, verdict, reason: fault === 'reason' ? 'different' : reason, runs }
      },
      recheck(state, opts) {
        d.events.push('recheck'); check(state, opts)
        for (const first of [d.first, d.firstRead]) { first.reason = 'mutated'; first.runs[0].exit = 9 }
        const record = measure(1), path = paths(state)[1]
        d.staged = reconcile(d.baseline = readLedger(path, fixtureId), { F1: record }).ledger
        writeLedger(path, d.staged); d.events.push('staged write')
        const log = d.logs[Number(fault.at(-1))]
        if (fault.startsWith('missing log ')) fs.unlinkSync(log)
        if (fault.startsWith('digest ')) fs.writeFileSync(log, readFileSync(log, 'utf8').replace('sample', 'edited'))
        if (fault === 'missing ledger') fs.unlinkSync(path)
        if (fault === 'invalid ledger') fs.writeFileSync(path, '{}')
        if (fault === 'divergent ledger') writeLedger(path, { ...d.staged, findings: [{ ...d.staged.findings[0], description: 'Different finding.' }] })
        if (fault === 'recheck throws') throw failed
        return { checked: 1, corrected: 1, lines: fault === 'wrong lines' ? [...summaryLines].reverse() : summaryLines }
      },
      readEvidenceRecord(state, id) {
        d.events.push('read F1'); assert.deepEqual([state, id], [d.state, 'F1'])
        const record = readEvidenceRecord(state, id); d.firstRead ??= record; return record
      },
      publish(path, ledger) {
        d.events.push('publish')
        assert.deepEqual([path, process.umask(), ledger], [d.path, 0o077, d.staged])
        if (fault === 'publish throws') throw failed
        writeLedger(path, fault === 'unequal readback' ? d.baseline : ledger)
        if (fault === 'wrong mode') fs.chmodSync(path, 0o644)
      }
    }
    return runFixtureAudit({ mode: 'regression', executablePath, nodeModules: s.nodeModules, timeoutMs: 7, ...patch }, { ...deps, ...overrides })
  }
  const ambient = process.umask(0o022)
  try { await exercise({ ...s, run, data: () => d }) }
  finally { process.umask(ambient) }
}
await test('checks detached measurements and staged promotion before one private publication', t => production(t, async p => {
  let inspected
  const output = await p.run('', false, { async inspectPublished(path) {
    await new Promise(resolve => setImmediate(resolve))
    const { state, path: expected } = p.data()
    assert.deepEqual([path, process.umask(), fs.lstatSync(path).mode & 0o7777, fs.existsSync(paths(state)[3]), fs.existsSync(p.nodeModules)], [expected, 0o022, 0o600, true, true])
    inspected = readLedger(path, fixtureId)
  } })
  const { events, logs, baseline, staged, snapshots, root } = p.data()
  assert.deepEqual(events, ['repro', 'read F1', 'recheck', 'staged write', 'read F1', ...logs, 'staged read', 'publish'])
  const [finding] = inspected.findings, second = snapshots[1].record
  assert.deepEqual([output, inspected], [{ target, fixtureId, assertion, result: { ledger: staged, snapshots } }, staged])
  assert.deepEqual([finding.verification_status, finding.confidence, finding.reproduction_artifact.reason], ['reproduced', REPRODUCED_CONFIDENCE, second.reason])
  assert.deepEqual(finding.test_results, second.runs.map(({ kind, arm, sha, exit, timedOut, marker, error }) => ({ kind, arm, sha, exit, timedOut, marker, error })))
  const change = { field: 'verification_status', from: 'confirmed', to: 'reproduced', why: 'evidence recheck: ' + second.reason }
  assert.deepEqual([finding.history, structuredClone(output), fs.existsSync(root)], [[...baseline.findings[0].history, change], output, false])
}))
await test('preserves both destination states on every prepublication fault', t => production(t, async p => {
  const first = ['repro', 'read F1'], second = [...first, 'recheck', 'staged write']
  const cases = [
    [error => error === denied, [], ['denied']], [/Fixture repro failed/, ['repro'], ['marked base', 'bad head', 'repro throws']],
    [/Fixture repro failed/, first, ['missing record']], [/Fixture recheck failed/, first, ['missing artifact', 'edited artifact']],
    [/Fixture recheck failed/, second, ['wrong lines', 'recheck throws']], [/Fixture recheck failed/, null, ['nonzero base', 'stale', 'duplicate']],
    [/Fixture repro result disagrees with evidence/, null, ['reason', 'run metadata']],
    [/Staged fixture ledger differs from expected promotion/, null, ['missing ledger', 'divergent ledger']],
    [/is not a sound findings ledger/, null, ['invalid ledger']],
    [/Fixture capture disagrees with evidence/, null, ['missing log', 'digest', 'byte count', 'marker'].flatMap(fault => [0, 1, 2, 3].map(i => fault + ' ' + i))]
  ]
  for (const [error, order, faults] of cases) for (const fault of faults) for (const seeded of [false, true]) {
    await assert.rejects(p.run(fault, seeded), error, fault)
    const { before, after, root, events, logs } = p.data()
    assert.deepEqual(events.filter(event => !logs.includes(event) && event !== 'staged read'), order ?? [...second, 'read F1'], fault)
    const initial = { exists: seeded, bytes: seeded ? Buffer.from('sentinel\0bytes') : null, ino: seeded ? before.ino : null }
    assert.deepEqual([before, after, fs.existsSync(root), typeof before.ino], [initial, initial, false, seeded ? 'bigint' : 'object'], fault)
  }
}))

await test('rejects asynchronous publisher results after restoring the umask', t => production(t, async p => {
  const results = [
    ['pending promise', () => Promise.withResolvers().promise],
    ['rejected promise', () => Promise.reject(failed)],
    ['thenable', () => ({
      get then() {
        assert.equal(process.umask(), 0o022)
        return () => assert.fail('the audit started the thenable')
      }
    })]
  ]
  for (const [label, result] of results) {
    const inspectPublished = t.mock.fn()
    const publish = t.mock.fn((path, ledger) => {
      assert.equal(process.umask(), 0o077)
      writeLedger(path, ledger)
      return result()
    })
    await assert.rejects(p.run('', false, { inspectPublished }, { publish }),
      { name: 'TypeError', message: /publisher.*synchronous/i }, label)
    assert.deepEqual([...counts(publish, inspectPublished), process.umask(), fs.existsSync(p.data().root)], [1, 0, 0o022, false], label)
  }
}))
await test('validates new inputs early and restores permissions on publication failures', t => production(t, async p => {
  for (const [patch, overrides] of [
    ...[undefined, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '7'].map(timeoutMs => [{ timeoutMs }]),
    [{ mode: 'healthy', timeoutMs: null }], [{ inspectPublished: false }], [{}, { publish: async () => {} }],
    ...['withFixtureSamples', 'now', 'repro', 'recheck', 'readEvidenceRecord', 'publish'].map(key => [{}, { [key]: null }])
  ]) await assert.rejects(p.run('', false, patch, overrides), { name: 'TypeError', message: 'Invalid fixture audit options' })
  assert.deepEqual(counts(p.sample, p.allocate), [0, 0])
  assert.deepEqual([await p.run('', false, { mode: 'healthy', timeoutMs: undefined }), p.allocate.mock.callCount(), p.data().events],
    [{ target, fixtureId, assertion, result: null }, 0, []])
  for (const [fault, error] of [['publish throws', actual => actual === failed],
    ['wrong mode', /Published fixture ledger must be a private regular file/], ['unequal readback', /Published fixture ledger differs from staging/]]) {
    await assert.rejects(p.run(fault, false, { inspectPublished: () => assert.fail('inspection followed an invalid publication') }), error)
    assert.deepEqual([p.data().events.filter(event => event === 'publish').length, process.umask(), fs.existsSync(p.data().root)],
      [1, 0o022, false], fault)
  }
}))
