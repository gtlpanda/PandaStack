import test from 'node:test'
import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
const live = process.env.SITE_QA_CHROMIUM_SPIKE === '1', dir = 'graphs/site-qa/optional/site-qa', file = 'graphs/site-qa/integration/chromium-spike.test.mjs'
const read = path => process.getBuiltinModule('fs').readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
test('PR only, read-only, locked local CLI before isolated evidence', () => {
  const yaml = read('.github/workflows/site-qa-spike.yml'); assert.doesNotMatch(yaml, /sudo|apt-get|--with-deps/)
  assert.deepEqual(yaml.trimEnd().split('\n').filter(s => !s.startsWith('          ')), [
    'name: Site QA Chromium spike', 'on: [pull_request]', 'permissions: { contents: read }', 'jobs:', '  chromium-spike:',
    "    if: ${{ github.head_ref == 'spike/site-qa-chromium' }}", '    runs-on: ubuntu-22.04', '    timeout-minutes: 20', '    steps:',
    '      - { uses: actions/checkout@v4, with: { persist-credentials: false } }', '      - { uses: actions/setup-node@v4, with: { node-version: 24 } }',
    '      - run: env -u SITE_QA_CHROMIUM_SPIKE node --test ' + file, '      - run: |',
    '      - run: npm ci --prefix ' + dir + ' --ignore-scripts --no-audit --no-fund',
    '      - run: node ' + dir + '/node_modules/playwright/cli.js install chromium', '      - run: SITE_QA_CHROMIUM_SPIKE=1 node --test ' + file])
  const pkg = JSON.parse(read(dir + '/package-lock.json')).packages['node_modules/playwright']
  assert.deepEqual([pkg.version, pkg.bin.playwright], [JSON.parse(read(dir + '/package.json')).dependencies.playwright, 'cli.js'])
})
const forbidden = []
if (!live) {
  const guard = (obj, ...names) => names.forEach(k => test.mock.method(obj, k, () => { forbidden.push(k); throw Error(k) }))
  guard(process.getBuiltinModule('fs'), 'writeFileSync', 'mkdirSync', 'mkdtempSync', 'symlinkSync')
  guard(process.getBuiltinModule('child_process'), 'spawnSync', 'spawn', 'execFile', 'exec')
  guard(process.getBuiltinModule('net').Server.prototype, 'listen'); guard(process.getBuiltinModule('net').Socket.prototype, 'connect')
  if (process.getuid) guard(process, 'getuid') // first live isolation probe
  guard(globalThis, 'fetch'); syncBuiltinESMExports()
  test.after(() => { test.mock.restoreAll(); syncBuiltinESMExports() })
}
const HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40), TEST = 'tests/chromium-spike.test.mjs', PREFIX = 'SPIKE_TELEMETRY '
const GIT_VERSION = /^git version \d+\.\d+\.\d+[.\w-]*$/
const metrics = { node: 'v24.1.0', playwright: '1.62.1', chromium: '140.0.1.2', ready: true,
  browserClosed: true, serverClosed: true, launch: 0, navigation: 2, cleanup: 3 }
const fixture = (healthy = false, capture = 'first') => ({
  record: { finding_id: 'F1', head: healthy ? BASE : HEAD, verdict: healthy ? 'NOT_REPRODUCED' : 'REPRODUCED',
    test_file: TEST, at: '2026-12-21T00:00:00.000Z', runs: (healthy ? ['head'] : ['head', 'merge-base']).map((arm, i) => {
      const marker = i === 0 && !healthy
      const log = { path: `evidence/logs/run-${capture}${i + 1}/${arm}.out`, sha256: 'c'.repeat(64), bytes: 100, complete: true }
      return { kind: 'repro', arm, sha: marker ? HEAD : BASE, exit: Number(marker), marker, error: null, timedOut: false,
        network: 'blocked, loopback up', processes: 'own PID namespace', log }
    }) },
  telemetry: Array.from({ length: healthy ? 1 : 2 }, () => ({ ...metrics, error: null })), git: 'git version 2.43.0', duration: 10, workRemoved: true
})
test('strict observations accept marked regressions and a healthy one-arm control', () => {
  for (const healthy of [false, true]) assertObservation(fixture(healthy), HEAD, BASE, healthy)
  assert.doesNotThrow(() => assertObservation(fixture(false, 'second'), HEAD, BASE, false, fixture().record.runs))
})
test('failed observations retain only independently valid measurements', () => {
  const o = fixture(), report = { step: 'repro', observations: [] }
  Object.assign(o.record, { verdict: 'ERROR', reason: 'private tail' }); o.record.runs[0].error = 'private launch error'
  Object.assign(o.telemetry[0], { ready: false, chromium: 'private version', screenshot: 'private screenshot' })
  o.telemetry[1].navigation = -1; o.workRemoved = false
  assert.throws(() => validateAndReport(report, o, HEAD, BASE), assert.AssertionError)
  const { chromium, ...withoutVersion } = metrics, { navigation, ...withoutTiming } = metrics
  assert.deepEqual(JSON.parse(JSON.stringify(report)).observations, [{ step: 'repro', verdict: 'ERROR', duration: 10,
    workRemoved: false, arms: [{ ...withoutVersion, arm: 'head', exit: 1, ready: false }, { ...withoutTiming, arm: 'merge-base', exit: 0 }] }])
})
test('isolation gate blocks unsupported callers and each missing capability', async () => {
  const probe = { pidns: true, network: true, loopback: true, timeout: true }
  for (const [platform, uid] of [['darwin', 1], ['linux', 0], ['linux', undefined]])
    await assert.rejects(requireIsolation(platform, uid, () => assert.fail('loaded isolation'), {}), /Linux non-root/)
  for (const key of Object.keys(probe)) for (const value of [undefined, false, 1])
    await assert.rejects(requireIsolation('linux', 1, async () => ({ isolation: () => ({ ...probe, [key]: value }) }), {}), /isolation unavailable/)
  const report = {}; await requireIsolation('linux', 1, async () => ({ isolation: () => probe }), report); assert.deepEqual(report.probe, probe)
})
test('browser arm setup failures do not emit a finding marker', async () => {
  for (const stage of ['dependencies', 'server', 'launch']) {
    const fail = () => { throw Error('private failure') }, rows = [], calls = [], listens = []
    const server = { listen: (...args) => listens.push(args), close: done => done(), closeAllConnections() {} }
    const load = async () => {
      if (stage === 'dependencies') fail()
      return { createServer: stage === 'server' ? fail : () => server, once: async () => {}, html: 'wrong', version: '1.62.1',
        chromium: { launch(options) { calls.push(options); fail() } } }
    }
    await assert.rejects(browserArm({ executablePath: 'synthetic', marker: 'fixture marker' }, load, row => rows.push(row)), /^Error: spike setup or cleanup failed$/)
    assert.deepEqual([rows[0]?.error, rows[0]?.serverClosed], stage === 'launch' ? ['launch', true] : ['setup', false])
    assert.deepEqual(listens, stage === 'launch' ? [[0, '127.0.0.1']] : [])
    assert.deepEqual(calls, stage === 'launch' ? [{ executablePath: 'synthetic', chromiumSandbox: true, timeout: 15000 }] : [])
    assert.doesNotMatch(JSON.stringify(rows), /fixture marker|private failure/)
  }
})
test('strict observations reject invalid evidence and telemetry', () => {
  const badDurations = [-1, NaN, Infinity, null], wrongCapture = 'evidence/logs/run-first1/merge-base.out', changes = [
    [o => o, { record: [undefined], telemetry: [[fixture().telemetry[0]]], workRemoved: [false], git: ['', [fixture().git]], duration: badDurations }],
    [o => o.record, { runs: [[], [null, fixture().record.runs[1]], [fixture().record.runs[0], fixture().record.runs[0]]],
      at: ['invalid', '0'], ...Object.fromEntries(['head', 'verdict', 'finding_id', 'test_file'].map(k => [k, ['invalid']])) }],
    [o => o.record.runs[0], { sha: [BASE], arm: ['other'], kind: ['fix'], exit: [null, 0], marker: [false],
      timedOut: [true], error: ['setup'], network: ['not blocked'], processes: ['runner only'], log: [undefined] }],
    [o => o.record.runs[1], { sha: [HEAD], exit: [null, 1], marker: [true] }],
    [o => o.record.runs[0].log, { complete: [false], bytes: [-1], sha256: ['', ['c'.repeat(64)]], path: ['', wrongCapture, 'evidence/logs/../../private.out'] }],
    [o => o.record.runs[1].log, { path: [wrongCapture] }],
    [o => o.telemetry[0], { ready: [false], browserClosed: [false], serverClosed: [false], error: ['setup'],
      ...Object.fromEntries(Object.keys(versions).map(k => [k, ['invalid', [metrics[k]]]])),
      ...Object.fromEntries(timingFields.map(k => [k, badDurations])) }]
  ]
  for (const healthy of [false, true]) {
    const bad = fixture(healthy); bad.record.runs[0].marker = healthy
    assert.throws(() => assertObservation(bad, HEAD, BASE, healthy), assert.AssertionError, 'head marker')
  }
  for (const [target, fields] of changes) for (const [key, values] of Object.entries(fields)) for (const value of values) {
    const o = fixture(); target(o)[key] = value
    assert.throws(() => assertObservation(o, HEAD, BASE), assert.AssertionError, `${key}: ${String(value)}`)
  }
  const first = fixture(), second = fixture(false, 'second')
  for (const path of [first.record.runs[1].log.path, wrongCapture]) {
    second.record.runs[1].log.path = path
    assert.throws(() => assertObservation(second, HEAD, BASE, false, first.record.runs), assert.AssertionError, 'stale recheck capture')
  }
})
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
const durationOK = v => Number.isFinite(v) && v >= 0
const versions = { node: /^v\d+\.\d+\.\d+$/, playwright: /^\d+\.\d+\.\d+$/, chromium: /^\d+\.\d+\.\d+\.\d+$/ }
const cleanupFields = ['ready', 'browserClosed', 'serverClosed'], timingFields = ['launch', 'navigation', 'cleanup']
function validateAndReport(report, o, ...expected) {
  const { record, telemetry, duration, workRemoved } = o, verdict = ['REPRODUCED', 'NOT_REPRODUCED', 'PREEXISTING', 'ERROR'].find(v => v === record?.verdict)
  const entry = { step: report.step, verdict, duration: durationOK(duration) ? duration : undefined, workRemoved }
  entry.arms = Array.isArray(record?.runs) ? record.runs.map((a, i) => {
    const t = telemetry[i] ?? {}, arm = { arm: ['head', 'merge-base'].find(name => name === a?.arm),
      exit: a?.exit === null || Number.isInteger(a?.exit) ? a.exit : undefined }
    for (const [k, pattern] of Object.entries(versions)) if (matches(t[k], pattern)) arm[k] = t[k]
    for (const k of cleanupFields) if (typeof t[k] === 'boolean') arm[k] = t[k]
    for (const k of timingFields) if (durationOK(t[k])) arm[k] = t[k]
    return arm
  }) : []
  report.observations.push(entry); assertObservation(o, ...expected)
}
function captureDirectory(log, arm) {
  assert.ok(log?.complete === true, 'capture completeness')
  const path = typeof log.path === 'string' && /^(evidence\/logs\/run-[a-zA-Z0-9]+)\/(head|merge-base)\.out$/.exec(log.path)
  assert.ok(path && path[2] === arm, 'capture path for arm')
  assert.ok(matches(log.sha256, /^[a-f0-9]{64}$/) && Number.isSafeInteger(log.bytes) && log.bytes > 0, 'capture reference')
  return path[1]
}
function assertObservation(o, head, base, healthy = false, previousRuns = []) {
  const ok = assert.ok, r = o?.record, n = healthy ? 1 : 2
  ok(r && r.finding_id === 'F1' && r.head === (healthy ? base : head), 'record identity')
  ok(r.verdict === (healthy ? 'NOT_REPRODUCED' : 'REPRODUCED') && r.test_file === TEST, 'record verdict/test')
  ok(typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)) && new Date(r.at).toISOString() === r.at, 'record timestamp')
  ok(Array.isArray(r.runs) && r.runs.length === n && Array.isArray(o.telemetry) && o.telemetry.length === n, 'arm count')
  ok(matches(o.git, GIT_VERSION) && durationOK(o.duration) && o.workRemoved === true, 'operation metadata')
  const captures = new Set(previousRuns.map(a => captureDirectory(a.log, a.arm)))
  for (let i = 0; i < n; i++) {
    const a = r.runs[i], t = o.telemetry[i], marked = i === 0 && !healthy
    ok(a && a.kind === 'repro' && a.arm === (i ? 'merge-base' : 'head'), 'arm identity')
    ok(a.sha === (marked ? head : base) && a.exit === (marked ? 1 : 0) && a.marker === marked, 'arm outcome')
    ok(a.error === null && a.timedOut === false, 'arm execution')
    ok(a.network === 'blocked, loopback up' && a.processes === 'own PID namespace', 'arm isolation')
    const capture = captureDirectory(a.log, a.arm); ok(!captures.has(capture), 'fresh capture'); captures.add(capture)
    ok(t && cleanupFields.every(k => t[k] === true) && t.error === null, 'readiness/cleanup')
    ok(Object.entries(versions).every(([k, pattern]) => matches(t[k], pattern)), 'versions')
    ok(timingFields.every(k => durationOK(t[k])), 'arm durations')
  }
}
// Serialized into the injected test so the browser and server run inside each evidence arm.
async function browserArm({ executablePath, marker }, load, emit) {
  const t = { node: process.version, ready: false, browserClosed: false, serverClosed: false, error: null }
  let browser, server, text, stage = 'setup'
  const timed = async (key, fn) => { const start = performance.now(); try { return await fn() } finally { t[key] = performance.now() - start } }
  const bounded = async fn => { let timer
    try { return await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('deadline')), 5000) })]) }
    finally { clearTimeout(timer) }
  }
  try {
    const { chromium, createServer, once, html, version } = await load(); t.playwright = version
    server = createServer((_, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html) })
    server.listen(0, '127.0.0.1'); await bounded(() => once(server, 'listening'))
    stage = 'launch'
    browser = await timed('launch', () => chromium.launch({ executablePath, chromiumSandbox: true, timeout: 15000 }))
    t.chromium = browser.version(); stage = 'navigation'
    text = await timed('navigation', async () => {
      const page = await browser.newPage()
      const response = await page.goto('http://127.0.0.1:' + server.address().port, { timeout: 10000, waitUntil: 'load' })
      if (!response?.ok()) throw Error('navigation')
      const result = page.locator('#result'), options = { timeout: 5000 }
      await result.waitFor({ state: 'visible', ...options }); const value = await result.textContent(options)
      if (typeof value !== 'string') throw Error('result unavailable')
      t.ready = true; return value
    })
  } catch { t.error = stage }
  finally {
    await timed('cleanup', async () => {
      const close = async (field, fn) => { try { await bounded(fn); t[field] = true } catch { t.error = 'cleanup' } }
      if (browser) await close('browserClosed', () => browser.close())
      if (server) await close('serverClosed', () => new Promise((resolve, reject) => {
        server.close(e => e ? reject(Error('close')) : resolve()); server.closeAllConnections()
      }))
    })
    emit(t)
  }
  if (t.error || !t.ready || !t.browserClosed || !t.serverClosed) throw Error('spike setup or cleanup failed')
  // The finding marker belongs only to the final DOM comparison, after successful cleanup.
  if (text !== 'good') throw Error(marker)
}
async function browserRuntime() {
  const require = process.getBuiltinModule('module').createRequire(import.meta.url), { chromium } = require('playwright'), { readFileSync } = require('node:fs')
  const { createServer } = require('node:http'), { once } = require('node:events')
  return { chromium, createServer, once, html: readFileSync(new URL('../index.html', import.meta.url)), version: require('playwright/package.json').version }
}
async function requireIsolation(platform, uid, load, report) {
  assert.ok(platform === 'linux' && uid > 0, 'blocked: Linux non-root required')
  const evidence = await load(), result = evidence.isolation(); report.probe = Object.fromEntries(['pidns','network','loopback','timeout'].map(k => [k, result[k] === true]))
  assert.ok(Object.values(report.probe).every(value => value === true), 'blocked: isolation unavailable'); return evidence
}
test('isolated Chromium feasibility (pending CI)', { skip: !live, timeout: 600000 }, async () => {
  let root, fs, priorMask; const report = { status: 'blocked', step: 'isolation', cleanup: false, observations: [] }
  try {
    const { markerFor, repro, recheck, readEvidenceRecord } = await requireIsolation(process.platform, process.getuid?.(),
      () => import('../../hunt/skills/bughunt/evidence.mjs'), report)
    report.step = 'dependencies'; fs = await import('node:fs')
    const { join, dirname } = await import('node:path'), { tmpdir } = await import('node:os'), { createRequire } = await import('node:module')
    const { git } = await import('../../build/skills/build-app/driver/proc.mjs')
    const { reference, writePrivate } = await import('../../../core/skills/verify/retention.mjs')
    const { emptyLedger, ledgerProblems, writeLedger, readLedger } = await import('../../../core/skills/findings/findings.mjs')
    const optional = new URL('../optional/site-qa/package.json', import.meta.url), executablePath = createRequire(optional)('playwright').chromium.executablePath()
    assert.ok(fs.existsSync(executablePath), 'blocked: Chromium unavailable')
    report.status = 'failed'; report.step = 'fixture'; priorMask = process.umask(0o077)
    root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'chromium-spike-'))
    const repo = join(root, 'repo'); fs.mkdirSync(repo, { mode: 0o700 })
    const put = (path, value) => { fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writePrivate(path, value) }
    const g = (...args) => {
      const r = git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], {
        timeoutMs: 10000, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid', GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid' }
      })
      assert.ok(r.ok, 'fixture Git operation failed'); return r.stdout.trim()
    }
    const gitVersion = g('--version'); assert.ok(matches(gitVersion, GIT_VERSION), 'Git version'); report.git = gitVersion; g('init', '-q')
    const html = value => `<!doctype html><p id="result">${value}</p>\n`
    const [base, head] = ['good', 'wrong'].map(value => {
      fs.writeFileSync(join(repo, 'index.html'), html(value)); g('add', '--', 'index.html'); g('commit', '-qm', `synthetic ${value}`); return g('rev-parse', 'HEAD')
    }); assert.equal(g('rev-list', '--count', 'HEAD'), '2')
    for (const sha of [head, base]) assert.equal(g('ls-tree', '-r', '--name-only', sha), 'index.html')
    fs.symlinkSync(new URL('./node_modules', optional), join(repo, 'node_modules'))
    const bytes = `import test from 'node:test'; test('synthetic DOM', {timeout:45000}, () => (${browserArm})(${JSON.stringify({ executablePath, marker: markerFor('F1') })}, ${browserRuntime}, t => console.log(${JSON.stringify(PREFIX)} + JSON.stringify(t))));\n`
    const state = (name, targetHead, dir = join(root, name)) => {
      put(join(dir, 'intake.json'), JSON.stringify({ repo, key: name, target: { head: targetHead, mergeBase: base } }))
      put(join(dir, 'repro/F1/repro.json'), JSON.stringify({ test_file: TEST })); put(join(dir, 'repro/F1/files', TEST), bytes)
      return dir
    }
    const regression = state('regression', head), control = state('control', base), ledgerPath = join(regression, 'ledger.json')
    const ledger = emptyLedger('regression'); ledger.findings.push({ finding_id: 'F1', file_path: 'index.html', line_range: [1, 1], bug_category: 'regression', severity: 'LOW', confidence: 80,
      title: 'Synthetic DOM text regresses', description: 'Synthetic fixture renders wrong text', expected_behavior: 'good', actual_behavior: 'wrong',
      failure_scenario: { trigger: 'load page', path: 'index.html:1', observable: 'wrong text' }, evidence: [{ file: 'index.html', line: 1, quote: html('wrong').trim() }],
      head, verification_status: 'confirmed', fix_status: 'none', history: [], test_results: [], reproduction_artifact: { written: true } })
    assert.deepEqual(ledgerProblems(ledger), []); writeLedger(ledgerPath, ledger)
    const modes = () => assert.deepEqual([root, repo, regression, control, ledgerPath].map(path => fs.statSync(path).mode & 0o777),
      [0o700, 0o700, 0o700, 0o700, 0o600]); modes()
    const observe = (step, dir, operation, healthy = false, previousRuns = []) => {
      report.step = step; const started = performance.now(); let result
      try { result = operation() } catch { /* Do not reuse an older record when the operation throws. */ }
      const duration = performance.now() - started, workRemoved = !fs.existsSync(join(dir, 'work/F1'))
      const record = result && readEvidenceRecord(dir, 'F1')
      const telemetry = Array.isArray(record?.runs) ? record.runs.map(a => {
        try {
          captureDirectory(a?.log, a?.arm); const path = join(dir, a.log.path)
          assert.deepEqual(reference(dir, path, a.log.complete), a.log, 'capture integrity')
          const rows = fs.readFileSync(path, 'utf8').split('\n').map(line => line.trimStart().replace(/^# /, '')).filter(line => line.startsWith(PREFIX))
          assert.equal(rows.length, 1, 'one telemetry record per arm'); return JSON.parse(rows[0].slice(PREFIX.length))
        } catch { return null }
      }) : []
      validateAndReport(report, { record, telemetry, git: report.git, duration, workRemoved }, head, base, healthy, previousRuns)
      return { record, result }
    }
    const first = observe('repro', regression, () => repro(regression, 'F1', { timeoutMs: 60000 }))
    assert.equal(first.result.verdict, 'REPRODUCED'); assert.deepEqual(readLedger(ledgerPath, 'regression'), ledger)
    const second = observe('recheck', regression, () => recheck(regression, { timeoutMs: 60000 }), false, first.record.runs)
    assert.equal(second.result.checked, 1); assert.equal(second.result.corrected, 1)
    const reconciled = readLedger(ledgerPath, 'regression'); assert.deepEqual(ledgerProblems(reconciled), [])
    assert.equal(reconciled.findings[0].verification_status, 'reproduced')
    assert.deepEqual(reconciled.findings[0].test_results, second.record.runs.map(({ kind, arm, sha, exit, timedOut, marker, error }) => ({ kind, arm, sha, exit, timedOut, marker, error })))
    const healthy = observe('healthy', control, () => repro(control, 'F1', { timeoutMs: 60000 }), true)
    assert.equal(healthy.result.verdict, 'NOT_REPRODUCED'); modes(); report.status = 'passed'
  } catch { throw Error('Chromium spike blocked or failed during ' + report.step) }
  finally {
    try { if (root) { fs.rmSync(root, { recursive: true, force: true }); assert.ok(!fs.existsSync(root), 'fixture removal'); report.cleanup = true } }
    catch { report.status = 'failed'; throw Error('Chromium spike cleanup failed') }
    finally { if (priorMask !== undefined) process.umask(priorMask); console.log(JSON.stringify(report)) }
  }
})
if (!live) test('default run avoids isolation probes, writes, subprocesses and network', () => assert.deepEqual(forbidden, []))
