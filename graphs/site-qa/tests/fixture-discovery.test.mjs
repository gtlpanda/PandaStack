import test from 'node:test'
import assert from 'node:assert/strict'
import cp, { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { UNREPRODUCED_CAP } from '../../../core/skills/findings/findings.mjs'
import { sandboxEnv } from '../../hunt/skills/bughunt/evidence.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { LONGEST_TMP } from './fixture-live-support.mjs'
import { withFixtureDiscovery, withFixtureSamples } from '../optional/site-qa/fixture-discovery.mjs'
const base = "export default (_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel=\"icon\" href=\"data:,\"><p>Help</p>')"
const regression = "export default (_request, response) => response.writeHead(404, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel=\"icon\" href=\"data:,\"><p>Not found</p>')"
const manifest = '{"private":true,"type":"module"}\n'
const lock = JSON.parse(readFileSync(new URL('../optional/site-qa/package-lock.json', import.meta.url))).packages
const packages = ['playwright', 'playwright-core']
const read = path => readFileSync(path, 'utf8'), originalWrite = writeFileSync, spawn = cp.spawnSync
const unexpectedHandoff = () => assert.fail('unexpected handoff')
const normalizedError = (message, fault) => error => {
  assert.equal(error.message, message, fault)
  assert.equal(Object.hasOwn(error, 'cause'), false, 'setup error exposes an underlying cause')
  return true
}

function workspace(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fixture-test-')), parent = join(root, 'tmp'); mkdirSync(parent)
  const overrides = { TMPDIR: parent, GIT_AUTHOR_NAME: 'Inherited', GIT_COMMITTER_NAME: 'Inherited',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: root }
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key]; process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  t.after(() => { rmSync(root, { recursive: true, force: true }); syncBuiltinESMExports() })
  writeFileSync(join(root, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  return { root, parent }
}
function install(root, fault) {
  const nodeModules = join(root, 'node_modules')
  for (const name of packages) {
    if (fault === 'missing ' + name) continue
    const pkg = join(nodeModules, name); mkdirSync(pkg, { recursive: true })
    const version = fault === 'wrong ' + name ? '0.0.0' : lock['node_modules/' + name].version
    const other = packages.find(candidate => candidate !== name)
    const main = fault === 'outside ' + name ? `../${other}/entry.cjs` : 'entry.cjs'
    const manifest = { version, main }
    // Keep bare imports valid so this fault exercises only directory-relative resolution.
    if (fault === 'outside playwright-core' && name === 'playwright-core') manifest.exports = './entry.cjs'
    writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest))
    if (fault !== 'no entry' || name !== 'playwright-core') writeFileSync(join(pkg, 'entry.cjs'), 'throw Error("unexpected evaluation")')
  }
  if (fault === 'nested core') {
    const nested = join(nodeModules, 'playwright/node_modules/playwright-core')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'index.js'), 'throw Error("unexpected evaluation")')
  }
  return nodeModules
}
await test('hands off both measured revisions with local dependencies until the consumer settles', async t => {
  const { root, parent } = workspace(t), nodeModules = install(root), token = {}
  for (const [mode, line] of [['healthy', base], ['regression', regression]]) {
    assert.equal(await withFixtureDiscovery({ mode, nodeModules }, async ({ repo, head, mergeBase, sources, diff, headCwd, baseCwd }) => {
      const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...gitEnv(), TMPDIR: dirname(repo) } })
      assert.deepEqual([dirname(realpathSync(dirname(repo))), tmpdir()], [parent, parent])
      assert.equal(statSync(dirname(repo)).mode & 0o777, 0o700)
      assert.deepEqual([git('rev-parse', 'HEAD'), git('merge-base', mergeBase, head), git('rev-list', '--count', 'HEAD')], [head + '\n', mergeBase + '\n', '2\n'])
      assert.equal(git('rev-list', '--parents', 'HEAD'), head + ' ' + mergeBase + '\n' + mergeBase + '\n')
      assert.deepEqual(git('log', '--format=%an <%ae>%n%cn <%ce>').trim().split('\n'), Array(4).fill('Site QA Fixture <site-qa@example.invalid>'))
      assert.deepEqual(sources, { head: line + '\n', mergeBase: base + '\n' })
      assert.deepEqual([diff.head, diff.mergeBase, diff.skipped], [head, mergeBase, []])
      assert.deepEqual(diff.files, mode === 'healthy' ? [] : [{ path: 'help.mjs', status: 'M', added: 1, deleted: 1,
        hunks: [[1, 1]], addedLines: [[1, regression]], removedLines: [[1, base]], isTest: false, isCode: true }])
      assert.equal(new Set([repo, headCwd, baseCwd]).size, 3)
      await new Promise(resolve => setImmediate(resolve))
      for (const [sha, cwd, source] of [[head, headCwd, line], [mergeBase, baseCwd, base]]) {
        assert.deepEqual(git('ls-tree', '--name-only', sha), 'help.mjs\npackage.json\n')
        for (const [file, bytes] of [['help.mjs', source + '\n'], ['package.json', manifest]])
          assert.deepEqual([git('cat-file', 'blob', sha + ':' + file), read(join(cwd, file))], [bytes, bytes])
      }
      for (const cwd of [repo, headCwd, baseCwd]) for (const pkg of packages)
        assert.equal(createRequire(join(cwd, 'help.mjs')).resolve('./node_modules/' + pkg + '/'), join(nodeModules, pkg, 'entry.cjs'))
      return token
    }), token)
    assert.deepEqual([readdirSync(parent), existsSync(join(nodeModules, 'playwright/entry.cjs'))], [[], true])
  }
})
await test('rejects checkout temp parents before allocation, including through an alias', async t => {
  const { parent } = workspace(t)
  const checkout = realpathSync(new URL('../../../', import.meta.url))
  const nested = realpathSync(new URL('./', import.meta.url))
  const alias = join(parent, 'checkout-alias')
  symlinkSync(nested, alias, 'dir')
  const allocation = t.mock.method(fs, 'mkdtempSync', () => assert.fail('unexpected checkout allocation'))
  syncBuiltinESMExports()
  try {
    for (const tempParent of [checkout, nested, alias]) {
      process.env.TMPDIR = tempParent
      await assert.rejects(withFixtureDiscovery({ mode: 'healthy' }, unexpectedHandoff),
        { message: 'Fixture temp root must be outside the checkout' }, tempParent)
    }
    assert.equal(allocation.mock.callCount(), 0)
  } finally { allocation.mock.restore(); syncBuiltinESMExports() }
})

await test('rejects invalid inputs and cleans up on setup failure or consumer rejection', async t => {
  const { root, parent } = workspace(t), mode = 'regression', consume = unexpectedHandoff
  const allocation = t.mock.method(fs, 'mkdtempSync'); syncBuiltinESMExports()
  for (const [options, callback] of [[{ mode: 'invalid' }, consume], [{ mode }, null],
    [{ mode, nodeModules: 'relative' }, consume], [{ mode, nodeModules: '/bad\0path' }, consume]])
    await assert.rejects(withFixtureDiscovery(options, callback), { name: 'TypeError', message: 'Invalid fixture discovery options' })
  assert.equal(allocation.mock.callCount(), 0); allocation.mock.restore(); syncBuiltinESMExports()
  await t.test('rejects invalid local package resolution with a normalized error', async () => {
    for (const fault of ['nested core', 'missing playwright', 'missing playwright-core', 'wrong playwright', 'wrong playwright-core',
      'no entry', 'outside playwright', 'outside playwright-core']) {
      const nodeModules = install(join(root, fault), fault)
      if (fault === 'nested core') {
        const require = createRequire(join(dirname(nodeModules), 'help.mjs'))
        const playwright = require.resolve('./node_modules/playwright/')
        assert.equal(require.resolve('./node_modules/playwright-core/'), join(nodeModules, 'playwright-core/entry.cjs'))
        assert.equal(createRequire(playwright).resolve('playwright-core'), join(nodeModules, 'playwright/node_modules/playwright-core/index.js'))
      }
      await assert.rejects(withFixtureDiscovery({ mode, nodeModules }, consume),
        normalizedError('Fixture Playwright install does not match the kit lock', fault), fault)
      assert.deepEqual(readdirSync(parent), [], fault)
    }
  })
  const nodeModules = install(root)
  await t.test('waits for a Git command that takes six seconds', async () => {
    const bin = join(root, 'slow-bin'), slowed = join(root, 'slowed'), PATH = process.env.PATH
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" init "*) sleep 6; : > '${slowed}';; esac\nexec '${realGit}' "$@"\n`, { mode: 0o700 })
    process.env.PATH = bin + ':' + PATH
    try { assert.equal(await withFixtureDiscovery({ mode: 'healthy', nodeModules }, () => 'handed off'), 'handed off') }
    finally { process.env.PATH = PATH }
    assert.equal(existsSync(slowed), true, 'the slow Git was not used')
  })
  await t.test('rejects failed Git setup and committed source drift', async () => {
    for (const [source, message] of [[base, 'Fixture Git failed'], [regression, 'Fixture Git drift']]) {
      const write = t.mock.method(fs, 'writeFileSync', (path, data, options) => {
        if (path.startsWith(parent + sep) && path.endsWith('/repo/help.mjs') && data === source + '\n') {
          if (source === base) return
          data += '// drift\n'
        }
        originalWrite(path, data, options)
      }); syncBuiltinESMExports()
      try { await assert.rejects(withFixtureDiscovery({ mode, nodeModules }, consume), normalizedError(message)) }
      finally { write.mock.restore(); syncBuiltinESMExports() }
      assert.deepEqual(readdirSync(parent), [])
    }
  })
  await t.test('rejects skipped changes, altered line tuples, and diff-reader failures', async () => {
    for (const [fault, message] of [['skipped entry', 'Fixture Git drift'], ['wrong tuple', 'Fixture Git drift'],
      ['Git failure', 'Fixture Git failed']]) {
      const patch = t.mock.method(cp, 'spawnSync', (cmd, args, opts) => {
        const result = spawn(cmd, args, opts)
        if (cmd !== 'git' || !args[1]?.startsWith(parent + sep)) return result
        // Add a skipped path to the measured diff while leaving the real help.mjs patch intact.
        if (fault === 'skipped entry' && args.includes('check-attr')) {
          return { ...result, status: 0, stdout: 'fixture-note.txt\0bughunt-skip\0set\0' }
        }
        if (result.status !== 0) return result
        if (args.includes('--name-status')) {
          if (fault === 'Git failure') return { ...result, status: 1, stderr: 'private Git diagnostics' }
          if (fault === 'skipped entry') result.stdout += 'M\0fixture-note.txt\0'
        }
        const path = args.find(arg => arg.startsWith('--output='))?.slice(9)
        if (path && fault === 'wrong tuple') originalWrite(path, read(path).replace(regression, base))
        if (path && fault === 'skipped entry') originalWrite(path, read(path) + 'diff --git a/fixture-note.txt b/fixture-note.txt\n')
        return result
      }); syncBuiltinESMExports()
      try { await assert.rejects(withFixtureDiscovery({ mode, nodeModules }, consume), normalizedError(message, fault), fault) }
      finally { patch.mock.restore(); syncBuiltinESMExports() }
      assert.deepEqual(readdirSync(parent), [], fault)
    }
  })
  const error = Error('consumer rejected'); await assert.rejects(withFixtureDiscovery({ mode, nodeModules }, async () => { throw error }), actual => actual === error)
  assert.deepEqual([readdirSync(parent), existsSync(join(nodeModules, 'playwright-core/entry.cjs'))], [[], true])
})
const ready = helpStatus => ({ ready: true, path: '/help', homeStatus: 200, helpStatus })
const record = status => JSON.stringify(ready(status)) + '\n', executablePath = '/mock browser/chromium', agreement = { verdict: 'confirmed', introduced_by_change: 'yes' }
const turn = () => new Promise(resolve => setImmediate(resolve)), privateError = Error('private failure details')
const entriesExist = nodeModules => packages.every(pkg => existsSync(join(nodeModules, pkg, 'entry.cjs')))
function sampling(t, nodeModules, mode = 'regression') {
  const launches = [], timers = new Set(), options = { mode, nodeModules, executablePath, skeptic: t.mock.fn(() => agreement) }, deps = {
    wrapIsolation: t.mock.fn((argv, ms) => { assert.equal(ms, 25_000); return ['wrapper', '--fixed', ...argv] }),
    setTimeout: t.mock.fn((fire, ms) => { assert.equal(ms, 25_000); timers.add(fire); return fire }),
    clearTimeout: t.mock.fn(fire => assert.equal(timers.delete(fire), true)),
    spawn: t.mock.fn((cmd, args, opts) => {
      assert.equal(timers.size, 1); const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: t.mock.fn() })
      launches.push({ cmd, args, opts, child, files: ['help.mjs', 'package.json'].map(file => readFileSync(join(opts.cwd, file))) }); return child
    }) }
  const consume = t.mock.fn(unexpectedHandoff)
  return { options, deps, launches, timers, consume, run: (consumer = consume) => withFixtureSamples(options, consumer, deps) }
}
function finish({ child }, output, code = 0, signal = null) {
  const bytes = Buffer.from(output); child.stdout.emit('data', bytes.subarray(0, 17)); child.stdout.emit('data', bytes.subarray(17))
  child.emit('exit', code, signal); child.emit('close', code, signal)
}
await test('samples four isolated revisions and awaits the measured fixture handoff', async t => {
  const { root, parent } = workspace(t), nodeModules = install(root), token = {}
  const old = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'fake'; t.after(() => { if (old === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old })
  for (const mode of ['healthy', 'regression']) {
    const { options, deps, launches, timers, run } = sampling(t, nodeModules, mode), gate = Promise.withResolvers(), consume = t.mock.fn(async () => { await gate.promise; return token })
    const result = run(consume), headStatus = mode === 'regression' ? 404 : 200
    for (const [i, arm] of ['head', 'head', 'base', 'base'].entries()) {
      await turn(); assert.equal(launches.length, i + 1)
      const launch = launches[i], { cmd, args, opts: { cwd } } = launch, seed = dirname(cwd), url = name => JSON.stringify(new URL('../optional/site-qa/fixture-' + name + '.mjs', import.meta.url).href)
      const program = "import { probeFixture } from " + url('browser') + "\nimport { loadFixture } from " + url('loader') +
        "\nprocess.stdout.write(JSON.stringify(await probeFixture(process.argv[1], loadFixture)) + '\\n')"
      assert.deepEqual([cmd, ...args], ['wrapper', '--fixed', process.execPath, '--unhandled-rejections=strict', '--input-type=module', '--eval', program, '--', executablePath])
      const sample = join(seed, 'sample-' + (i + 1)), HOME = join(sample, 'home'), TMPDIR = join(sample, 'tmp')
      assert.deepEqual(launch.opts, { cwd: join(seed, arm), env: { PATH: sandboxEnv({ PATH: process.env.PATH ?? '' }).PATH, HOME, TMPDIR, LANG: 'C', CI: 'true', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
      for (const path of [sample, HOME, TMPDIR]) assert.equal(statSync(path).mode & 0o777, 0o700)
      assert.ok(TMPDIR.length - dirname(seed).length - 1 <= LONGEST_TMP.length, 'browser socket path is longer than the live check assumes')
      const blobs = ['help.mjs', 'package.json'].map(file => execFileSync('git', ['-C', join(seed, 'repo'), 'cat-file', 'blob', (arm === 'head' ? 'HEAD:' : 'HEAD^:') + file], { env: { ...gitEnv(), TMPDIR: seed } }))
      assert.deepEqual([launch.files, blobs], Array(2).fill([(arm === 'head' && headStatus === 404 ? regression : base) + '\n', manifest].map(value => Buffer.from(value))))
      finish(launch, record(arm === 'head' ? headStatus : 200))
    }
    await turn(); assert.equal(consume.mock.callCount(), 1); const [{ repo, ledger }] = consume.mock.calls[0].arguments
    const sha = rev => execFileSync('git', ['-C', repo, 'rev-parse', rev], { encoding: 'utf8', env: { ...gitEnv(), TMPDIR: dirname(repo) } }).trim(), head = sha('HEAD'), mergeBase = sha('HEAD^'), assertion = { method: 'GET', path: '/help', expectedStatus: 200 }
    assert.deepEqual(consume.mock.calls[0].arguments, [{ repo: join(dirname(launches[0].opts.cwd), 'repo'), head, mergeBase, headSamples: [ready(headStatus), ready(headStatus)], baseSamples: [ready(200), ready(200)], fixtureId: 'site-qa-fixture', assertion, ledger }])
    assert.deepEqual(options.skeptic.mock.calls.map(call => call.arguments), headStatus === 200 ? [] : [[{ file: 'help.mjs', line: 1, path: '/help', expected: 200, actual: 404, quote: regression }]])
    assert.deepEqual(ledger && [ledger.target, ledger.findings.map(f => [f.finding_id, f.head, f.verification_status, f.confidence])], headStatus === 404 ? [{ head, mergeBase }, [['F1', head, 'confirmed', UNREPRODUCED_CAP]]] : null)
    assert.ok(launches.every(({ opts }) => existsSync(opts.env.HOME))); gate.resolve(); assert.equal(await result, token)
    assert.deepEqual([timers.size, deps.clearTimeout.mock.callCount(), readdirSync(parent), entriesExist(nodeModules)], [0, 4, [], true])
  }
})
await test('rejects invalid sampling inputs and incomplete process overrides before allocation', async t => {
  const { root } = workspace(t), { options, consume, deps } = sampling(t, install(root)), samplingError = { name: 'TypeError', message: 'Invalid fixture sampling options' }
  const allocation = t.mock.method(fs, 'mkdtempSync', () => assert.fail('unexpected seed allocation')); syncBuiltinESMExports()
  t.after(() => { allocation.mock.restore(); syncBuiltinESMExports() })
  const invalid = [{ mode: 'other' }, { executablePath: 'relative' }, { executablePath: '/bad\0path' }, { skeptic: undefined }, { mode: 'healthy', skeptic: false }, { mode: 'healthy', skeptic: undefined }]
  for (const [input, callback] of [[null, consume], [options, null], ...invalid.map(change => [{ ...options, ...change }, consume])]) await assert.rejects(withFixtureSamples(input, callback, deps), samplingError)
  for (const pair of [{ wrapIsolation: deps.wrapIsolation, spawn: null }, { wrapIsolation: undefined, spawn: undefined },
    ...['wrapIsolation', 'spawn'].flatMap(key => [{ [key]: deps[key] }, { [key]: undefined }])]) await assert.rejects(withFixtureSamples(options, consume, pair), samplingError)
  assert.deepEqual([allocation, deps.wrapIsolation, deps.spawn, options.skeptic, consume].map(mock => mock.mock.callCount()), [0, 0, 0, 0, 0])
})
await test('stops at failed seed setup, refused isolation or a partial sample allocation', async t => {
  const { root, parent } = workspace(t), nodeModules = install(root)
  const defaultSpawn = t.mock.method(cp, 'spawn', unexpectedHandoff); t.mock.method(process, 'getuid', () => 0); syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  for (const fault of ['install', 'denied', 'identity', 'changed suffix', 'default', 'sample-2/tmp']) {
    const { options, deps, launches, consume, run } = sampling(t, fault === 'install' ? join(root, 'missing') : nodeModules)
    if (fault === 'denied') deps.wrapIsolation.mock.mockImplementation(() => { throw privateError })
    if (fault === 'identity' || fault === 'changed suffix') deps.wrapIsolation.mock.mockImplementation(argv => fault === 'identity' ? argv : ['wrapper', ...argv.slice(0, -1), '/changed'])
    const attempts = [], mkdir = fs.mkdirSync, mock = t.mock.method(fs, 'mkdirSync', (path, opts) => {
      if (path.startsWith(parent + sep) && /\/sample-\d+$/.test(path)) attempts.push(path.split(sep).at(-1))
      if (fault === 'sample-2/tmp' && path.endsWith('/sample-2/tmp')) { attempts.push(statSync(join(dirname(path), 'home')).mode & 0o777); throw privateError }
      if (fault !== 'sample-2/tmp' || !path.endsWith('/sample-2/home')) return mkdir(path, opts)
      const mask = process.umask(0o200); try { return mkdir(path, opts) } finally { process.umask(mask) }
    }); syncBuiltinESMExports()
    const partial = fault === 'sample-2/tmp', missing = fault === 'install'
    try {
      const message = partial ? 'Fixture sample setup failed' : missing ? 'Fixture Playwright install does not match the kit lock' : 'Fixture isolation failed'
      const checked = assert.rejects(fault === 'default' ? withFixtureSamples(options, consume) : run(), normalizedError(message, fault)); if (partial) finish(launches[0], record(404)); await checked
      assert.deepEqual(attempts, partial ? ['sample-1', 'sample-2', 0o700] : missing ? [] : ['sample-1'])
      assert.deepEqual([launches.length, deps.wrapIsolation.mock.callCount(), deps.setTimeout.mock.callCount(), defaultSpawn.mock.callCount()], [Number(partial), Number(!missing && fault !== 'default'), Number(partial), 0])
      assert.deepEqual([options.skeptic.mock.callCount(), consume.mock.callCount(), readdirSync(parent), entriesExist(nodeModules)], [0, 0, [], true])
    } finally { mock.mock.restore(); syncBuiltinESMExports() }
  }
})
await test('normalizes invocation failures and holds resources until close after cancellation', async t => {
  const { root, parent } = workspace(t), nodeModules = install(root)
  for (const fault of ['throw', 'ENOENT', 'stream', 'signal', 'exit', 'stderr', 'timeout', 'stdout overflow', 'stderr overflow']) {
    const { options, deps, launches, timers, consume, run } = sampling(t, nodeModules)
    if (fault === 'throw') deps.spawn.mock.mockImplementation(() => { throw privateError })
    let settled = false; const checked = assert.rejects(run().finally(() => { settled = true }), error => {
      assert.deepEqual(new Set(Reflect.ownKeys(error)), new Set(['stack', 'message']), fault); return normalizedError('Fixture invocation failed', fault)(error) })
    if (fault === 'exit') { finish(launches[0], record(404)); await turn() }
    if (fault !== 'throw') {
      const { child, opts } = launches.at(-1), held = fault === 'timeout' || fault.endsWith('overflow')
      if (fault === 'ENOENT') child.emit('error', Object.assign(Error(privateError.message), { code: 'ENOENT' }))
      if (fault === 'stream') child.stdout.emit('error', privateError)
      if (fault === 'stderr') child.stderr.emit('data', Buffer.from(privateError.message)); if (fault === 'timeout') [...timers][0]()
      if (fault.endsWith('overflow')) {
        const stream = child[fault.split(' ')[0]]; stream.emit('data', Buffer.alloc(16 * 1024)); assert.equal(child.kill.mock.callCount(), 0, fault)
        stream.emit('data', Buffer.from('!'))
      }
      if (held) {
        assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [['SIGKILL']], fault)
        child.stderr.emit('error', privateError); child.emit('error', privateError); child.stdout.emit('data', Buffer.alloc(16 * 1024 + 1)); child.emit('exit', null, 'SIGKILL')
        await turn(); assert.deepEqual([settled, existsSync(opts.env.HOME), existsSync(opts.env.TMPDIR), timers.size], [false, true, true, 1], fault)
      }
      assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), held || fault === 'stream' ? [['SIGKILL']] : [], fault)
      finish(launches.at(-1), record(404), fault === 'exit' ? 1 : fault === 'signal' ? null : 0, fault === 'signal' ? 'SIGTERM' : null)
    }
    await checked; assert.deepEqual([deps.spawn.mock.callCount(), timers.size, options.skeptic.mock.callCount(), consume.mock.callCount(), readdirSync(parent), entriesExist(nodeModules)], [fault === 'exit' ? 2 : 1, 0, 0, 0, [], true], fault)
  }
})
await test('rejects noncanonical records and contradictory controls, and preserves consumer errors', async t => {
  const { root, parent } = workspace(t), nodeModules = install(root), canonical = record(404)
  const invalid = ['{', ' ' + canonical, canonical.trim(), canonical.repeat(2), ...['"ready":true', '"path":"/help"', '"homeStatus":200',
    '"helpStatus":404'].flatMap((field, i) => [canonical.replace(field, field + ',' + field), canonical.replace(i === 3 ? ',' + field : field + ',', '')]),
    '{"path":"/help","ready":true,"homeStatus":200,"helpStatus":404}\n', ...['"helpStatus":"404"', '"helpStatus":201', '"helpStatus":404,"extra":true'].map(value => canonical.replace('"helpStatus":404', value)),
    canonical.replace('/help', '/wrong'), canonical.replace('true', 'false'), canonical.replace(':200', ':404')]
  for (const [outputs, mode, verdict, handoff] of [...invalid.map(output => [[output]]),
    [[200, 404, 200, 200]], [[404, 200, 200, 200]], [[404, 404, 404, 200]], [[404, 404, 200, 404]], [[200, 200, 200, 200]], [[200, 200, 200, 404], 'healthy'],
    [[404, 404, 200, 200], 'regression', 'refuted'], [[404, 404, 200, 200], 'regression', 'throw'], [[200, 200, 200, 200], 'healthy', null, true]]) {
    const { options, launches, consume, run } = sampling(t, nodeModules, mode)
    if (verdict) options.skeptic.mock.mockImplementation(() => { if (verdict === 'throw') throw privateError; return { ...agreement, verdict } })
    if (handoff) consume.mock.mockImplementation(async () => { throw privateError }); const checked = assert.rejects(run(), handoff ? error => error === privateError : normalizedError('Fixture discovery evidence rejected'))
    for (const [i, output] of outputs.entries()) { assert.equal(launches.length, i + 1); finish(launches[i], typeof output === 'number' ? record(output) : output); await turn() }
    await checked; assert.deepEqual([launches.length, options.skeptic.mock.callCount(), consume.mock.callCount(), readdirSync(parent), entriesExist(nodeModules)],
      [outputs.length, Number(Boolean(verdict)), Number(Boolean(handoff)), [], true])
  }
})
