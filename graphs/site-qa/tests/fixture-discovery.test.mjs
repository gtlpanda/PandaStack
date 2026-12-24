import test from 'node:test'
import assert from 'node:assert/strict'
import cp, { execFileSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { withFixtureDiscovery } from '../optional/site-qa/fixture-discovery.mjs'
const base = 'export default (_request, response) => response.writeHead(200).end()'
const regression = "export default (_request, response) => response.writeHead(404, { 'Content-Type': 'text/html' }).end('<!doctype html><p>Not found</p>')"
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
test('hands off both measured revisions with local dependencies until the consumer settles', async t => {
  const { root, parent } = workspace(t), nodeModules = install(root), token = {}
  for (const [mode, line] of [['healthy', base], ['regression', regression]]) {
    assert.equal(await withFixtureDiscovery({ mode, nodeModules }, async ({ repo, head, mergeBase, sources, diff, headCwd, baseCwd }) => {
      const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: dirname(repo) } })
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
test('rejects checkout temp parents before allocation, including through an alias', async t => {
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

test('rejects invalid inputs and cleans up on setup failure or consumer rejection', async t => {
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
