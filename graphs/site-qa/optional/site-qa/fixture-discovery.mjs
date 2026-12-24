import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { git } from '../../../build/skills/build-app/driver/proc.mjs'
import { sandboxEnv } from '../../../hunt/skills/bughunt/evidence.mjs'
import { changedFiles } from '../../../hunt/skills/bughunt/intake.mjs'
import { baseLine, headLine } from './fixture-finding.mjs'
const manifest = '{"private":true,"type":"module"}\n'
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
        '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { env, timeoutMs: 5000 })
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
