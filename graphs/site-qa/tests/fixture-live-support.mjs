import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import nodeTest, { mock } from 'node:test'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readLedger, REPRODUCED_CONFIDENCE, UNREPRODUCED_CAP, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { noSymlinks, reference, STEP_LIMIT } from '../../../core/skills/verify/retention.mjs'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { isolation, markerFor, readEvidenceRecord, recheck, repro, sandboxEnv, wrapIsolation } from '../../hunt/skills/bughunt/evidence.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { runFixtureAudit } from '../optional/site-qa/fixture-audit.mjs'
import { probeFixture, renderFixtureTest } from '../optional/site-qa/fixture-browser.mjs'
import { withFixtureDiscovery, withFixtureSamples } from '../optional/site-qa/fixture-discovery.mjs'
import { validateFixtureSnapshots } from '../optional/site-qa/fixture-evidence.mjs'
import { baseLine, headLine, promoteFixtureFinding } from '../optional/site-qa/fixture-finding.mjs'
import { loadFixture } from '../optional/site-qa/fixture-loader.mjs'
const fixtureId = 'site-qa-fixture', marker = markerFor('F1'), sentinel = 'C5 fixture merge-base dependency import failed'
const checkout = fs.realpathSync(fileURLToPath(new URL('../../..', import.meta.url))), read = path => fs.readFileSync(path, 'utf8')
export const flags = ['pidns', 'network', 'loopback', 'timeout']
const workflowCase = (name, run) => workflowTest(name, () => run({ diagnostic: message => console.log('# ' + message) }))
export async function runCases(cases, register, { offline = false } = {}) {
  const entry = process.argv[1] && fs.realpathSync(process.argv[1])
  register ??= ['test-workflow.mjs', 'workflow-file-runner.mjs'].some(name => entry === join(checkout, 'scripts', name)) ? workflowCase : nodeTest
  const names = cases.map(([name]) => name), invoked = []
  assert.ok(names.length && new Set(names).size === names.length, 'Invalid selected fixture cases')
  for (const [name, run] of cases) {
    let active = false, finished
    await register(name, async t => {
      invoked.push(name)
      t.skip = t.todo = () => assert.fail('Fixture case cannot be skipped')
      active = true; finished = Promise.withResolvers()
      try { await run(t) } finally { active = false; finished.resolve() }
    })
    const early = active
    // A native timeout settles registration first. Let the callback clean up before the suite stops.
    // Wait only then: on Node 25 an extra await between cases ends the test root early.
    if (early) await finished.promise
    assert.ok(!early, 'Fixture callback still active after registration settled')
  }
  // Native Node filters omit callbacks. Live runs and workflow gates still require every case.
  if (!offline || register !== nodeTest) assert.deepEqual(invoked, names, 'Incomplete fixture case results')
}
// A case that timed out must not start another browser or evidence run.
export const whileActive = (signal, run) => (...args) => { signal?.throwIfAborted(); return run(...args) }
// One rule for every path this suite executes or imports from: walk it from / without following links.
// Each node belongs to root or the runner and no other account can write it. A sticky directory is
// accepted only where asked, because its entries cannot be replaced by other accounts.
export function ownedPath(target, uid, files = fs, leaf = info => info.isDirectory(), sticky = false) {
  assert.ok(absolutePath(target) && target.isWellFormed())
  const parts = target === '/' ? [] : target.slice(1).split('/')
  assert.ok(parts.every(part => part && part !== '.' && part !== '..'))
  // Inspect each parent before descending. Resolving links first would hide them.
  let path = '/'
  for (let i = 0; i <= parts.length; i++) {
    const info = files.lstatSync(path), shared = info.mode & 0o022
    assert.ok(!info.isSymbolicLink() && (info.uid === 0 || info.uid === uid))
    assert.ok(!shared || (sticky && info.isDirectory() && info.mode & 0o1000))
    if (i === parts.length) assert.ok(leaf(info))
    else {
      assert.ok(info.isDirectory())
      path = join(path, parts[i])
    }
  }
  return path
}
// The only way this suite picks a temporary parent, offline and live.
export function ownedTemp(parent = tmpdir()) {
  try { return ownedPath(fs.realpathSync(parent), process.getuid(), fs, info => info.isDirectory(), true) }
  catch (cause) { throw Error('Fixture temporary parent must be writable only by root or the runner, or sticky', { cause }) }
}
export async function preflight(platform, uid, prepare, probe, files = fs) {
  assert.ok(platform === 'linux' && uid > 0, 'Live fixture tests require non-root Linux')
  const native = probe(); for (const flag of flags) assert.equal(native[flag], true, 'Missing native fixture isolation: ' + flag)
  const kit = await prepare(), { executablePath } = kit
  try {
    const path = ownedPath(executablePath, uid, files, info => info.isFile())
    files.accessSync(path, fs.constants.X_OK)
    return { ...kit, executablePath: path }
  } catch { throw Error('Missing or invalid Chromium executable') }
}
export function runChild(command, args, options, failure = false, launch = spawnSync) {
  const { status, signal, error, stdout, stderr } = launch(command, args, { timeout: 15_000, ...options, encoding: 'utf8', killSignal: 'SIGKILL' })
  assert.ok(!error && !signal && !stderr && (failure ? Number.isInteger(status) && status > 0 : status === 0),
    `Unexpected child exit ${status} (${signal ?? error ?? 'normal'})\n${stdout}\n${stderr}`)
  return stdout
}
// The first git on an absolute PATH entry that is not inside the checkout, links resolved.
function gitCommand(path = process.env.PATH, repo = checkout) {
  const root = fs.realpathSync(repo)
  for (const entry of (path ?? '').split(delimiter).filter(isAbsolute)) try {
    const file = fs.realpathSync(join(entry, 'git'))
    fs.accessSync(file, fs.constants.X_OK)
    if (fs.statSync(file).isFile() && !file.startsWith(join(root, sep))) return join(entry, 'git')
  } catch { /* No usable git here; try the next entry. */ }
  throw Error('No git on an absolute PATH entry outside the checkout')
}
function gitRead(repo, ...args) {
  const { status, error, stdout, stderr } = spawnSync(gitCommand(), ['--no-replace-objects', '-C', repo, ...args],
    { env: gitEnv(), encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' })
  assert.ok(!error && status === 0, error?.message ?? stderr); return stdout
}
const absolutePath = path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0')
const resolverProgram = `import { pathToFileURL } from 'node:url'
  const [, entry, browserStore] = process.argv
  if (browserStore !== undefined) process.env.PLAYWRIGHT_BROWSERS_PATH = browserStore
  const playwright = await import(pathToFileURL(entry))
  process.stdout.write(JSON.stringify((playwright.chromium ?? playwright.default?.chromium).executablePath()) + '\\n')`
function resolveChromium(entry, cwd, environment = process.env, { wrap = wrapIsolation, launch = spawnSync } = {}) {
  const { PATH, HOME, TMPDIR, PLAYWRIGHT_BROWSERS_PATH: browserStore } = environment, timeout = 5000
  assert.ok(browserStore === undefined || browserStore === '0' || absolutePath(browserStore), 'Invalid PLAYWRIGHT_BROWSERS_PATH')
  const argv = [process.execPath, '--unhandled-rejections=strict', '--input-type=module', '--eval', resolverProgram, '--', entry]
  if (browserStore !== undefined) argv.push(browserStore)
  const [command, ...args] = wrap(argv, timeout)
  const env = sandboxEnv({ PATH, HOME, TMPDIR })
  if (browserStore === undefined && absolutePath(environment.XDG_CACHE_HOME)) env.XDG_CACHE_HOME = environment.XDG_CACHE_HOME
  const stdout = runChild(command, args, { cwd, env, timeout, maxBuffer: 16 * 1024 }, false, launch)
  let path
  try { path = JSON.parse(stdout) } catch { /* Reject malformed output below. */ }
  if (absolutePath(path) && stdout === JSON.stringify(path) + '\n') return path
  throw Error('Invalid Chromium resolver output')
}
function fixtureParent(parent, repo = checkout, query = gitRead, owned = ownedTemp) {
  const tmp = owned(parent), metadata = ['--git-dir', '--git-common-dir'].map(flag => {
    const reply = query(repo, 'rev-parse', '--path-format=absolute', flag), path = reply.slice(0, -1)
    assert.ok(reply.endsWith('\n') && absolutePath(path), 'Invalid fixture Git path')
    return path
  })
  const hunt = join(metadata[1], 'bughunt')
  if (fs.lstatSync(hunt, { throwIfNoEntry: false })) metadata.push(hunt)
  assert.ok(!tmp.split(sep).includes('.git') && [repo, ...metadata].map(path => fs.realpathSync(path))
    .every(path => tmp !== path && !tmp.startsWith(join(path, sep))), 'Fixture parent overlaps the checkout or Git metadata')
  return tmp
}
// The discovery link disappears before the later recheck imports this entry.
export function installedEntry(cwd) {
  return fs.realpathSync(createRequire(join(cwd, 'help.mjs')).resolve('./node_modules/playwright/'))
}
// Chromium keeps a lock socket under TMPDIR and exits when its path does not fit a Linux socket
// address: 107 bytes. LONGEST_TMP is the longest TMPDIR that a live browser gets below the live root.
export const LIVE_ROOT = 'sqa-', LONGEST_TMP = 'site-qa-fixture-XXXXXX/sample-4/tmp'
export function checkSocketPath(root) {
  const bytes = Buffer.byteLength(join(root, LONGEST_TMP, 'org.chromium.Chromium.XXXXXX/SingletonSocket'))
  assert.ok(bytes <= 107, `Browser socket path is ${bytes} bytes, over the limit of 107. Use a shorter TMPDIR`)
}
export const diagnosticDir = parent => fs.mkdtempSync(join(parent, 'c0-'))
export async function liveCase(name, diagnostic, signal) {
  const saved = process.env.TMPDIR; let root
  try {
    const kit = await preflight(process.platform, process.getuid?.(), () => {
      const tmp = fixtureParent(tmpdir())
      checkSocketPath(join(tmp, LIVE_ROOT + 'XXXXXX'))
      process.env.TMPDIR = root = fs.mkdtempSync(join(tmp, LIVE_ROOT))
      return withFixtureDiscovery({ mode: 'healthy' }, async ({ headCwd }) => {
        const entry = installedEntry(headCwd)
        return { entry, nodeModules: fs.realpathSync(join(headCwd, 'node_modules')), executablePath: resolveChromium(entry, headCwd) }
      })
    }, isolation)
    await audit(name, kit, diagnostic, signal)
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved
    if (root) try { fs.rmdirSync(root) } catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error }
  }
}
function observeEvidence(state, run, snapshots, {
  readRecord = readEvidenceRecord, noLinks = noSymlinks, stat = fs.lstatSync, ref = reference, readText = read
} = {}) {
  // Both evidence calls synchronously export Git trees using the ambient environment.
  const startedAt = Date.now(), caller = process.env
  let result
  try {
    process.env = { ...sandboxEnv(caller), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' }
    result = run()
  } finally { process.env = caller }
  const record = readRecord(state, 'F1'), runs = record?.runs, invalid = 'Fixture evidence log rejected'
  assert.ok(Array.isArray(runs) && runs.length === 2, invalid)
  const captures = new Set(snapshots.flatMap(({ record }) => record.runs.map(({ log }) => dirname(log.path))))
  const paths = ['head', 'merge-base'].map((arm, i) => {
    const run = runs[i], log = run?.log
    const match = typeof log?.path === 'string' && /^(evidence\/logs\/run-[a-zA-Z0-9]+)\/(head|merge-base)\.out$/.exec(log.path)
    assert.ok(run?.kind === 'repro' && run.arm === arm && typeof run.marker === 'boolean' &&
      match && match[0] === log.path && match[2] === arm &&
      !captures.has(match[1]) && log.complete === true && Number.isInteger(log.bytes) && log.bytes > 0 &&
      log.bytes <= STEP_LIMIT && typeof log.sha256 === 'string' && /^[a-f0-9]{64}$/.test(log.sha256), invalid)
    assert.deepEqual(Object.keys(log).sort(), ['bytes', 'complete', 'path', 'sha256'], invalid)
    captures.add(match[1])
    return join(state, log.path)
  })
  paths.forEach((path, i) => {
    noLinks(path); const file = stat(path)
    assert.ok(file.isFile() && file.nlink === 1 && (file.mode & 0o7777) === 0o600 && file.size === runs[i].log.bytes, invalid)
  })
  paths.forEach((path, i) => assert.deepEqual(ref(state, path), runs[i].log, invalid))
  const bytes = paths.map(readText); bytes.forEach((text, i) => assert.equal(text.includes(marker), runs[i].marker, invalid))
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
async function audit(name, kit, diagnostic, signal) {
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
        if (name === 'C0 diagnostics') diagnostic(whileActive(signal, isolatedDiagnostics)(dirname(repo), kit))
        return consume(sample)
      }, { wrapIsolation, spawn: whileActive(signal, (command, args, opts) => {
        launches.push({ cwd: opts.cwd, home: opts.env.HOME, source: read(join(opts.cwd, 'help.mjs')) })
        return spawn(command, args, opts)
      }) }),
    repro: whileActive(signal, (state, ...args) => observeEvidence(state, () => repro(state, ...args), snapshots)),
    recheck: whileActive(signal, (state, opts) => {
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
    }),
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
  const cwd = diagnosticDir(parent), timeoutMs = 45_000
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
function assertPrefetch({ origin, error, result, routes, hits, aborts, fetches, navigations }) {
  const invalid = 'Fixture prefetch accounting rejected', prefetch = '/prefetch-control'
  const optionalHelp = (actual, required, help) => {
    const extra = actual.length === required.length + 1
    assert.deepEqual(actual.toSorted(), (extra ? [...required, help] : required).toSorted(), invalid)
    return extra
  }
  assert.equal(routes[0], 'GET /', invalid)
  const route = optionalHelp(routes, ['GET /', 'GET ' + prefetch], 'GET /help'), hit = hits.length === 2
  assert.deepEqual([error?.message, result, hits, navigations[0]],
    ['Fixture browser policy failed', undefined, hit ? ['GET /', 'GET /help'] : ['GET /'], [origin + '/', 200]], invalid)
  const abort = optionalHelp(aborts, [prefetch], '/help')
  const fetch = optionalHelp(fetches, [['/', 0, 200]], ['/help', 0, 200])
  assert.ok((route || !(hit || abort || fetch)) && (hit || !fetch), invalid)
  const [url, status] = navigations[1] ?? []
  assert.ok(navigations.length === 1 || navigations.length === 2 && url === origin + '/help' &&
    (status === 'failed' || (status === 200 && fetch && !abort)), invalid)
}
function diagnosticBlocking(mode, observations) {
  const { error, hits, routes, aborts, result } = observations, normal = ['GET /', 'GET /help']
  if (mode === 'prefetch' && routes.includes('GET /prefetch-control')) { assertPrefetch(observations); return 'observed' }
  assert.deepEqual([error, hits, routes, aborts, result], [undefined, normal, normal, [],
    { ready: true, path: '/help', homeStatus: 200, helpStatus: mode === 'missing' ? 404 : 200 }])
  return mode === 'prefetch' ? 'inconclusive' : undefined
}
// Browser.getBrowserCommandLine requires this switch only in the diagnostic browser.
export function diagnosticOptions(options) {
  return { ...options, args: [...(options.args ?? []), '--enable-automation'] }
}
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
          sandbox = options.chromiumSandbox; browser = await fixture.chromium.launch(diagnosticOptions(options)); watchClose(browser, 'browser')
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
    assert.match(version, /^\d+\.\d+/); assert.ok(args.includes('--enable-automation') && !args.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')))
    const normal = ['GET /', 'GET /help']; let blocking
    if (mode === 'redirect') assert.deepEqual([error?.message, hits, routes, aborts, fetches],
      ['Fixture browser policy failed', normal, normal, ['/help'], [['/', 0, 200], ['/help', 0, 302]]])
    else if (mode === 'expiry') assert.deepEqual([error?.message, hits, routes, aborts, events],
      ['Fixture browser navigation failed', ['GET /'], ['GET /'], [], ['Fixture deadline expired', 'delayed navigation rejected']])
    else blocking = diagnosticBlocking(mode, { origin, error, result, routes, hits, aborts, fetches, navigations })
    report.push({ mode, version, sandbox, args, hits, routes, aborts, fetches, events, blocking })
  }
  return report
}
export function checkResolver() {
  const entry = '/kit/playwright entry.js', cwd = '/fixture', browserStore = '/browser store\nCI', executable = '/browser store/chromium'
  const env = { PATH: '/bin', HOME: '/home/user', TMPDIR: cwd, PLAYWRIGHT_BROWSERS_PATH: browserStore, NODE_PATH: '/unrelated' }
  const stdout = JSON.stringify(executable) + '\n', calls = []
  const invoke = (patch = {}, overrides = {}, config = env) => resolveChromium(entry, cwd, config, {
    wrap(argv, timeout) { calls.push([argv, timeout]); return ['wrapper', ...argv] },
    launch(command, args, options) { calls.push([command, args, options]); return { status: 0, stdout, ...patch } },
    ...overrides
  })
  assert.equal(invoke(), executable)
  const [[argv, timeout], [command, args, options]] = calls
  assert.deepEqual([argv.slice(0, 4), argv.slice(-3), timeout, command, args],
    [[process.execPath, '--unhandled-rejections=strict', '--input-type=module', '--eval'], ['--', entry, browserStore], 5000, 'wrapper', argv])
  assert.deepEqual(options, { cwd, timeout: 5000, maxBuffer: 16 * 1024, encoding: 'utf8', killSignal: 'SIGKILL',
    env: { PATH: '/bin', HOME: '/home/user', TMPDIR: cwd, CI: 'true', NO_COLOR: '1' } })
  const preload = 'data:text/javascript,' + encodeURIComponent(`import { registerHooks } from 'node:module';
    registerHooks({ resolve: (url, ctx, next) => next(url === ${JSON.stringify(pathToFileURL(entry).href)} ? 'data:text/javascript,' +
      encodeURIComponent('const store = process.env.PLAYWRIGHT_BROWSERS_PATH; export const chromium = { executablePath: () => store + "/chromium" }') : url, ctx) })`)
  assert.equal(runChild(argv[0], ['--import', preload, ...args.slice(1)], { ...options, cwd: checkout }),
    JSON.stringify(browserStore + '/chromium') + '\n')
  assert.equal(invoke({}, {}, { ...env, PLAYWRIGHT_BROWSERS_PATH: undefined }), executable)
  assert.deepEqual(calls.at(-2)[0].slice(-2), ['--', entry])
  const local = '/kit/.local-browsers/chrome'
  assert.equal(invoke({ stdout: JSON.stringify(local) + '\n' }, {}, { ...env, PLAYWRIGHT_BROWSERS_PATH: '0' }), local)
  assert.deepEqual(calls.at(-2)[0].slice(-3), ['--', entry, '0'])
  const cache = '/custom cache/#1'
  for (const [store, xdg, expected] of [[undefined, cache, cache], [browserStore, cache, undefined], [undefined, 'relative', undefined]]) {
    invoke({}, {}, { ...env, PLAYWRIGHT_BROWSERS_PATH: store, XDG_CACHE_HOME: xdg })
    const childEnv = calls.at(-1)[2].env
    assert.equal(childEnv.XDG_CACHE_HOME, expected)
    assert.equal(childEnv.NODE_PATH, undefined)
  }
  calls.length = 0
  assert.throws(() => invoke({}, { wrap() { throw Error('isolation denied') } }), /isolation denied/)
  for (const invalid of ['', 'relative', '/bad\0path']) assert.throws(
    () => invoke({}, {}, { ...env, PLAYWRIGHT_BROWSERS_PATH: invalid }), /PLAYWRIGHT_BROWSERS_PATH/)
  assert.deepEqual(calls, [])
  for (const patch of [{ error: Error('launch error') }, { status: 1 }, { signal: 'SIGKILL' }, { stderr: 'warning' },
    ...['', stdout + '\n', '"relative"\n', '"/missing-LF"', stdout + stdout, '{}\n', '"/bad\\u0000path"\n'].map(stdout => ({ stdout }))])
    assert.throws(() => invoke(patch), /child exit|Chromium resolver output/)
}
export function checkGitCommand() {
  const owned = fs.mkdtempSync(join(ownedTemp(), 'fixture-git-')), { PATH, GIT_DIR } = process.env, cwd = process.cwd()
  try {
    const repo = join(owned, 'repo'), wrapper = join(repo, 'tool-bin', 'git'), linked = join(owned, 'linked')
    fs.mkdirSync(dirname(wrapper), { recursive: true }); fs.symlinkSync(dirname(wrapper), linked)
    fs.writeFileSync(wrapper, '#!/bin/sh\nexit 9\n', { mode: 0o755 })
    process.chdir(repo); process.env.GIT_DIR = join(owned, 'other')
    // A relative PATH entry or a git inside the checkout, also through a link, is passed over.
    for (const entry of ['./tool-bin', 'tool-bin', '', dirname(wrapper), linked]) {
      const git = gitCommand([entry, PATH].join(delimiter), repo)
      assert.ok(isAbsolute(git) && fs.realpathSync(git) !== fs.realpathSync(wrapper), `Selected ${git} for ${entry}`)
      if (entry) assert.throws(() => gitCommand(entry, repo), /No git/)
    }
    assert.throws(() => gitCommand('', repo), /No git/)
    process.env.PATH = ['./tool-bin', PATH].join(delimiter)
    assert.match(gitRead(checkout, 'rev-parse', 'HEAD'), /^[0-9a-f]{40}\n$/)
  } finally {
    process.chdir(cwd)
    for (const [key, value] of Object.entries({ PATH, GIT_DIR })) if (value === undefined) delete process.env[key]; else process.env[key] = value
    fs.rmSync(owned, { recursive: true, force: true })
  }
}
export function checkGitParent() {
  const owned = fs.mkdtempSync(join(ownedTemp(), 'fixture-parent-'))
  try {
    const [checkout, git, common, hunt, sibling] = ['repo', 'git', 'common', 'external', 'external-other'].map(name =>
      fs.mkdirSync(join(owned, name), { recursive: true }))
    fs.symlinkSync(hunt, join(common, 'bughunt'), 'dir')
    const query = (...args) => (args.at(-1) === '--git-dir' ? git : common) + '\n'
    for (const path of [hunt, fs.mkdirSync(join(hunt, 'child'), { recursive: true })])
      assert.throws(() => fixtureParent(path, checkout, query), /overlaps/)
    assert.equal(fixtureParent(sibling, checkout, query), sibling)
    // The live parent follows the same rule as the offline workspaces.
    for (const [mode, valid] of [[0o775, false], [0o757, false], [0o1777, true]]) {
      fs.chmodSync(sibling, mode)
      if (valid) assert.equal(fixtureParent(sibling, checkout, query), sibling)
      else assert.throws(() => fixtureParent(sibling, checkout, query), /temporary parent/)
    }
  } finally { fs.rmSync(owned, { recursive: true, force: true }) }
  const [repo, gitDir, commonDir] = ['/checkout', '/git data\n', '/common\ndata\n'], sibling = commonDir + '-sibling'
  const metadata = { '--git-dir': gitDir, '--git-common-dir': commonDir }
  const realpath = mock.method(fs, 'realpathSync', path => path), query = mock.fn((_, ...args) => metadata[args.at(-1)] + '\n')
  const fixtureParentOf = (path, repo, query) => fixtureParent(path, repo, query, fs.realpathSync)
  try {
    assert.equal(fixtureParentOf(sibling, repo, query), sibling)
    assert.deepEqual(realpath.mock.calls.map(call => call.arguments[0]), [sibling, repo, gitDir, commonDir], 'Git path spelling changed')
    assert.deepEqual(query.mock.calls.map(call => call.arguments), Object.keys(metadata).map(flag => [repo, 'rev-parse', '--path-format=absolute', flag]))
    for (const path of [repo, gitDir, commonDir].flatMap(path => [path, join(path, 'nested')]).concat('/.git/ordinary'))
      assert.throws(() => fixtureParentOf(path, repo, query), /overlaps/)
    for (const reply of [sibling, 'relative\n', '/nul\0\n', '\n']) assert.throws(
      () => fixtureParentOf(sibling, repo, (...args) => args.at(-1) === '--git-dir' ? query(...args) : reply), /Invalid fixture Git path/)
    assert.throws(() => fixtureParentOf(sibling, repo, () => { throw Error('Git failed') }), /Git failed/)
  } finally { realpath.mock.restore() }
}
export function checkObserver() {
  const original = process.env
  try {
    process.env = { ...original, GIT_DIR: '/foreign', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'true' }
    const caller = process.env
    assert.throws(() => observeEvidence('', () => {
      assert.equal(process.env.GIT_DIR, undefined)
      assert.equal(process.env.GIT_CONFIG_GLOBAL, '/dev/null')
      assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1')
      assert.equal(process.env.GIT_CONFIG_COUNT, undefined)
      throw Error('controlled export failure')
    }, []), /controlled export failure/)
    assert.equal(process.env, caller)
  } finally { process.env = original }
  const record = { runs: ['head', 'merge-base'].map((arm, i) => ({ kind: 'repro', arm, marker: !i,
    log: { path: 'evidence/logs/run-X' + i + '/' + arm + '.out', complete: true, bytes: 16, sha256: 'a'.repeat(64) } })) }
  const events = [], snapshots = [], result = {}, state = '/fixture-state'
  const file = { isFile: () => true, nlink: 1, size: 16, mode: 0o600 }
  const observe = (input = record, overrides = {}, saved = []) => observeEvidence(state, () => { events.push('run'); return result }, saved, {
    readRecord(dir, id) { assert.deepEqual([dir, id], [state, 'F1']); events.push('record'); return input },
    noLinks(path) { events.push('links ' + path) },
    stat(path) { events.push('stat ' + path); return { ...file, size: input.runs[path === paths[0] ? 0 : 1].log.bytes } },
    ref(dir, path) { assert.equal(dir, state); events.push('ref ' + path); return input.runs[path === paths[0] ? 0 : 1].log },
    readText(path) { events.push('text ' + path); return path === paths[0] ? marker : 'no match' },
    ...overrides
  })
  const paths = record.runs.map(({ log }) => join(state, log.path))
  assert.equal(observe(record, {}, snapshots), result)
  assert.deepEqual(events, ['run', 'record', ...paths.flatMap(path => ['links ' + path, 'stat ' + path]),
    ...paths.map(path => 'ref ' + path), ...paths.map(path => 'text ' + path)])
  assert.deepEqual(snapshots.map(({ record, bytes }) => [record, bytes]), [[record, [marker, 'no match']]])
  const [head, base] = record.runs, reject = (input, overrides = {}, saved = [], readsText = false) => {
    const before = saved.length; events.length = 0
    assert.throws(() => observe(input, overrides, saved), /Fixture evidence|log inaccessible|symlink/)
    assert.equal(saved.length, before)
    if (!readsText) assert.ok(events.every(event => !event.startsWith('text ')), 'Read text from an invalid evidence pair')
  }
  for (const runs of [[], [head], [head, base, base], [base, head],
    [head, { ...base, kind: 'other' }], [head, { ...base, marker: undefined }]]) reject({ runs })
  reject(null); reject(record, {}, snapshots)
  for (const log of [null, { path: base.log.path, complete: true, bytes: 16 }, ...[{ extra: true },
    { path: 'evidence/logs/run-X1/head.out' }, { path: 'evidence/logs/run-X0/merge-base.out' }, { path: 'evidence/logs/../run-X1/merge-base.out' },
    { path: 'evidence/logs/run-X.1/merge-base.out' },
    { complete: false }, { bytes: 0 }, { bytes: STEP_LIMIT + 1 }, { sha256: 'A'.repeat(64) }
  ].map(patch => ({ ...base.log, ...patch }))]) reject({ runs: [head, { ...base, log }] })
  reject(record, { noLinks() { throw Error('symlink') } })
  for (const patch of [{ isFile: () => false }, { nlink: 2 }, { mode: 0o644 }, { size: 17 }])
    reject(record, { stat: path => path === paths[0] ? file : { ...file, ...patch } })
  reject(record, { stat() { throw Error('log inaccessible') } })
  for (const patch of [{ bytes: 17 }, { sha256: 'b'.repeat(64) }])
    reject(record, { ref: (_, path) => path === paths[0] ? head.log : { ...base.log, ...patch } })
  reject(record, { readText: () => marker }, [], true)
}
export function checkPolicy() {
  const origin = 'http://localhost:1234', prefetch = '/prefetch-control'
  const valid = { origin, error: Error('Fixture browser policy failed'), routes: ['GET /', 'GET ' + prefetch], hits: ['GET /'],
    aborts: [prefetch], fetches: [['/', 0, 200]], navigations: [[origin + '/', 200]] }
  const help = { ...valid, routes: [...valid.routes, 'GET /help'] }, normal = ['GET /', 'GET /help']
  const helpNav = status => [...valid.navigations, [origin + '/help', status]]
  assertPrefetch({ ...help, aborts: [prefetch, '/help'], navigations: helpNav('failed') })
  assertPrefetch({ ...help, hits: normal, fetches: [...valid.fetches, ['/help', 0, 200]], navigations: helpNav(200) })
  for (const patch of [{ routes: ['GET /'] }, { routes: [...valid.routes, 'GET ' + prefetch] }, { aborts: [] },
    { aborts: [prefetch, prefetch] }, { hits: ['GET /', 'GET ' + prefetch] }, { fetches: [...valid.fetches, [prefetch, 0, 200]] },
    { routes: [...valid.routes, 'GET /other'] }, { hits: [] }, { navigations: [[origin + '/', 404]] },
    { fetches: [['/', 1, 200]] }, { error: Error('other') }, { result: {} }, { hits: ['GET /', 'GET /help'] },
    { fetches: [...valid.fetches, ['/help', 0, 200]] }, { aborts: [prefetch, '/help'] },
    { ...help, hits: normal, fetches: [...valid.fetches, ['/help', 0, 200]], navigations: helpNav(200), aborts: [prefetch, '/help'] },
    { routes: [...valid.routes].reverse() }, { routes: ['GET /help', ...valid.routes], hits: normal },
    { routes: help.routes, hits: ['GET /help', 'GET /'] }, { routes: help.routes, aborts: [prefetch, '/help'], navigations: helpNav(200) }
  ]) assert.throws(() => assertPrefetch({ ...valid, ...patch }), /Fixture prefetch accounting/)
  const ordinary = { ...valid, error: undefined, routes: normal, hits: normal, aborts: [],
    result: { ready: true, path: '/help', homeStatus: 200, helpStatus: 200 } }
  for (const [input, label] of [[valid, 'observed'], [ordinary, 'inconclusive']])
    assert.equal(diagnosticBlocking('prefetch', input), label)
  for (const patch of [{ error: Error('failed') }, { routes: ['GET /'] }, { hits: ['GET /'] }, { aborts: ['/help'] }, { result: undefined }])
    assert.throws(() => diagnosticBlocking('prefetch', { ...ordinary, ...patch }), { code: 'ERR_ASSERTION' })
}
