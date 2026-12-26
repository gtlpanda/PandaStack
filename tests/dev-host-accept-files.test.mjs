// Contract of the host acceptance helpers: the shared temp-root predicate and digest from host-verify.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync }
  from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { digest, outsideTempRoots, readNoLinks } from '../graphs/dev/skills/dev/host-verify.mjs'
import { candidates, listFiles } from '../graphs/dev/skills/dev/host-accept.mjs'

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
  'tests/mib.test.mjs': padded(1048576), 'tests/x.test.ts': NODE, 'src/helper.mjs': NODE,
  'tests/plain.test.mjs': 'export const x = 1\n' })
rmSync(join(MAIN, 'tests/gone.test.mjs'))
symlinkSync('tests/n.test.mjs', join(MAIN, 'link.test.mjs'))
cpSync(join(MAIN, 'sub'), join(BOX, 'sub-copy'), { recursive: true })
rmSync(join(MAIN, 'sub'), { recursive: true }); symlinkSync(join(BOX, 'sub-copy'), join(MAIN, 'sub'))
rmSync(join(MAIN, 'tests/dir.test.mjs')); mkdirSync(join(MAIN, 'tests/dir.test.mjs'))
const gitRefused = { message: /^Host acceptance refused/, code: 'HOST_ACCEPT_GIT' }
// A script marks that it ran beside itself: "$0" expands once, so a '$' in the checkout path stays literal.
const MARK = '#!/bin/sh\ntouch "$0.ran"\n'
// git runs a configured program (core.fsmonitor, remote.*.uploadpack) through the shell: quote its path.
const shellQuoted = path => "'" + path.replaceAll("'", "'\\''") + "'"

await test('tracked, untracked and mixed test files are served with exact fields in first-citation order, once each', async () => {
  const entry = (path, kind, source) => ({ path, abs: join(MAIN, path), kind, source })
  assert.deepEqual(await candidates({ repo: MAIN,
    paths: ['tests/n.test.mjs', 'tests/h.test.mjs', 'tests/m.test.mjs', 'tests/n.test.mjs'] }),
  [entry('tests/n.test.mjs', 'node', NODE), entry('tests/h.test.mjs', 'harness', HARNESS),
    entry('tests/m.test.mjs', 'mixed', NODE + HARNESS)])
})

await test('unservable cited paths are skipped without a throw', async () => {
  for (const p of ['ignored.test.mjs', '.git/config', 'tests/none.test.mjs', 'tests/gone.test.mjs', 'link.test.mjs',
    'sub/in.test.mjs', 'tests/dir.test.mjs', 'tests/big.test.mjs', 'tests/x.test.ts', 'src/helper.mjs',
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
  git(repo, 'config', 'core.fsmonitor', shellQuoted(hook))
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

// Mode 000 denies a read only to a process without the permission bypass root keeps: probe it once and skip the
// permission tests where it does not deny.
const NO_DENY = (() => {
  const file = join(mkdtempSync(join(BOX, 'perm-')), 'f')
  writeFileSync(file, 'x'); chmodSync(file, 0)
  try { fs.readFileSync(file); return 'mode 000 does not deny reads for this user' } catch { return false }
})()

// Run fn while act() fires once around discovery's open of abs: just before it, or just after it returns.
async function aroundOpen(abs, when, act, fn) {
  const original = fs.openSync
  let fired = false
  try {
    fs.openSync = (p, ...rest) => {
      const first = p === abs && !fired
      if (first) fired = true
      if (first && when === 'before') act()
      const fd = original(p, ...rest)
      if (first && when === 'after') act()
      return fd
    }
    syncBuiltinESMExports()
    return await fn()
  } finally { fs.openSync = original; syncBuiltinESMExports() }
}

await test('readNoLinks reads a regular file through one handle and refuses a link anywhere in the path', () => {
  const dir = mkdtempSync(join(BOX, 'read-'))
  put(dir, { 'd/f': 'abc' }); symlinkSync(join(dir, 'd'), join(dir, 'ld')); symlinkSync(join(dir, 'd/f'), join(dir, 'lf'))
  assert.deepEqual(readNoLinks(join(dir, 'd/f'), 3), Buffer.from('abc'))
  for (const [p, max] of [['ld/f', 3], ['lf', 3], ['d', 3], ['d/f', 2], ['none', 3], ['d/f/x', 3]]) {
    assert.equal(readNoLinks(join(dir, p), max), null, p)
  }
})

await test('readNoLinks throws when the file cannot be read', { skip: NO_DENY }, () => {
  const file = join(mkdtempSync(join(BOX, 'read-')), 'f')
  writeFileSync(file, 'abc'); chmodSync(file, 0)
  assert.throws(() => readNoLinks(file, 3), { code: 'EACCES' })
})

// A listening Unix socket at path, closed when fn settles. Opening one fails (EOPNOTSUPP on macOS, ENXIO on Linux).
// It binds a short relative name from inside its directory: socket paths are limited to about 104 bytes.
async function withSocket(path, fn) {
  const server = net.createServer(), cwd = process.cwd()
  process.chdir(dirname(path))
  try { await new Promise((ok, fail) => server.once('error', fail).listen(basename(path), ok)) } finally { process.chdir(cwd) }
  try { return await fn() } finally { await new Promise(ok => server.close(ok)) }
}

await test('readNoLinks returns null for a Unix socket, like any other non-regular file', async () => {
  const dir = mkdtempSync(join(BOX, 'sock-'))
  await withSocket(join(dir, 's'), () => assert.equal(readNoLinks(join(dir, 's'), 3), null))
})

await test('a socket at a cited tracked test path is skipped and the other cited file is served', async () => {
  const repo = repoWith({ 'tests/n.test.mjs': NODE, 'tests/s.test.mjs': NODE })
  rmSync(join(repo, 'tests/s.test.mjs'))
  await withSocket(join(repo, 'tests/s.test.mjs'), async () => {
    const got = await candidates({ repo, paths: ['tests/s.test.mjs', 'tests/n.test.mjs'] })
    assert.deepEqual(got.map(e => e.path), ['tests/n.test.mjs'])
  })
})

await test('a test file that grows past 1 MiB after it is opened is not served', async () => {
  const repo = repoWith({ 'tests/g.test.mjs': NODE }), abs = join(repo, 'tests/g.test.mjs')
  const grow = () => appendFileSync(abs, '//' + 'x'.repeat(1048576) + '\n')
  assert.deepEqual(await aroundOpen(abs, 'after', grow, () => candidates({ repo, paths: ['tests/g.test.mjs'] })), [])
})

await test('a parent directory swapped for a symlink just before the open is not served', async () => {
  const repo = repoWith({ 'tests/s.test.mjs': NODE }), abs = join(repo, 'tests/s.test.mjs'), other = mkdtempSync(join(BOX, 'other-'))
  put(other, { 's.test.mjs': NODE + '// replacement\n' })
  const swap = () => { renameSync(join(repo, 'tests'), join(repo, 'tests-orig')); symlinkSync(other, join(repo, 'tests')) }
  assert.deepEqual(await aroundOpen(abs, 'before', swap, () => candidates({ repo, paths: ['tests/s.test.mjs'] })), [])
  rmSync(join(repo, 'tests')); renameSync(join(repo, 'tests-orig'), join(repo, 'tests'))
  assert.deepEqual((await candidates({ repo, paths: ['tests/s.test.mjs'] })).map(e => e.source), [NODE], 'control: restored')
})

await test('a cited test file the host cannot read voids discovery with HOST_ACCEPT_READ', { skip: NO_DENY }, async () => {
  const repo = repoWith({ 'tests/a.test.mjs': NODE, 'tests/r.test.mjs': NODE })
  chmodSync(join(repo, 'tests/r.test.mjs'), 0)
  await assert.rejects(candidates({ repo, paths: ['tests/a.test.mjs', 'tests/r.test.mjs'] }),
    { message: 'Host acceptance refused: tests/r.test.mjs: EACCES', code: 'HOST_ACCEPT_READ' })
})

await test('an ignore file git cannot read refuses with HOST_ACCEPT_GIT', { skip: NO_DENY }, async () => {
  const repo = repoWith({ 'sub/.gitignore': 'x.test.mjs\n' }, { 'sub/x.test.mjs': NODE })
  chmodSync(join(repo, 'sub/.gitignore'), 0)
  const plain = spawnSync('git', ['-C', repo, 'ls-files', '--others', '--exclude-standard', '--', 'sub/x.test.mjs'],
    { env: noGitEnv(), encoding: 'utf8' })
  assert.deepEqual([plain.status, plain.stdout, /unable to access/.test(plain.stderr)], [0, 'sub/x.test.mjs\n', true], 'control')
  await assert.rejects(candidates({ repo, paths: ['sub/x.test.mjs'] }),
    { code: 'HOST_ACCEPT_GIT', message: "Host acceptance refused: warning: unable to access 'sub/.gitignore': Permission denied" })
})

await test('git stderr that is not a read failure, such as a notice from user config, does not refuse', async () => {
  const repo = repoWith({ 'tests/n.test.mjs': NODE }), bin = mkdtempSync(join(BOX, 'bin-')), saved = process.env.PATH
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "warning: a notice from user config" >&2\nexec ' + JSON.stringify(real) + ' "$@"\n',
    { mode: 0o755 })
  let got
  try {
    process.env.PATH = bin + ':' + saved
    got = await candidates({ repo, paths: ['tests/n.test.mjs'] })
  } finally { process.env.PATH = saved }
  assert.deepEqual(got.map(e => e.path), ['tests/n.test.mjs'])
})

await test('a partial clone is refused before ls-files, so its configured fetch program never runs', async () => {
  const origin = repoWith({ 'sub/.gitignore': 'ign.test.mjs\n', 'sub/x.test.mjs': NODE, 'top.txt': 'y\n' })
  for (const key of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) git(origin, 'config', key, 'true')
  const clone = join(mkdtempSync(join(BOX, 'partial-')), 'clone'), pack = join(BOX, 'upload-pack.sh'), marker = pack + '.ran'
  git(BOX, 'clone', '-q', '--filter=blob:none', '--sparse', pathToFileURL(origin).href, clone)
  writeFileSync(pack, MARK + 'exec git-upload-pack "$@"\n', { mode: 0o755 })
  git(clone, 'config', 'remote.origin.uploadpack', shellQuoted(pack)); put(clone, { 'sub/u.test.mjs': NODE })
  await assert.rejects(candidates({ repo: clone, paths: ['sub/u.test.mjs'] }), gitRefused)
  await assert.rejects(listFiles({ repo: clone, paths: ['sub/u.test.mjs'] }), gitRefused)
  assert.equal(existsSync(marker), false)
  // Positive control: plain ls-files lazily fetches the omitted sub/.gitignore through that program.
  spawnSync('git', ['-C', clone, 'ls-files', '--others', '--exclude-standard', '--', 'sub/u.test.mjs'], { env: noGitEnv(), stdio: 'ignore' })
  assert.equal(existsSync(marker), true)
})

await test('listFiles returns exactly the given names git tracks or sees untracked and unignored, by exact bytes', async () => {
  const repo = repoWith({ 'src/routes/[id].test.mjs': NODE, 'tests/a b.mjs': NODE, '.gitignore': 'ign*\n', 'pkg/lib.js/x.test.mjs': NODE },
    { 'tests/ü.mjs': NODE, "tests/it's.mjs": NODE, 'ignored.test.mjs': NODE, 'ign/x.test.mjs': NODE })
  const asked = ['src/routes/[id].test.mjs', 'tests/a b.mjs', 'tests/ü.mjs', "tests/it's.mjs", 'ignored.test.mjs', 'ign/x.test.mjs',
    'tests/missing.mjs', 'pkg/lib.js', 'src/routes/[id].test.mjs', '*.mjs', 'tests/a?b.mjs']
  // Literal names only: a directory, a glob or a wildcard never expands to the files it would match.
  assert.deepEqual(await listFiles({ repo, paths: asked }), ['src/routes/[id].test.mjs', 'tests/a b.mjs', 'tests/ü.mjs', "tests/it's.mjs"])
  assert.deepEqual(await listFiles({ repo, paths: [] }), [])
  await assert.rejects(listFiles({ repo: join(repo, 'src'), paths: ['a.mjs'] }), gitRefused)
  await assert.rejects(listFiles({ repo: 'relative', paths: [] }))
  await assert.rejects(listFiles({ repo, paths: 'tests/a b.mjs' }), /Invalid host acceptance/)
})

await test('discovery never asks git for an unbounded listing: a 17 MiB whole-repo answer cannot refuse it', async () => {
  // A git on PATH that floods any ls-files call naming no path, as a repo with ~150k files would.
  const repo = repoWith({ 'tests/n.test.mjs': NODE, '.gitignore': 'x\n', 'sub/.gitignore': 'y\n' }, { 'tests/u.test.mjs': NODE })
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), bin = mkdtempSync(join(BOX, 'flood-'))
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" ls-files "*) case " $* " in *" -- "*) ;; *) /usr/bin/head -c 17825792 /dev/zero | /usr/bin/tr '\\0' a; exit 0;; esac;; esac
exec ${JSON.stringify(real)} "$@"
`, { mode: 0o755 })
  const saved = process.env.PATH
  try {
    process.env.PATH = bin + ':' + saved
    assert.deepEqual(await listFiles({ repo, paths: ['tests/n.test.mjs', 'tests/u.test.mjs'] }), ['tests/n.test.mjs', 'tests/u.test.mjs'])
    assert.deepEqual((await candidates({ repo, paths: ['tests/n.test.mjs'] })).map(e => e.path), ['tests/n.test.mjs'])
  } finally { process.env.PATH = saved }
})

await test('listFiles asks about names past the argument-size limit in batches and still finds each listed one', async () => {
  const repo = repoWith({ 'tests/n.test.mjs': NODE }, { 'tests/u.test.mjs': NODE })
  // 400 names of ~4 KB each is ~1.6 MB, past macOS ARG_MAX (1 MiB) for a single git call.
  const long = Array.from({ length: 400 }, (_, i) => Array.from({ length: 20 }, () => 'd' + i + 'x'.repeat(190)).join('/') + '/a.mjs')
  assert.deepEqual(await listFiles({ repo, paths: [...long.slice(0, 200), 'tests/u.test.mjs', ...long.slice(200), 'tests/n.test.mjs'] }),
    ['tests/u.test.mjs', 'tests/n.test.mjs'])
})

await test('a blobless clone with every ignore file present is read, and its fetch program never runs', async () => {
  const origin = repoWith({ 'sub/.gitignore': 'ign.test.mjs\n', 'sub/x.test.mjs': NODE, 'top.txt': 'y\n' })
  for (const key of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) git(origin, 'config', key, 'true')
  const clone = join(mkdtempSync(join(BOX, 'blobless-')), 'clone'), pack = join(BOX, 'upload-pack-full.sh'), marker = pack + '.ran'
  git(BOX, 'clone', '-q', '--filter=blob:none', pathToFileURL(origin).href, clone)
  writeFileSync(pack, MARK + 'exec git-upload-pack "$@"\n', { mode: 0o755 })
  git(clone, 'config', 'remote.origin.uploadpack', shellQuoted(pack)); put(clone, { 'sub/u.test.mjs': NODE, 'sub/ign.test.mjs': NODE })
  assert.deepEqual(await listFiles({ repo: clone, paths: ['sub/u.test.mjs', 'sub/ign.test.mjs'] }), ['sub/u.test.mjs'])
  assert.deepEqual((await candidates({ repo: clone, paths: ['sub/u.test.mjs'] })).map(e => e.path), ['sub/u.test.mjs'])
  assert.equal(existsSync(marker), false)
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

await test('a vitest file is served with its own package runner; no runner refuses NO_RUNNER; with node:test it is a node file', async () => {
  const VITEST = "import { it } from 'vitest'\nit('v', () => {})\n"
  const runner = { 'server/node_modules/vitest/package.json': '{"name":"vitest","version":"5.1.1"}',
    'server/node_modules/vitest/vitest.mjs': '\n' }
  const repo = repoWith({ '.gitignore': 'node_modules\n', 'server/package.json': '{"scripts":{"test":"vitest run"}}',
    'server/src/__tests__/a.test.js': VITEST, 'server/src/__tests__/both.test.js': VITEST + NODE, 'tests/n.test.mjs': NODE }, runner)
  const served = await candidates({ repo, paths: ['server/src/__tests__/a.test.js', 'server/src/__tests__/both.test.js', 'tests/n.test.mjs'] })
  assert.deepEqual(served, [
    { path: 'server/src/__tests__/a.test.js', abs: join(repo, 'server/src/__tests__/a.test.js'), kind: 'vitest', source: VITEST,
      vitest: { dir: join(repo, 'server'), entry: join(repo, 'server/node_modules/vitest/vitest.mjs') } },
    { path: 'server/src/__tests__/both.test.js', abs: join(repo, 'server/src/__tests__/both.test.js'), kind: 'node', source: VITEST + NODE },
    { path: 'tests/n.test.mjs', abs: join(repo, 'tests/n.test.mjs'), kind: 'node', source: NODE }])
  // No install: the whole discovery refuses, naming the file, so the person knows to install dependencies.
  const bare = repoWith({ 'server/package.json': '{"scripts":{"test":"vitest run"}}', 'server/src/__tests__/a.test.js': VITEST })
  await assert.rejects(candidates({ repo: bare, paths: ['server/src/__tests__/a.test.js'] }),
    { code: 'HOST_ACCEPT_NO_RUNNER', message: /server\/src\/__tests__\/a\.test\.js/ })
  // A node_modules linked to another checkout's (the shared-install layout) refuses the same way.
  const shared = repoWith({ 'server/package.json': '{"scripts":{"test":"vitest run"}}', 'server/src/__tests__/a.test.js': VITEST })
  symlinkSync(join(repo, 'server/node_modules'), join(shared, 'server/node_modules'))
  await assert.rejects(candidates({ repo: shared, paths: ['server/src/__tests__/a.test.js'] }), { code: 'HOST_ACCEPT_NO_RUNNER' })
})

await test('the vitest config vitest would load must be listed by git: an ignored one refuses before anything runs', async () => {
  const VITEST = "import { it } from 'vitest'\nit('v', () => {})\n", cited = ['server/src/a.test.js']
  const base = { '.gitignore': 'node_modules\nserver/*.local.*\nserver/vite.config.*\n', 'server/package.json': '{"scripts":{"test":"vitest run"}}',
    'server/src/a.test.js': VITEST }
  const runner = { 'server/node_modules/vitest/package.json': '{"name":"vitest","version":"5.1.1"}', 'server/node_modules/vitest/vitest.mjs': '\n' }
  const CONFIG = 'export default {}\n'
  // Tracked, or untracked and not ignored (a person sees it in git status): served.
  for (const [tracked, untracked] of [[{ 'server/vitest.config.mjs': CONFIG }, runner], [{}, { ...runner, 'server/vitest.config.ts': CONFIG }], [{}, runner]]) {
    const repo = repoWith({ ...base, ...tracked }, untracked)
    assert.deepEqual((await candidates({ repo, paths: cited })).map(s => s.path), cited)
  }
  // Ignored: vitest would run it in the list and the run, and no person ever sees it. It is the first name vitest
  // finds (vite.config.js) even with a tracked one later in vitest's order (vite.config.mjs is not reached).
  for (const files of [{ 'server/vite.config.js': CONFIG }, { 'server/vite.config.js': CONFIG, 'server/x.local.mjs': CONFIG }]) {
    const repo = repoWith(base, { ...runner, ...files })
    await assert.rejects(candidates({ repo, paths: cited }),
      { code: 'HOST_ACCEPT_NO_RUNNER', message: /server\/src\/a\.test\.js: server\/vite\.config\.js is not listed by git/ })
  }
  // A link at the name vitest loads refuses, wherever it points.
  const linked = repoWith(base, runner)
  symlinkSync(join(linked, 'server/package.json'), join(linked, 'server/vitest.config.js'))
  await assert.rejects(candidates({ repo: linked, paths: cited }), { code: 'HOST_ACCEPT_NO_RUNNER', message: /is not a regular file/ })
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
