import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readLedger, REPRODUCED_CONFIDENCE, UNREPRODUCED_CAP, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { reference } from '../../../core/skills/verify/retention.mjs'
import { git } from '../../build/skills/build-app/driver/proc.mjs'
import { isolation, markerFor, readEvidenceRecord, recheck, repro, sandboxEnv, wrapIsolation } from '../../hunt/skills/bughunt/evidence.mjs'
import { runFixtureAudit } from '../optional/site-qa/fixture-audit.mjs'
import { probeFixture, renderFixtureTest } from '../optional/site-qa/fixture-browser.mjs'
import { withFixtureDiscovery, withFixtureSamples } from '../optional/site-qa/fixture-discovery.mjs'
import { validateFixtureSnapshots } from '../optional/site-qa/fixture-evidence.mjs'
import { baseLine, headLine, promoteFixtureFinding } from '../optional/site-qa/fixture-finding.mjs'
import { loadFixture } from '../optional/site-qa/fixture-loader.mjs'
const fixtureId = 'site-qa-fixture', marker = markerFor('F1'), sentinel = 'C5 fixture merge-base dependency import failed'
const checkout = fileURLToPath(new URL('../../..', import.meta.url)), read = path => fs.readFileSync(path, 'utf8')
export const flags = ['pidns', 'network', 'loopback', 'timeout']
export async function runCases(cases, register) {
  const names = cases.map(([name]) => name), completed = []
  assert.ok(names.length && new Set(names).size === names.length, 'Invalid selected fixture cases')
  let failed = false
  for (const [name, run] of cases) await register(name, async t => {
    t.skip = t.todo = () => assert.fail('Fixture case cannot be skipped')
    try { await run(t); completed.push(name) } catch (error) { failed = true; throw error }
  })
  if (!failed) assert.deepEqual(completed, names, 'Incomplete fixture case results')
}
export async function preflight(platform, uid, prepare, probe) {
  assert.ok(platform === 'linux' && uid > 0, 'Live fixture tests require non-root Linux')
  const kit = await prepare(), { executablePath } = kit
  try { assert.ok(isAbsolute(executablePath) && fs.statSync(executablePath).isFile()); fs.accessSync(executablePath, fs.constants.X_OK) }
  catch { throw Error('Missing or invalid Chromium executable') }
  const native = probe(); for (const flag of flags) assert.equal(native[flag], true, 'Missing native fixture isolation: ' + flag)
  return kit
}
export function runChild(command, args, options, failure = false) {
  const { status, signal, error, stdout, stderr } = spawnSync(command, args, { timeout: 15_000, ...options, encoding: 'utf8', killSignal: 'SIGKILL' })
  assert.ok(!error && !signal && !stderr && (failure ? Number.isInteger(status) && status > 0 : status === 0),
    `Unexpected child exit ${status} (${signal ?? error ?? 'normal'})\n${stdout}\n${stderr}`)
  return stdout
}
function gitRead(repo, ...args) {
  const env = { ...sandboxEnv({ PATH: process.env.PATH }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const result = git(repo, args, { timeoutMs: 5000, env })
  assert.ok(result.ok, result.out || result.error); return result.stdout
}
export async function liveCase(name, diagnostic) {
  const saved = process.env.TMPDIR; let root
  try {
    const kit = await preflight(process.platform, process.getuid?.(), () => {
      const tmp = fs.realpathSync(tmpdir()), metadata = gitRead(checkout, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir').trimEnd().split('\n')
      assert.ok(!tmp.split(sep).includes('.git') && [checkout, ...metadata].map(path => fs.realpathSync(path))
        .every(path => tmp !== path && !tmp.startsWith(path + sep)), 'Fixture parent overlaps the checkout or Git metadata')
      process.env.TMPDIR = root = fs.mkdtempSync(join(tmp, 'site-qa-live-'))
      return withFixtureDiscovery({ mode: 'healthy' }, async ({ headCwd }) => {
        const entry = createRequire(join(headCwd, 'help.mjs')).resolve('./node_modules/playwright/')
        const playwright = await import(pathToFileURL(entry)), chromium = playwright.chromium ?? playwright.default?.chromium
        return { entry, nodeModules: fs.realpathSync(join(headCwd, 'node_modules')), executablePath: chromium.executablePath() }
      })
    }, isolation)
    await audit(name, kit, diagnostic)
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved
    if (root) try { fs.rmdirSync(root) } catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error }
  }
}
function observeEvidence(state, run, snapshots) {
  const startedAt = Date.now(), result = run(), record = readEvidenceRecord(state, 'F1')
  const bytes = record.runs.map(({ log, marker: marked }) => {
    const path = join(state, log.path), bytes = read(path)
    assert.deepEqual([reference(state, path), bytes.includes(marker)], [log, marked])
    return bytes
  })
  snapshots.push({ record, startedAt, completedAt: Date.now(), bytes }); return result
}
function withBaseFailure(repo, kit, run) {
  const link = join(repo, 'node_modules'), original = fs.readlinkSync(link), pkg = join(dirname(repo), 'negative-deps', 'playwright')
  fs.mkdirSync(pkg, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(pkg, 'package.json'), '{"main":"entry.mjs"}')
  fs.writeFileSync(join(pkg, 'entry.mjs'), `import { readFileSync } from 'node:fs'
    const source = readFileSync('help.mjs', 'utf8')
    if (source === ${JSON.stringify(baseLine + '\n')}) { console.error(${JSON.stringify(sentinel)}); throw Error('Dependency setup failed') }
    if (source !== ${JSON.stringify(headLine + '\n')}) throw Error('Unexpected fixture handler')
    const real = await import(${JSON.stringify(pathToFileURL(kit.entry).href)})
    export const chromium = real.chromium ?? real.default?.chromium`)
  const swap = join(dirname(pkg), 'link'), replace = dest => { fs.symlinkSync(dest, swap); fs.renameSync(swap, link) }
  replace(dirname(pkg))
  try { return run() } finally { replace(original); assert.deepEqual([fs.readlinkSync(link), fs.realpathSync(link)], [original, kit.nodeModules]) }
}
async function audit(name, kit, diagnostic) {
  const negative = name === 'base setup failure', regression = negative || name === 'regression'
  const launches = [], claims = [], snapshots = [], { executablePath, nodeModules } = kit
  let publications = 0, measured, baseline, testFile, retained, staged, completed = false, instrumentationError
  const pending = runFixtureAudit({ mode: regression ? 'regression' : 'healthy', executablePath, nodeModules, timeoutMs: 25_000,
    inspectPublished(path) { retained = [fs.readdirSync(dirname(path)), fs.lstatSync(path), readLedger(path, fixtureId)] }
  }, {
    withFixtureSamples: (opts, consume) => withFixtureSamples({ ...opts, skeptic(claim) { claims.push(claim); return opts.skeptic(claim) } },
      sample => {
        measured = sample; const { repo, head, mergeBase, assertion, headSamples, baseSamples } = sample
        assert.deepEqual([gitRead(repo, 'rev-parse', 'HEAD', 'HEAD^'), launches.length, new Set(launches.map(x => x.home)).size], [head + '\n' + mergeBase + '\n', 4, 4])
        launches.forEach(({ cwd, source }, i) => {
          const [arm, sha, handler] = i < 2 ? ['head', head, regression ? headLine : baseLine] : ['base', mergeBase, baseLine]
          assert.deepEqual([cwd, source, gitRead(repo, 'cat-file', 'blob', sha + ':help.mjs')], [join(dirname(repo), arm), handler + '\n', handler + '\n'])
        })
        assert.deepEqual(claims, regression ? [{ file: 'help.mjs', line: 1, path: '/help', expected: 200, actual: 404, quote: headLine }] : [])
        diagnostic(JSON.stringify({ build: gitRead(checkout, 'rev-parse', 'HEAD').trim(), head, mergeBase, fixtureId: sample.fixtureId, assertion, headSamples, baseSamples }))
        if (name === 'C0 diagnostics') diagnostic(isolatedDiagnostics(dirname(repo), kit))
        return consume(sample)
      }, { wrapIsolation, spawn(command, args, opts) {
        launches.push({ cwd: opts.cwd, home: opts.env.HOME, source: read(join(opts.cwd, 'help.mjs')) })
        return spawn(command, args, opts)
      } }),
    repro: (state, ...args) => observeEvidence(state, () => repro(state, ...args), snapshots),
    recheck(state, opts) {
      try {
        const dir = join(state, 'repro', 'F1'); baseline = readLedger(join(state, 'ledger.json'), fixtureId)
        const [finding] = baseline.findings, art = finding.reproduction_artifact; testFile = art.test_file
        assert.deepEqual([baseline.findings.length, finding.finding_id, finding.verification_status, finding.confidence, art.written, art.path],
          [1, 'F1', 'confirmed', UNREPRODUCED_CAP, true, join(dir, 'files', testFile)])
        assert.deepEqual(JSON.parse(read(join(dir, 'repro.json'))), { test_file: testFile })
        const bytes = renderFixtureTest(executablePath, loadFixture); assert.equal(read(art.path), bytes)
        const trees = () => gitRead(measured.repo, 'rev-parse', 'HEAD', 'HEAD^', 'HEAD^{tree}', 'HEAD~1^{tree}')
        const before = trees(), run = () => observeEvidence(state, () => recheck(state, opts), snapshots)
        const result = negative ? withBaseFailure(measured.repo, kit, run) : run()
        assert.deepEqual([trees(), read(art.path)], [before, bytes])
        staged = readLedger(join(state, 'ledger.json'), fixtureId); completed = true; return result
      } catch (error) { instrumentationError = error; throw error }
    },
    publish(path, ledger) { publications++; writeLedger(path, ledger) }
  })
  const output = negative ? await assert.rejects(pending, { message: 'Fixture recheck failed' }) : await pending
  if (negative) {
    if (instrumentationError) throw instrumentationError
    assert.deepEqual([completed, publications, staged?.findings[0]?.reproduction_artifact.test_file], [true, 0, testFile])
    const [first, { record, bytes, startedAt, completedAt }] = snapshots, at = Date.parse(record.at)
    assert.ok(startedAt >= first.completedAt && at >= startedAt && at <= completedAt)
    assert.deepEqual([record.finding_id, record.head, record.test_file, record.runs.length], ['F1', measured.head, testFile, 2])
    record.runs.forEach((run, i) => assert.deepEqual(
      [run.arm, run.sha, run.marker, run.timedOut, run.error, run.network, run.processes, run.exit, run.log.path.endsWith('/' + run.arm + '.out')],
      [i ? 'merge-base' : 'head', i ? measured.mergeBase : measured.head, !i, false, null, 'blocked, loopback up', 'own PID namespace', 1, true]))
    assert.ok(bytes[1].split('\n').some(line => line.trim().replace(/^# /, '') === sentinel))
    return assert.equal(new Set(snapshots.flatMap(s => s.record.runs.map(r => dirname(r.log.path)))).size, 4)
  }
  if (!regression) return assert.deepEqual([output.result, snapshots, publications, completed], [null, [], 0, false])
  const expected = { ...output.target, testFile }, [files, stat, ledger] = retained
  validateFixtureSnapshots(expected, snapshots)
  assert.deepEqual(output.result.snapshots.map(s => s.record), snapshots.map(s => s.record))
  assert.deepEqual([publications, files, stat.isFile(), stat.mode & 0o7777], [1, ['ledger.json'], true, 0o600])
  assert.deepEqual([ledger, output.result.ledger, ledger.findings[0].confidence],
    [promoteFixtureFinding(baseline, expected, output.result.snapshots), ledger, REPRODUCED_CONFIDENCE])
}
function isolatedDiagnostics(parent, { nodeModules, executablePath }) {
  const cwd = fs.mkdtempSync(join(parent, 'diagnostic-')), timeoutMs = 45_000
  const program = `import { diagnostics } from ${JSON.stringify(import.meta.url)}; console.log(JSON.stringify(await diagnostics(...process.argv.slice(1))))`
  try {
    const argv = [process.execPath, '--unhandled-rejections=strict', '--input-type=module', '--eval', program, '--', nodeModules, executablePath]
    const [command, ...args] = wrapIsolation(argv, timeoutMs), env = sandboxEnv({ PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd })
    const stdout = runChild(command, args, { cwd, env, timeout: timeoutMs + 5000 })
    assert.deepEqual([stdout.includes(marker), JSON.parse(stdout).map(row => row.mode)], [false, ['healthy', 'missing', 'prefetch', 'redirect', 'expiry']])
    return stdout.trim()
  } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
}
const wrap = (object, key, intercept) => { object[key] = intercept.bind(null, object[key].bind(object)) }
export async function diagnostics(nodeModules, executablePath) {
  const report = [], parent = process.cwd(), createServer = http.createServer
  for (const [mode, handler = baseLine] of [['healthy'], ['missing', headLine], ['prefetch'],
    ['redirect', "export default (_, res) => res.writeHead(302, {location:'/redirect-target'}).end()"], ['expiry']]) {
    const cwd = join(parent, mode), hits = [], routes = [], aborts = [], fetches = [], events = [], closed = [], navigations = []
    const gate = Promise.withResolvers(), settled = Promise.withResolvers()
    let server, browser, origin, version, args, sandbox, entered = false, result, error
    fs.mkdirSync(cwd); fs.symlinkSync(nodeModules, join(cwd, 'node_modules')); fs.writeFileSync(join(cwd, 'help.mjs'), handler + '\n')
    http.createServer = serve => server = createServer((req, res) => {
      hits.push(req.method + ' ' + req.url)
      if (mode === 'prefetch' && req.url === '/') wrap(res, 'end', (end, body, ...rest) => end(body + '<link rel="prefetch" href="/prefetch-control">', ...rest))
      serve(req, res)
    })
    const watchClose = (resource, name) => wrap(resource, 'close', async close => { await close(); closed.push(name) })
    const route = (register, pattern, handle) => register(pattern, r => {
      const request = r.request(), url = request.url(), path = url.startsWith(origin + '/') ? url.slice(origin.length) : url
      routes.push(request.method() + ' ' + path)
      wrap(r, 'abort', async (abort, ...opts) => { await abort(...opts); aborts.push(path) })
      wrap(r, 'fetch', async (fetch, opts) => {
        const response = await fetch(opts); fetches.push([path, opts.maxRedirects, response.status()]); return response
      })
      return handle(r)
    })
    const goto = async (navigate, url, opts) => {
      const response = await navigate(url, opts).catch(e => { navigations.push([url, 'failed']); throw e })
      navigations.push([url, response?.status()])
      if (mode === 'prefetch' && url === origin + '/') await delay(300)
      if (mode !== 'expiry') return response
      entered = true; await gate.promise
      events.push('delayed navigation rejected'); settled.resolve(); throw Error(events.at(-1))
    }
    try {
      syncBuiltinESMExports(); process.chdir(cwd)
      result = await probeFixture(executablePath, async () => {
        const fixture = await loadFixture(); origin = fixture.origin; watchClose(fixture, 'server')
        wrap(fixture, 'deadline', (deadline, ...opts) => deadline(...opts).catch(e => {
          if (e.message === 'Fixture deadline expired') { events.push(e.message); gate.resolve() } throw e
        }))
        return { ...fixture, chromium: { async launch(options) {
          sandbox = options.chromiumSandbox; browser = await fixture.chromium.launch(options); watchClose(browser, 'browser')
          wrap(browser, 'newContext', async (create, opts) => {
            version = browser.version()
            args = (await (await browser.newBrowserCDPSession()).send('Browser.getBrowserCommandLine')).arguments
            const context = await create(opts); watchClose(context, 'context'); wrap(context, 'route', route)
            wrap(context, 'newPage', async open => { const page = await open(); wrap(page, 'goto', goto); return page })
            return context
          })
          return browser
        } } }
      })
    } catch (e) { error = e } finally {
      gate.resolve(); if (entered) await settled.promise
      process.chdir(parent); http.createServer = createServer; syncBuiltinESMExports()
    }
    assert.deepEqual([closed, server?.listening, browser?.isConnected(), sandbox, navigations[0]],
      [['context', 'browser', 'server'], false, false, true, [origin + '/', 200]], error?.stack)
    assert.match(version, /^\d+\.\d+/); assert.ok(args.length && !args.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')))
    const normal = ['GET /', 'GET /help'], attempted = routes.includes('GET /prefetch-control')
    if (mode === 'prefetch' && attempted) {
      assert.deepEqual([error?.message, result, aborts], ['Fixture browser policy failed', undefined, ['/prefetch-control']])
      assert.deepEqual(routes.filter(x => x !== 'GET /prefetch-control'), hits)
      assert.ok(routes.length === hits.length + 1 && hits.every((hit, i) => hit === normal[i]) && navigations.every(([, status]) => status === 200))
    } else if (mode === 'redirect') assert.deepEqual([error?.message, hits, routes, aborts, fetches],
      ['Fixture browser policy failed', normal, normal, ['/help'], [['/', 0, 200], ['/help', 0, 302]]])
    else if (mode === 'expiry') assert.deepEqual([error?.message, hits, routes, aborts, events],
      ['Fixture browser navigation failed', ['GET /'], ['GET /'], [], ['Fixture deadline expired', 'delayed navigation rejected']])
    else assert.deepEqual([error, hits, routes, aborts, result], [undefined, normal, normal, [],
      { ready: true, path: '/help', homeStatus: 200, helpStatus: mode === 'missing' ? 404 : 200 }])
    report.push({ mode, version, sandbox, args, hits, routes, aborts, fetches, events, blocking: mode === 'prefetch' ? (attempted ? 'observed' : 'inconclusive') : undefined })
  }
  return report
}
