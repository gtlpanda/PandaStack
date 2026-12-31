import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { checkGitParent, checkObserver, checkPolicy, checkResolver, flags, liveCase, ownedPath, ownedTemp, preflight, runCases, runChild } from './fixture-live-support.mjs'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import * as liveSupport from './fixture-live-support.mjs'

function withWorkspace(run) {
  // Children import files from this workspace, so no other account may be able to replace it.
  const owned = fs.mkdtempSync(join(ownedTemp(), 'site-qa-check-'))
  try { run(owned) } finally { fs.rmSync(owned, { recursive: true, force: true }) }
}
function checkSocketPaths() {
  const { checkSocketPath, diagnosticDir, LIVE_ROOT, LONGEST_TMP } = liveSupport
  // The longest socket path of a live browser, with the default temp directory and a common longer one.
  for (const tmp of ['/tmp', '/var/tmp']) checkSocketPath(join(tmp, LIVE_ROOT + 'XXXXXX'))
  const below = join(LONGEST_TMP, 'org.chromium.Chromium.XXXXXX/SingletonSocket')
  const rootOf = bytes => '/' + 'x'.repeat(bytes - below.length - 2)
  assert.equal(join(rootOf(107), below).length, 107)
  checkSocketPath(rootOf(107))
  for (const root of [rootOf(108), rootOf(107).replace('x', 'é')]) {
    assert.throws(() => checkSocketPath(root), { message: 'Browser socket path is 108 bytes, over the limit of 107. Use a shorter TMPDIR' })
  }
  // The diagnostic directory has no longer a path than the longest one checked.
  withWorkspace(parent => {
    const dir = join('site-qa-fixture-XXXXXX', relative(parent, diagnosticDir(parent)))
    assert.ok(dir.length <= LONGEST_TMP.length, dir)
  })
}
function checkInstalledEntry(root) {
  const modules = join(root, 'modules'), pkg = join(modules, 'playwright')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(join(pkg, 'index.js'), 'throw Error("resolution must not import")')
  const child = `import { installedEntry } from ${JSON.stringify(support)}
    console.log(JSON.stringify(installedEntry(process.cwd())))`
  const path = withEntry()
  function withEntry() {
    const disposable = fs.mkdtempSync(join(root, 'discovery-'))
    try {
      fs.symlinkSync(modules, join(disposable, 'node_modules'), 'dir')
      return JSON.parse(runChild(process.execPath, ['--preserve-symlinks', '--input-type=module', '--eval', child], { cwd: disposable, env: {} }))
    } finally { fs.rmSync(disposable, { recursive: true, force: true }) }
  }
  assert.equal(path, join(pkg, 'index.js'))
  assert.ok(fs.statSync(path).isFile())
}
function checkSerialLifetime() {
  // Model an asynchronous test registration. Import must wait until its teardown settles.
  const program = `
    import { registerHooks } from 'node:module'
    import assert from 'node:assert/strict'
    const stub = 'data:text/javascript,' + encodeURIComponent('export default globalThis.register')
    registerHooks({ resolve: (url, ctx, next) => next(url === 'node:test' && ctx.parentURL?.endsWith('.test.mjs') ? stub : url, ctx) })
    let pending = 0, calls = 0
    globalThis.register = async () => {
      calls++; pending++
      await new Promise(resolve => setImmediate(resolve))
      pending--
    }
    const { pathToFileURL } = await import('node:url')
    await import(pathToFileURL(process.argv[1]))
    assert.ok(calls > 0)
    assert.equal(pending, 0, 'test teardown pending after serial import')`
  for (const suite of ['audit', 'discovery']) {
    const url = new URL('./fixture-' + suite + '.test.mjs', import.meta.url)
    withWorkspace(root => {
      const alias = join(root, 'checkout #1 ? %25.test.mjs')
      fs.symlinkSync(fileURLToPath(url), alias)
      runChild(process.execPath, ['--input-type=module', '--eval', program, '--', alias], { env: {} })
    })
  }
}
const support = new URL('./fixture-live-support.mjs', import.meta.url).href
const caseProgram = `
  import assert from 'node:assert/strict'
  import { registerHooks } from 'node:module'
  import { summary } from ${JSON.stringify(new URL('../../../scripts/workflow-harness.mjs', import.meta.url).href)}
  import { runCases } from ${JSON.stringify(support)}
  await runCases([
    ['controlled fixture pass', t => t.diagnostic('fixture diagnostic')],
    ['controlled fixture assertion', () => assert.equal(1, 2)],
    ['controlled fixture skip', t => { assert.throws(() => t.todo(), /Fixture case cannot be skipped/); t.skip() }]
  ])
  if (process.argv[1]) console.log(JSON.stringify(summary()))
  const stub = 'data:text/javascript,' + encodeURIComponent('export * from ' + JSON.stringify(${JSON.stringify(support)}) +
    '; export const liveCase = (name, diagnostic) => diagnostic("offline " + name)')
  registerHooks({ resolve: (url, ctx, next) => next(url === './fixture-live-support.mjs' ? stub : url, ctx) })
  process.getuid = () => 0; process.env.SITE_QA_FIXTURE_LIVE = '1'
  await import(${JSON.stringify(import.meta.url)})`
function checkLiveOutput(output, pattern) {
  const names = ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  assert.deepEqual([...output.matchAll(pattern)].map(match => match[1]), names)
  assert.deepEqual([...output.matchAll(/^# offline (.+)$/gm)].map(match => match[1]), names)
}
const construction = [
  ['fixture live preflight', async () => {
    assert.deepEqual(flags, ['pidns', 'network', 'loopback', 'timeout'])
    const available = Object.fromEntries(flags.map(flag => [flag, true]))
    const prepared = ['isolation', ...flags, 'resolve']
    for (const [patch, message, expected] of [
      ...[{ platform: 'darwin' }, { uid: 0 }].map(patch => [patch, /non-root Linux/, []]),
      ...['Fixture Git failed', 'Fixture Playwright install does not match the kit lock'].map(message => [{ prepare: () => { throw Error(message) } }, new RegExp(message), prepared]),
      ...['', 'chromium', '/dev/null/chromium', '/', fileURLToPath(import.meta.url)].map(executablePath => [{ prepare: () => ({ executablePath }) }, /Chromium executable/, prepared]),
      ...flags.flatMap((flag, i) => [undefined, false, 1].map(value => {
        const native = { ...available, [flag]: value }; if (value === undefined) delete native[flag]
        return [{ native }, new RegExp(flag), prepared.slice(0, i + 2)]
      })),
    ]) {
      const order = [], { platform = 'linux', uid = 1000, prepare = () => ({ executablePath: process.execPath }), native = available } = patch
      const check = () => preflight(platform, uid, () => { order.push('resolve'); return prepare() },
        () => { order.push('isolation'); return new Proxy(native, { get(target, flag) { order.push(flag); return target[flag] } }) })
      await assert.rejects(check, message)
      assert.deepEqual(order, expected)
    }
    for (const store of ['cache', '.local-browsers']) {
      const path = '/kit/' + store + '/chrome', chain = ['/', '/kit', '/kit/' + store, path]
      const seen = [], denied = { message: 'Missing or invalid Chromium executable' }
      const check = (target, patch, executablePath = path) => preflight('linux', 1000,
        () => ({ executablePath }), () => available, {
          lstatSync(name) {
            seen.push(name)
            if (name === target && !patch) throw Error('lookup failed')
            return { uid: name === '/' ? 0 : 1000, mode: 0o755,
              isDirectory: () => name !== path, isFile: () => name === path, isSymbolicLink: () => false,
              ...(name === target ? patch : {}) }
          },
          accessSync(name, mode) {
            seen.push([name, mode])
            if (target === 'access') throw Error('permission denied')
          }
        })
      assert.equal((await check()).executablePath, path)
      assert.deepEqual(seen, [...chain, [path, fs.constants.X_OK]])
      for (const name of chain) {
        for (const patch of [undefined, { uid: 1001 }, { mode: 0o775 }, { mode: 0o757 }, { mode: 0o1777 },
          { isSymbolicLink: () => true }, { isDirectory: () => false, isFile: () => false }]) {
          seen.length = 0
          await assert.rejects(check(name, patch), denied)
          assert.deepEqual(seen, chain.slice(0, chain.indexOf(name) + 1))
        }
      }
      await assert.rejects(check('access'), denied)
      for (const bad of ['/kit/../chrome', '/kit/./chrome', '/kit//chrome', path + '/']) {
        seen.length = 0
        await assert.rejects(check(undefined, undefined, bad), denied)
        assert.deepEqual(seen, [])
      }
    }
    {
      // Temporary parents follow the same walk. Only a sticky directory may be writable by others.
      const walk = (modes, sticky, uid = 1000) => ownedPath('/tmp/work', 1000, { lstatSync: name =>
        ({ uid: name === '/' ? 0 : uid, mode: modes[name] ?? 0o755, isDirectory: () => true, isSymbolicLink: () => false }) },
        info => info.isDirectory(), sticky)
      const top = (uid, mode, sticky) => ownedPath('/', 1000, { lstatSync: name => {
        assert.equal(name, '/'); return { uid, mode, isDirectory: () => true, isSymbolicLink: () => false } } }, undefined, sticky)
      assert.equal(top(0, 0o755), '/')
      for (const args of [[1001, 0o755], [0, 0o777, true]]) assert.throws(() => top(...args))
      assert.equal(walk({ '/tmp': 0o1777 }, true), '/tmp/work')
      assert.equal(walk({ '/tmp': 0o1777, '/tmp/work': 0o1777 }, true), '/tmp/work')
      for (const [modes, sticky, uid] of [[{ '/tmp': 0o777 }, true], [{ '/tmp': 0o1777 }, false], [{ '/tmp/work': 0o777 }, true],
        [{ '/tmp': 0o775 }, true], [{}, true, 1001]]) assert.throws(() => walk(modes, sticky, uid))
    }
    checkResolver(); checkGitParent()
    withWorkspace(checkInstalledEntry)
  }],
  ['fixture live case accounting', async () => {
    // A timed-out registration settles before its callback. The suite waits for that cleanup, then stops.
    const registered = [], events = [], timeout = new AbortController()
    await assert.rejects(runCases([['first', async t => {
      try {
        await new Promise(resolve => setImmediate(resolve))
        liveSupport.whileActive(t.signal, () => events.push('launched'))()
      } finally { events.push('cleaned') }
    }], ['next', () => {}]], (name, fn) => {
      registered.push(name); fn({ signal: timeout.signal }).catch(error => events.push(error.name)); timeout.abort()
    }), /still active/)
    assert.deepEqual([registered, events], [['first'], ['cleaned', 'AbortError']])
    assert.equal(liveSupport.whileActive(undefined, value => value + 1)(1), 2)
    for (const runner of ['test-workflow.mjs', 'workflow-file-runner.mjs']) {
      const entry = fileURLToPath(new URL('../../../scripts/' + runner, import.meta.url))
      // Two of its cases fail, so the child exits non-zero in harness mode too, as under node:test (below).
      const output = runChild(process.execPath, ['--input-type=module', '--eval', caseProgram, '--', entry], { env: {} }, true)
      assert.deepEqual(JSON.parse(output.split('\n').find(line => line.startsWith('{'))), { pass: 1, fail: 2, skipped: 0 })
      assert.match(output, /^# fixture diagnostic$/m)
      assert.deepEqual(output.match(/^  (?:ok  |FAIL) controlled fixture .+$/gm),
        ['  ok   controlled fixture pass', '  FAIL controlled fixture assertion', '  FAIL controlled fixture skip'])
      assert.equal((output.match(/Fixture case cannot be skipped/g) ?? []).length, 1)
      checkLiveOutput(output, /^  ok   fixture (.+)$/gm)
    }
    withWorkspace(root => {
      const alias = join(root, 'scripts')
      fs.symlinkSync(fileURLToPath(new URL('../../../scripts', import.meta.url)), alias, 'dir')
      for (const runner of ['test-workflow.mjs', 'workflow-file-runner.mjs']) {
        const output = runChild(process.execPath, ['--input-type=module', '--eval', caseProgram, '--', join(alias, runner)], { env: {} }, true)
        assert.deepEqual(JSON.parse(output.split('\n').find(line => line.startsWith('{'))), { pass: 1, fail: 2, skipped: 0 })
      }
    })
    const filtered = runChild(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^unrelated$', fileURLToPath(import.meta.url)], { env: {} })
    assert.doesNotMatch(filtered, /Incomplete fixture case results|fixture live child failure/)
    checkObserver()
    for (const [names, omitted, error] of [[['a', 'b']], [[], null, /Invalid selected/],
      [['a', 'a'], null, /Invalid selected/], [['a', 'b'], 'b', /Incomplete fixture case results/]]) {
      const cases = names.map(name => [name, () => {}])
      const run = () => runCases(cases, async (name, invoke) => { if (name !== omitted) await invoke({}) })
      if (error) await assert.rejects(run, error); else await run()
    }
  }],
  ['fixture live child failure', () => {
    const output = runChild(process.execPath, ['--input-type=module', '--test-reporter=tap', '--eval', caseProgram], { env: {} }, true)
    assert.deepEqual(output.match(/^(?:not )?ok \d+ - controlled fixture .+$/gm),
      ['ok 1 - controlled fixture pass', 'not ok 2 - controlled fixture assertion', 'not ok 3 - controlled fixture skip'])
    assert.match(output, /^# fixture diagnostic$/m)
    assert.match(output, /^not ok \d+ - controlled fixture assertion$[\s\S]*ERR_ASSERTION/m)
    assert.match(output, /^not ok \d+ - controlled fixture skip$[\s\S]*Fixture case cannot be skipped/m)
    assert.doesNotMatch(output, /Incomplete fixture case results|asynchronous activity|# SKIP|# TODO/)
    checkLiveOutput(output, /^ok \d+ - fixture (.+)$/gm)
    checkPolicy(); checkSerialLifetime(); checkSocketPaths()
    const options = Object.freeze({ executablePath: '/browser', chromiumSandbox: true, args: Object.freeze(['--lang=en']) })
    assert.deepEqual(liveSupport.diagnosticOptions(options), { ...options, args: ['--lang=en', '--enable-automation'] })
    assert.deepEqual(liveSupport.diagnosticOptions({ chromiumSandbox: true }), { chromiumSandbox: true, args: ['--enable-automation'] })
  }]
]
const live = process.env.SITE_QA_FIXTURE_LIVE
assert.ok(live === undefined || live === '1', 'SITE_QA_FIXTURE_LIVE must be unset or 1')
const selected = live === undefined ? construction : ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  .map(name => ['fixture ' + name, t => liveCase(name, message => t.diagnostic(message), t.signal)])
if (live === '1') assert.equal(selected.length, 4)
await runCases(selected, undefined, { offline: live === undefined })
// DIAGNOSTIC, taken out again: what the browsers of this machine need in a new home folder.
if (process.env.SITE_QA_FIXTURE_LIVE && process.env.PLAYWRIGHT_BROWSERS_PATH?.includes('/site-qa.')) {
  const { spawnSync } = await import('node:child_process'), say = text => console.log(String(text).split('\n').map(line => '# DIAG ' + line).join('\n'))
  const e = await import('../../hunt/skills/bughunt/evidence.mjs')
  say(spawnSync('sh', ['-c', 'readlink -f "$(command -v firefox)" "$(command -v google-chrome)"; firefox --version; google-chrome --version; command -v strace geckodriver'], { encoding: 'utf8' }).stdout)
  const saved = process.env.HOME
  const commands = { 'what firefox wants to write': `strace -f -qq -e trace=file -o /tmp/trace firefox --headless --screenshot /tmp/shot.png "data:text/html,works" >/dev/null 2>&1; grep -E 'EROFS|O_CREAT|mkdir' /tmp/trace | grep -oE "$HOME/[^\"]*" | cut -d/ -f5-7 | sort | uniq -c | sort -rn | head -40 >/tmp/out`, firefox: 'firefox --headless --screenshot /tmp/shot.png "data:text/html,works" >/tmp/out 2>&1', 'firefox with a profile': 'mkdir -p /tmp/p; firefox --headless --profile /tmp/p --screenshot /tmp/shot.png "data:text/html,works" >/tmp/out 2>&1',
    chrome: 'google-chrome --headless --disable-gpu --user-data-dir=/tmp/udd --screenshot=/tmp/shot.png "data:text/html,works" >/tmp/out 2>&1' }
  for (const [name, command] of Object.entries(commands)) for (const mode of ['free', 'limited']) for (const made of name.includes('firefox') && mode === 'limited' ? ['.config,.cache', '.config,.cache,Downloads', '.config,.cache,.mozilla'] : ['']) {
    const home = process.env.HOME = fs.mkdtempSync(join(saved, 'diag-home-')), own = fs.mkdtempSync('/tmp/diag-own-')
    for (const folder of made.split(',').filter(Boolean)) fs.mkdirSync(join(home, folder))
    const files = mode === 'limited' ? e.limitFiles([own], process.cwd()) : { args: null }
    const [program, ...args] = e.wrapIsolation(['sh', '-c', 'rm -f /tmp/shot.png; ' + command + '; echo "exit $?, picture: $(ls -la /tmp/shot.png 2>&1)"; tail -n 40 /tmp/out | cut -c1-300'], 40_000, files.args)
    const run = spawnSync(program, args, { cwd: own, encoding: 'utf8', env: { ...e.sandboxEnv(), ...files.env } })
    say(`== ${name}, ${mode}, home has [${made}]: ${run.status}\n${run.stdout}${run.stderr}\nhome after: ${fs.readdirSync(home, { recursive: true }).filter(path => path.split('/').length < 4).sort().slice(0, 40).join(', ')}`)
  }
  process.env.HOME = saved
}
