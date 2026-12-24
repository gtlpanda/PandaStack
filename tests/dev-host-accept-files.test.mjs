// Contract of the host acceptance helpers: the shared temp-root predicate and digest from host-verify.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync }
  from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { digest, outsideTempRoots } from '../graphs/dev/skills/dev/host-verify.mjs'
import { candidates } from '../graphs/dev/skills/dev/host-accept.mjs'

const SOURCE = realpathSync(resolve(import.meta.dirname, '..'))
// A project outside the system temp roots, as in tests/dev-native.test.mjs; .gitignore covers the prefix.
const BOX = mkdtempSync(join(SOURCE, '.dev-native-projects-'))
process.on('exit', () => rmSync(BOX, { recursive: true, force: true }))

await test('outsideTempRoots is false inside each system temp root and true for the box and prefix siblings', () => {
  for (const root of ['/tmp', '/private/tmp', realpathSync('/tmp'), realpathSync(tmpdir())]) {
    for (const p of [root, root + '/a']) assert.equal(outsideTempRoots(p), false, p)
  }
  for (const p of [BOX, '/tmpx/a', '/private/tmpx']) assert.equal(outsideTempRoots(p), true, p)
  assert.equal(outsideTempRoots(BOX, '/tmp/a'), false)
})

await test('digest returns the sha256 hex of a string or a buffer', () => {
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  assert.equal(digest('abc'), abc)
  assert.equal(digest(Buffer.from('abc')), abc)
})

// Fixture git: no inherited GIT_* keys, no hooks or fsmonitor, a fixed identity.
const noGitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', env: noGitEnv() })
  assert.equal(r.status, 0, r.stderr)
}
const put = (repo, files) => {
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
}
// A real git top level inside the box: `tracked` committed, then `untracked` written.
function repoWith(tracked, untracked = {}) {
  const repo = mkdtempSync(join(BOX, 'repo-'))
  git(repo, 'init', '-q'); put(repo, tracked); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '--allow-empty', '-m', 't')
  put(repo, untracked)
  return repo
}
const NODE = "import { test } from 'node:test'\ntest('n', () => {})\n"
const HARNESS = "import { test } from '../scripts/workflow-harness.mjs'\nawait test('h', () => {})\n"
const padded = bytes => { const head = "import { test } from 'node:test'\n//"; return head + 'x'.repeat(bytes - head.length) }
const MAIN = repoWith({ 'tests/n.test.mjs': NODE, 'tests/m.test.mjs': NODE + HARNESS, 'tests/gone.test.mjs': NODE,
  'sub/in.test.mjs': NODE, 'tests/dir.test.mjs': NODE, '.gitignore': 'ignored.test.mjs\n' },
{ 'tests/h.test.mjs': HARNESS, 'ignored.test.mjs': NODE, 'tests/big.test.mjs': padded(1048577),
  'tests/mib.test.mjs': padded(1048576), 'tests/x.test.ts': NODE, 'tests/helper.mjs': NODE,
  'tests/plain.test.mjs': 'export const x = 1\n' })
rmSync(join(MAIN, 'tests/gone.test.mjs'))
symlinkSync('tests/n.test.mjs', join(MAIN, 'link.test.mjs'))
cpSync(join(MAIN, 'sub'), join(BOX, 'sub-copy'), { recursive: true })
rmSync(join(MAIN, 'sub'), { recursive: true }); symlinkSync(join(BOX, 'sub-copy'), join(MAIN, 'sub'))
rmSync(join(MAIN, 'tests/dir.test.mjs')); mkdirSync(join(MAIN, 'tests/dir.test.mjs'))
const gitRefused = { message: 'Host acceptance refused', code: 'HOST_ACCEPT_GIT' }
// A script marks that it ran beside itself: "$0" expands once, so a '$' in the checkout path stays literal.
const MARK = '#!/bin/sh\ntouch "$0.ran"\n'

await test('tracked, untracked and mixed test files are served with exact fields in first-citation order, once each', async () => {
  const entry = (path, kind, source) => ({ path, abs: join(MAIN, path), kind, source })
  assert.deepEqual(await candidates({ repo: MAIN,
    paths: ['tests/n.test.mjs', 'tests/h.test.mjs', 'tests/m.test.mjs', 'tests/n.test.mjs'] }),
  [entry('tests/n.test.mjs', 'node', NODE), entry('tests/h.test.mjs', 'harness', HARNESS),
    entry('tests/m.test.mjs', 'mixed', NODE + HARNESS)])
})

await test('unservable cited paths are skipped without a throw', async () => {
  for (const p of ['ignored.test.mjs', '.git/config', 'tests/none.test.mjs', 'tests/gone.test.mjs', 'link.test.mjs',
    'sub/in.test.mjs', 'tests/dir.test.mjs', 'tests/big.test.mjs', 'tests/x.test.ts', 'tests/helper.mjs',
    'tests/plain.test.mjs']) assert.deepEqual(await candidates({ repo: MAIN, paths: [p] }), [], p)
})

await test('a 1 MiB test file is served and an empty paths list returns nothing', async () => {
  const [served, ...rest] = await candidates({ repo: MAIN, paths: ['tests/mib.test.mjs'] })
  assert.deepEqual([served.path, served.kind, served.source, rest], ['tests/mib.test.mjs', 'node', padded(1048576), []])
  assert.deepEqual(await candidates({ repo: MAIN, paths: [] }), [])
})

await test('a repository core.fsmonitor program never runs', async () => {
  const repo = repoWith({ 'tests/n.test.mjs': NODE }), hook = join(BOX, 'fsmonitor.sh'), marker = hook + '.ran'
  writeFileSync(hook, MARK, { mode: 0o755 })
  git(repo, 'config', 'core.fsmonitor', hook)
  spawnSync('git', ['-C', repo, '--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard',
    '--', 'tests/n.test.mjs'], { env: noGitEnv(), stdio: 'ignore' })
  assert.equal(existsSync(marker), true, 'positive control: the fsmonitor program runs without the override')
  rmSync(marker)
  assert.deepEqual((await candidates({ repo, paths: ['tests/n.test.mjs'] })).map(e => e.path), ['tests/n.test.mjs'])
  assert.equal(existsSync(marker), false)
})

await test('a git program inside the repository on PATH never runs', async () => {
  const repo = repoWith({ 'tests/n.test.mjs': NODE }), marker = join(repo, 'bin/git.ran'), saved = process.env.PATH
  put(repo, { 'bin/git': MARK + 'exit 1\n' })
  spawnSync('chmod', ['755', join(repo, 'bin/git')])
  let got
  try {
    process.env.PATH = join(repo, 'bin') + ':' + saved
    got = await candidates({ repo, paths: ['tests/n.test.mjs'] })
  } finally { process.env.PATH = saved }
  assert.deepEqual([got.map(e => e.path), existsSync(marker)], [['tests/n.test.mjs'], false])
})

await test('a test file that grows past 1 MiB after it is listed is not served', async () => {
  const repo = repoWith({ 'tests/g.test.mjs': NODE }), abs = join(repo, 'tests/g.test.mjs'), original = fs.realpathSync
  try { // grow the file between the listing and the read
    fs.realpathSync = (p, ...rest) => { if (p === abs) appendFileSync(abs, '//' + 'x'.repeat(1048576) + '\n'); return original(p, ...rest) }
    syncBuiltinESMExports()
    assert.deepEqual(await candidates({ repo, paths: ['tests/g.test.mjs'] }), [])
  } finally { fs.realpathSync = original; syncBuiltinESMExports() }
})

await test('a partial clone is refused before ls-files, so its configured fetch program never runs', async () => {
  const origin = repoWith({ 'sub/.gitignore': 'ign.test.mjs\n', 'sub/x.test.mjs': NODE, 'top.txt': 'y\n' })
  for (const key of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) git(origin, 'config', key, 'true')
  const clone = join(mkdtempSync(join(BOX, 'partial-')), 'clone'), pack = join(BOX, 'upload-pack.sh'), marker = pack + '.ran'
  git(BOX, 'clone', '-q', '--filter=blob:none', '--sparse', pathToFileURL(origin).href, clone)
  writeFileSync(pack, MARK + 'exec git-upload-pack "$@"\n', { mode: 0o755 })
  git(clone, 'config', 'remote.origin.uploadpack', pack); put(clone, { 'sub/u.test.mjs': NODE })
  await assert.rejects(candidates({ repo: clone, paths: ['sub/u.test.mjs'] }), gitRefused)
  assert.equal(existsSync(marker), false)
  // Positive control: plain ls-files lazily fetches the omitted sub/.gitignore through that program.
  spawnSync('git', ['-C', clone, 'ls-files', '--others', '--exclude-standard', '--', 'sub/u.test.mjs'], { env: noGitEnv(), stdio: 'ignore' })
  assert.equal(existsSync(marker), true)
})

await test('inherited GIT_DIR and GIT_WORK_TREE do not change the result and are restored', async () => {
  const other = repoWith({ 'tests/o.test.mjs': NODE }), paths = ['tests/n.test.mjs', 'tests/h.test.mjs']
  const expected = await candidates({ repo: MAIN, paths })
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE }
  let got
  try {
    process.env.GIT_DIR = join(other, '.git'); process.env.GIT_WORK_TREE = other
    got = await candidates({ repo: MAIN, paths })
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
  assert.equal(expected.length, 2)
  assert.deepEqual(got, expected)
  assert.deepEqual({ GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE }, saved)
})

await test('a directory that is not its own git top level or a failing git refuses with HOST_ACCEPT_GIT', async () => {
  await assert.rejects(candidates({ repo: join(MAIN, 'tests'), paths: [] }), gitRefused)
  await assert.rejects(candidates({ repo: mkdtempSync(join(BOX, 'plain-')), paths: ['a.test.mjs'] }), gitRefused)
  for (const p of ['../outside.test.mjs', '', 'a\0b.test.mjs']) await assert.rejects(candidates({ repo: MAIN, paths: [p] }), gitRefused)
})

await test('more than 20 served files refuse with HOST_ACCEPT_TOO_MANY while 20 are served', async () => {
  const names = Array.from({ length: 21 }, (_, i) => 'tests/t' + String(i + 1).padStart(2, '0') + '.test.mjs')
  const repo = repoWith(Object.fromEntries(names.map(p => [p, NODE])))
  await assert.rejects(candidates({ repo, paths: names }), { message: 'Host acceptance refused', code: 'HOST_ACCEPT_TOO_MANY' })
  assert.equal((await candidates({ repo, paths: names.slice(0, 20) })).length, 20)
  assert.equal((await candidates({ repo, paths: [...names.slice(0, 20), 'tests/none.test.mjs'] })).length, 20)
})

await test('malformed repo or paths refuses with Invalid host acceptance', async () => {
  for (const input of [{ repo: MAIN + '/', paths: [] }, { repo: MAIN, paths: 'tests/n.test.mjs' }, { repo: MAIN, paths: [1] },
    { repo: MAIN }]) await assert.rejects(candidates(input), { message: 'Invalid host acceptance' })
})
if (summary().fail) process.exitCode = 1
