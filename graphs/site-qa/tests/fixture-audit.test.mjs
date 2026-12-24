import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ledgerProblems } from '../../../core/skills/findings/findings.mjs'
import { auditFixture } from '../optional/site-qa/fixture-audit.mjs'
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

test('validates options before sampling and detaches healthy measurements without staging', async t => {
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

test('rejects contradictory or missing handoffs before allocation, including accepted ledger evidence fields', async t => {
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

test('awaits private staging and guards the actual recheck boundary with a private baseline', async t => {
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

test('cleans up setup and callback failures and blocks changed staging before recheck', async t => {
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
