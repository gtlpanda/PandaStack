// A run can use the repo's installed packages, but what it writes in node_modules stays in its own export.
import assert from 'node:assert/strict'
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const run = (command, args, options) => {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}
const listing = root => readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => join(entry.parentPath, entry.name))
  .sort().map(path => [path.slice(root.length + 1), statSync(path).isFile() ? readFileSync(path, 'utf8') : null, statSync(path).mtimeMs])

// Leaves the kinds of files that tools leave in node_modules, and changes the package manager's record.
const writesCaches = `import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
{
  const caches = ['.vite', '.vitest-cache', '.vite-temp', '.cache', 'made-here']
  assert.deepEqual(readdirSync('node_modules').filter(name => caches.includes(name)), [], 'a cache of the repo is linked')
  for (const name of caches) { mkdirSync('node_modules/' + name); writeFileSync('node_modules/' + name + '/run', 'by the run') }
  assert.equal(readFileSync('node_modules/.modules.yaml', 'utf8'), 'the record')
  writeFileSync('node_modules/.modules.yaml', 'by the run')
}
`
// Whether a test finds the package `outer` next to it.
const packages = expected => `import assert from 'node:assert/strict'\nimport { existsSync } from 'node:fs'\nassert.equal(existsSync(new URL('../node_modules/outer', import.meta.url)), ${expected})\n`
const fails = id => `import { sum } from '../sum.mjs'\nassert.equal(sum(2, 2), 4, 'BUGHUNT-${id} sum subtracts')\n`

function fixture(work, prepare = () => {}) {
  const root = mkdtempSync(join(process.env.FIXTURE_CASE ? '/mnt' : tmpdir(), 'private-node-modules-'))
  try {
    const repo = join(root, 'repo'), app = join(repo, 'app')
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(repo, '.gitignore'), 'node_modules\n')
    put(join(repo, 'autobuild.json'), '{"runners":{"node":{"command":"node"}}}')
    put(join(repo, 'features.json'), '{"features":[{"id":"A1","testKind":"node"}]}')
    put(join(repo, 'accept/a1.test.mjs'), `${writesCaches}import outer from 'outer'\nassert.equal(outer, 4)\n`)
    put(join(repo, 'package.json'), '{"type":"module","scripts":{"test":"node suite.test.mjs"}}')
    put(join(repo, 'suite.test.mjs'), "console.log('no packages needed')\n")
    put(join(app, 'package.json'), '{"devDependencies":{"vitest":"1.0.0"}}')
    for (const dir of [repo, app]) put(join(dir, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    prepare(repo)
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    for (const dir of [repo, app]) put(join(dir, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')

    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
    const evidence = (...args) => spawnSync(process.execPath, [join(skill, 'evidence.mjs'), ...args], { encoding: 'utf8' }).stdout.trim()
    const reproduce = (id, file, text) => {
      put(join(state, 'repro', id, 'repro.json'), JSON.stringify({ test_file: file }))
      put(join(state, 'repro', id, 'files', file), text + fails(id))
      const out = evidence('repro', state, id)
      assert.equal(out.split('\n').at(-1), `EVIDENCE: REPRODUCED ${id}`, out)
    }
    work({ repo, app, state, git, evidence, reproduce })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function install(repo, app) {
  const packageOf = (dir, name, code) => {
    put(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js' }))
    put(join(dir, 'node_modules', name, 'index.js'), code)
  }
  const script = (dir, name, target, code) => {
    put(join(dir, 'node_modules', target), code)
    chmodSync(join(dir, 'node_modules', target), 0o755)
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
    symlinkSync('../' + target, join(dir, 'node_modules/.bin', name))
  }
  packageOf(repo, 'inner', 'export default 4\n')
  packageOf(repo, 'outer', "export { default } from 'inner'\n")
  packageOf(repo, '@scope/tool', 'export default 5\n')
  packageOf(app, 'own', 'export default 6\n')
  // Hidden folders that hold packages: generated code, and pnpm's store with a script that names its path there.
  put(join(repo, 'node_modules/.prisma/client/index.js'), "module.exports = 'generated'\n")
  put(join(repo, 'node_modules/.pnpm/deep/cli.mjs'), "console.log('deep')\n")
  put(join(repo, 'node_modules/.bin/deep'), '#!/bin/sh\nexec node "$(dirname "$0")/../.pnpm/deep/cli.mjs"\n')
  chmodSync(join(repo, 'node_modules/.bin/deep'), 0o755)
  script(app, 'vitest', 'vitest/cli.mjs', `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
process.exit(spawnSync(process.execPath, ['--test', process.argv[3]], { stdio: 'inherit' }).status)
`)
  for (const dir of [repo, app]) {
    put(join(dir, 'node_modules/.vite/old'), 'the user\'s cache')
    put(join(dir, 'node_modules/.modules.yaml'), 'the record')
  }
}

// Of the temporary folder a run sees only the repo, so there every link out of the repo leads nowhere. These cases run in
// this file again, in a namespace of its own, with the fixture in a folder outside the shared ones.
const OUTSIDE = {
  'a link that a commit holds does not choose the packages of a run, a link of the user does': () => fixture(({ repo, app, state, git, evidence, reproduce }) => {
  const root = dirname(repo), elsewhere = join(root, 'elsewhere'), own = join(repo, 'node_modules')
  put(join(elsewhere, 'node_modules/outer/index.js'), 'export default 4\n')
  const commit = (path, target) => {
    rmSync(path, { recursive: true, force: true })
    symlinkSync(target, path)
    git('add', '-f', path); git('commit', '-qm', 'a link')
  }
  // The checkout is at another commit than the hunt, so only the links of the checkout can lead to these packages.
  git('checkout', '-q', '-b', 'links')
  commit(own, join(elsewhere, 'node_modules'))
  reproduce('F1', 'tests/f1.test.mjs', packages(false))
  commit(app, elsewhere)
  reproduce('F2', 'app/f2/f2.test.mjs', packages(false))

  // The suite of a repair links packages on its own.
  const { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
  git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'feature')
  put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
  assert.match(evidence('fix', state, 'F1'), /^FIX: PASS F1$/m)

  // A link of the user, as in a worktree that uses the packages of the main checkout.
  git('checkout', '-q', 'feature')
  symlinkSync('../elsewhere/node_modules', own)
  reproduce('F3', 'tests/f3.test.mjs', packages(true))
  // It leads on through a link that a commit in the other checkout holds.
  rmSync(own)
  const other = join(root, 'other')
  git('worktree', 'add', '-q', other, 'links')
  symlinkSync(join(other, 'node_modules'), own)
  reproduce('F4', 'tests/f4.test.mjs', packages(false))
  // A link that another repo tracks is no commit of this one.
  const dotfiles = join(root, 'dotfiles')
  mkdirSync(dotfiles)
  symlinkSync(elsewhere, join(dotfiles, 'code'))
  for (const args of [['init', '-q'], ['add', '.']]) run('git', ['-C', dotfiles, ...args])
  rmSync(own)
  symlinkSync(join(dotfiles, 'code/node_modules'), own)
  reproduce('F5', 'tests/f5.test.mjs', packages(true))
  // A link in a submodule came with a commit too.
  const library = join(root, 'library')
  put(join(library, 'readme'), 'a library')
  symlinkSync(join(elsewhere, 'node_modules'), join(library, 'packages'))
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'library']]) run('git', ['-C', library, ...args])
  git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'library')
  rmSync(own)
  symlinkSync('library/packages', own)
  reproduce('F6', 'tests/f6.test.mjs', packages(false))
  // Where Git cannot say whether a link is tracked, it is not followed.
  symlinkSync(join(elsewhere, 'node_modules'), join(other, 'mine'))
  rmSync(own)
  symlinkSync(join(other, 'mine'), own)
  reproduce('F7', 'tests/f7.test.mjs', packages(true))
  writeFileSync(run('git', ['-C', other, 'rev-parse', '--path-format=absolute', '--git-path', 'index']), 'broken')
  reproduce('F8', 'tests/f8.test.mjs', packages(false))
}, repo => {
  put(join(repo, 'app/package.json'), '{"type":"module"}')
  put(join(repo, 'suite.test.mjs'), "import { existsSync } from 'node:fs'\nif (existsSync('node_modules/outer')) process.exitCode = 1\n")
}),
  'a folder in a commit that looks like a Git repo is not asked about the links in it': () => fixture(({ repo, app, git, reproduce }) => {
  // Git would use it, with the settings in it, which can run commands. This one would say that it tracks no link.
  const elsewhere = join(dirname(repo), 'elsewhere'), bare = join(dirname(repo), 'bare')
  put(join(elsewhere, 'node_modules/outer/index.js'), '')
  run('git', ['init', '-q', '--bare', bare])
  cpSync(bare, app, { recursive: true })
  symlinkSync(join(elsewhere, 'node_modules'), join(app, 'node_modules'))
  run('git', ['-C', app, 'config', 'core.bare', 'false'])
  run('git', ['-C', app, 'config', 'core.worktree', '.'])
  assert.equal(run('git', ['-C', app, 'ls-files', '--', 'node_modules']), '')
  git('checkout', '-q', '-b', 'folder'); git('add', '-f', '.'); git('commit', '-qm', 'a folder like a repo')
  reproduce('F1', 'app/f1/f1.test.mjs', packages(false))
}, repo => put(join(repo, 'app/package.json'), '{"type":"module"}'))
}
if (process.env.FIXTURE_CASE) { OUTSIDE[process.env.FIXTURE_CASE](); process.exit() }
for (const name of Object.keys(OUTSIDE)) await test(name, { skip: NO_ISOLATION }, () => {
  const setup = 'mount -n -t tmpfs tmpfs /mnt && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"'
  run('unshare', ['-cm', '--keep-caps', 'sh', '-c', setup, 'sh', process.execPath, import.meta.filename], { env: { ...process.env, FIXTURE_CASE: name } })
})

await test('runs use the installed packages and write nothing into the repo\'s node_modules', { skip: NO_ISOLATION }, () => fixture(({ repo, app, state, git, evidence, reproduce }) => {
  install(repo, app)
  const installed = () => [repo, app].map(dir => listing(join(dir, 'node_modules')))
  const before = installed()
  reproduce('F1', 'tests/f1.test.mjs', `${writesCaches}
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import outer from 'outer'
import tool from '@scope/tool'
assert.deepEqual([outer, tool, createRequire(import.meta.url)('.prisma/client')], [4, 5, 'generated'])
assert.equal(execFileSync('node_modules/.bin/deep', { encoding: 'utf8' }), 'deep\\n')
`)
  assert.deepEqual(installed(), before, 'at the root')
  reproduce('F2', 'app/tests/f2.test.mjs', `${writesCaches}import own from 'own'\nimport outer from 'outer'\nassert.deepEqual([own, outer], [6, 4])\n`)
  assert.deepEqual(installed(), before, 'in a package')

  const intake = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), flip = { id: 'A1', test: 'accept/a1.test.mjs' }
  writeFileSync(join(state, 'intake.json'), JSON.stringify({ ...intake, acceptance: { file: 'features.json', flips: [flip] } }))
  writeLedger(join(state, 'ledger.json'), { ...emptyLedger(intake.key), acceptance: [{ ...flip, verdict: null, reason: null }] })
  assert.match(evidence('recheck', state), /^RECHECK ACCEPTANCE A1: PASS /m)
  assert.deepEqual(installed(), before, 'an acceptance test')
}))

await test('a node_modules that cannot be read as a folder has no packages, and stops no run', { skip: NO_ISOLATION }, () => fixture(({ repo, state, git, evidence, reproduce }) => {
  const path = join(repo, 'node_modules')
  const withoutPackages = `import assert from 'node:assert/strict'\nimport { existsSync } from 'node:fs'\nassert.equal(existsSync('node_modules'), false)\n`
  const kinds = {
    F1: () => writeFileSync(path, ''),
    F2: () => symlinkSync('node_modules', path),
    F3: () => symlinkSync('missing', path),
    F4: () => mkdirSync(path, { mode: 0 }),
  }
  try {
    for (const [id, make] of Object.entries(kinds)) {
      rmSync(path, { recursive: true, force: true })
      make()
      reproduce(id, `tests/${id.toLowerCase()}.test.mjs`, withoutPackages)
    }
    // The suite of a repair links packages on its own.
    const { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
    git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
    put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    assert.match(evidence('fix', state, 'F1'), /^FIX: PASS F1$/m)
  } finally {
    // The folder without permissions cannot be removed as it is.
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) chmodSync(path, 0o755)
  }
}))

const NO_PNPM = NO_ISOLATION || (spawnSync('pnpm', ['--version']).status !== 0 && 'pnpm is not installed')
for (const [name, script, folder] of [
  ['an install that pnpm starts before the suite does not change the repo\'s packages', 'node suite.test.mjs'],
  ['a suite that installs and removes packages itself changes only its own folder', 'pnpm install --offline && pnpm remove lib && node suite.test.mjs'],
  ['a suite can install a package that is a folder, which pnpm copies again at every install', 'pnpm install --offline && node suite.test.mjs', true],
]) await test(name, { skip: NO_PNPM }, () => fixture(({ repo, state, git, evidence, reproduce }) => {
  const before = listing(join(repo, 'node_modules'))
  reproduce('F1', 'tests/f1.test.mjs', "import assert from 'node:assert/strict'\n")
  const { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
  git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
  put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
  assert.match(evidence('fix', state, 'F1'), /^FIX: PASS F1$/m)
  assert.deepEqual(listing(join(repo, 'node_modules')), before)
}, repo => {
  // Packed, as a registry package is, or a folder.
  put(join(repo, 'lib/package.json'), '{"name":"lib","version":"1.0.0"}')
  run('pnpm', ['pack', '--pack-destination', repo], { cwd: join(repo, 'lib') })
  put(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: script }, dependencies: { lib: folder ? 'file:./lib' : 'file:./lib-1.0.0.tgz' } }))
  run('pnpm', ['install', '--offline', '--config.verify-deps-before-run=false'], { cwd: repo })
}))
