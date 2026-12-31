import { spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { git } from '../../../build/skills/build-app/driver/proc.mjs'
import { sandboxEnv, wrapIsolation as huntIsolation } from '../../../hunt/skills/bughunt/evidence.mjs'
import { changedFiles } from '../../../hunt/skills/bughunt/intake.mjs'
import { baseLine, confirmFixtureRegression, headLine } from './fixture-finding.mjs'
import { runIsolatedDiscovery } from './fixture-evidence.mjs'
const manifest = '{"private":true,"type":"module"}\n'
// Only ends a Git that hangs. A slow one must not fail the fixture.
const gitTimeoutMs = 30_000
const inside = (parent, path) => path.startsWith(parent + sep)
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const requireDriftFree = condition => { if (!condition) throw Error('Fixture Git drift') }
function linkPlaywright(nodeModules, cwds) {
  try {
    const install = realpathSync(nodeModules), pins = readJson(new URL('./package-lock.json', import.meta.url)).packages
    const packages = ['playwright', 'playwright-core'].map(name => {
      const dir = join(install, name), pin = pins['node_modules/' + name].version
      if (realpathSync(dir) !== dir || !pin || readJson(join(dir, 'package.json')).version !== pin) throw Error()
      return { name, dir }
    })
    const checkedEntry = (require, request, dir) => {
      const entry = realpathSync(require.resolve(request))
      if (!inside(dir, entry) || !statSync(entry).isFile()) throw Error()
      return entry
    }
    for (const cwd of cwds) {
      symlinkSync(install, join(cwd, 'node_modules'), 'dir')
      const require = createRequire(join(cwd, 'help.mjs'))
      const [playwright] = packages.map(({ name, dir }) => checkedEntry(require, './node_modules/' + name + '/', dir))
      checkedEntry(createRequire(playwright), 'playwright-core', packages[1].dir)
    }
  } catch { throw Error('Fixture Playwright install does not match the kit lock') }
}
export async function withFixtureDiscovery(options, consume) {
  const { mode, nodeModules = fileURLToPath(new URL('./node_modules', import.meta.url)) } = options ?? {}
  if (!['healthy', 'regression'].includes(mode) || typeof consume !== 'function' ||
      typeof nodeModules !== 'string' || !isAbsolute(nodeModules) || nodeModules.includes('\0')) throw TypeError('Invalid fixture discovery options')
  const parent = realpathSync(tmpdir()), checkout = realpathSync(new URL('../../../../', import.meta.url))
  if (parent === checkout || inside(checkout, parent)) throw Error('Fixture temp root must be outside the checkout')
  const root = mkdtempSync(join(parent, 'site-qa-fixture-'))
  try {
    chmodSync(root, 0o700)
    const [repo, headCwd, baseCwd] = ['repo', 'head', 'base'].map(dir => join(root, dir))
    for (const cwd of [repo, headCwd, baseCwd]) mkdirSync(cwd)
    const env = { ...sandboxEnv({ PATH: process.env.PATH, HOME: root, TMPDIR: root }),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Site QA Fixture', GIT_COMMITTER_NAME: 'Site QA Fixture',
      GIT_AUTHOR_EMAIL: 'site-qa@example.invalid', GIT_COMMITTER_EMAIL: 'site-qa@example.invalid' }
    const call = (...args) => {
      const result = git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
        '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { env, timeoutMs: gitTimeoutMs })
      if (!result.ok) throw Error('Fixture Git failed')
      return result.stdout
    }
    call('init', '-q', '--template=')
    for (const [file, bytes] of [['package.json', manifest], ['help.mjs', baseLine + '\n']]) writeFileSync(join(repo, file), bytes)
    call('add', '--', 'help.mjs', 'package.json')
    call('commit', '-qm', 'Base fixture')
    const base = call('rev-parse', 'HEAD').trim(), regression = mode === 'regression'
    if (regression) {
      writeFileSync(join(repo, 'help.mjs'), headLine + '\n')
      call('add', '--', 'help.mjs')
    }
    call('commit', '-qm', 'Head fixture', ...(regression ? [] : ['--allow-empty']))
    const head = call('rev-parse', 'HEAD').trim(), mergeBase = call('merge-base', base, head).trim()
    requireDriftFree(mergeBase === base && call('rev-list', '--parents', 'HEAD') === head + ' ' + base + '\n' + base + '\n' &&
      call('rev-list', '--count', 'HEAD') === '2\n' && call('status', '--porcelain', '--untracked-files=all') === '')
    const materialize = (sha, cwd, line) => {
      requireDriftFree(call('ls-tree', '--format=%(objectmode) %(objecttype) %(path)', sha) === '100644 blob help.mjs\n100644 blob package.json\n')
      const source = call('cat-file', 'blob', sha + ':help.mjs'), pkg = call('cat-file', 'blob', sha + ':package.json')
      requireDriftFree(source === line + '\n' && pkg === manifest)
      writeFileSync(join(cwd, 'help.mjs'), source)
      writeFileSync(join(cwd, 'package.json'), pkg)
      return source
    }
    const sources = { head: materialize(head, headCwd, regression ? headLine : baseLine), mergeBase: materialize(base, baseCwd, baseLine) }
    let measured
    // The shared diff reader uses default Git options. Scope its environment to the synchronous read.
    const originalEnv = { ...process.env }, replaceEnv = next => {
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, next)
    }
    try { replaceEnv(env); measured = changedFiles(repo, mergeBase, head) }
    catch { throw Error('Fixture Git failed') }
    finally { replaceEnv(originalEnv) }
    requireDriftFree(!measured.skipped.length && isDeepStrictEqual(measured.files, regression ? [
      { path: 'help.mjs', status: 'M', added: 1, deleted: 1, hunks: [[1, 1]], addedLines: [[1, headLine]],
        removedLines: [[1, baseLine]], isTest: false, isCode: true }
    ] : []))
    linkPlaywright(nodeModules, [repo, headCwd, baseCwd])
    return await consume({ repo, head, mergeBase, sources, diff: { head, mergeBase, ...measured }, headCwd, baseCwd })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const outputLimit = 16 * 1024
const fixtureUrl = name => JSON.stringify(new URL(name, import.meta.url).href)
const sampleProgram = `import { probeFixture } from ${fixtureUrl('./fixture-browser.mjs')}
import { loadFixture } from ${fixtureUrl('./fixture-loader.mjs')}
process.stdout.write(JSON.stringify(await probeFixture(process.argv[1], loadFixture)) + '\\n')`

function invokeSample(spawn, [command, ...args], cwd, env, signal) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    let failed = false, running = true, killRequested = false, stderrBytes = 0, stdoutBytes = 0
    const output = []
    function cancel() {
      failed = true
      if (!running || killRequested) return
      killRequested = true
      try { child.kill('SIGKILL') } catch { /* Still wait for close. */ }
    }
    child.on('error', () => { failed = true })
    child.once('exit', () => { running = false })
    child.once('close', (status, exitSignal) => {
      running = false
      signal.removeEventListener('abort', cancel)
      resolve(!failed && status === 0 && exitSignal === null && stderrBytes === 0
        ? { ok: true, status, error: null, stdout: Buffer.concat(output, stdoutBytes).toString('utf8') }
        : { ok: false })
    })
    child.stdout.on('error', cancel).on('data', chunk => {
      if (failed || !chunk.length) return
      stdoutBytes += chunk.length
      if (stdoutBytes > outputLimit) cancel()
      else output.push(chunk)
    })
    child.stderr.on('error', cancel).on('data', chunk => {
      if (failed) return
      stderrBytes += chunk.length
      if (stderrBytes > outputLimit) cancel()
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}

function parseSample(stdout) {
  try {
    const { helpStatus } = JSON.parse(stdout)
    const sample = { ready: true, path: '/help', homeStatus: 200, helpStatus }
    if ((helpStatus === 200 || helpStatus === 404) && stdout === JSON.stringify(sample) + '\n') return sample
  } catch { /* All invalid records share the same error. */ }
  throw Error('Fixture discovery evidence rejected')
}

export async function withFixtureSamples(options, consume, dependencies) {
  const { mode, nodeModules, executablePath, skeptic } = options ?? {}
  const { wrapIsolation, spawn, setTimeout: arm = setTimeout, clearTimeout: clear = clearTimeout } = dependencies ?? {}
  if (!['healthy', 'regression'].includes(mode) || typeof consume !== 'function' ||
      typeof executablePath !== 'string' || !isAbsolute(executablePath) || executablePath.includes('\0') ||
      ((mode === 'regression' || 'skeptic' in Object(options)) && typeof skeptic !== 'function') ||
      (('wrapIsolation' in Object(dependencies) || 'spawn' in Object(dependencies)) &&
        (typeof wrapIsolation !== 'function' || typeof spawn !== 'function'))) {
    throw TypeError('Invalid fixture sampling options')
  }

  const argv = [process.execPath, '--unhandled-rejections=strict', '--input-type=module', '--eval', sampleProgram, '--', executablePath]
  return withFixtureDiscovery({ mode, nodeModules }, async ({ repo, head, mergeBase, sources, diff, headCwd, baseCwd }) => {
    const samples = []
    for (const [i, cwd] of [headCwd, headCwd, baseCwd, baseCwd].entries()) {
      const root = join(dirname(repo), 'sample-' + (i + 1)), HOME = join(root, 'home'), TMPDIR = join(root, 'tmp')
      try {
        for (const dir of [root, HOME, TMPDIR]) {
          mkdirSync(dir, { mode: 0o700 })
          chmodSync(dir, 0o700)
        }
      } catch { throw Error('Fixture sample setup failed') }
      const controller = new AbortController()
      const stdout = await runIsolatedDiscovery({ argv, baseEnv: { PATH: process.env.PATH ?? '', HOME, TMPDIR, LANG: 'C' }, timeoutMs: 25_000 }, {
        wrapIsolation: wrapIsolation ?? huntIsolation,
        invoke: (wrapped, { env }) => invokeSample(spawn ?? nodeSpawn, wrapped, cwd, env, controller.signal),
        deadline: async (ms, operation) => {
          const timer = arm(() => controller.abort(), ms)
          try { return await operation() }
          finally { clear(timer) }
        }
      })
      samples.push(parseSample(stdout))
    }
    const headSamples = samples.slice(0, 2), baseSamples = samples.slice(2)
    const ledger = mode === 'regression' ? await confirmFixtureRegression({ head, mergeBase, sources, diff, headSamples, baseSamples }, skeptic) : null
    if (mode === 'regression' ? !ledger : samples.some(sample => sample.helpStatus !== 200)) {
      throw Error('Fixture discovery evidence rejected')
    }
    return await consume({ repo, head, mergeBase, headSamples, baseSamples, fixtureId: 'site-qa-fixture',
      assertion: { method: 'GET', path: '/help', expectedStatus: 200 }, ledger })
  })
}
