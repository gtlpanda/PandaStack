// Contract of the vitest adapter for host acceptance: runner discovery, the exact argv, and the JSON report read into
// the reporter events confirm() already judges. Every refusal is fail-closed: no runner, no collected file or no
// parsed per-test result is never read as a pass.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { vitestArgv, vitestConfig, vitestEvents, vitestListArgv, vitestListed, vitestPackage } from '../graphs/dev/skills/dev/host-accept-vitest.mjs'

// Realpath'd: readNoLinks refuses the /var -> /private/var link macOS puts in tmpdir().
const BOX = realpathSync(mkdtempSync(join(tmpdir(), 'host-accept-vitest-')))
process.on('exit', () => rmSync(BOX, { recursive: true, force: true }))
const put = (root, rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
const PKG = (test = 'vitest run') => JSON.stringify({ name: 'p', private: true, scripts: { test } })
const VITEST = (version = '5.1.1') => JSON.stringify({ name: 'vitest', version })
// A repo whose package `pkg` ('' = the repo root) has the given test script and an installed vitest.
function repoWith({ pkg = 'server', script = 'vitest run', version = '5.1.1', install = true } = {}) {
  const repo = mkdtempSync(join(BOX, 'repo-')), dir = join(repo, pkg)
  put(dir, 'package.json', PKG(script))
  if (install) {
    put(dir, 'node_modules/vitest/package.json', VITEST(version))
    put(dir, 'node_modules/vitest/vitest.mjs', "import './dist/cli.js'\n")
  }
  put(dir, 'src/__tests__/a.test.js', "import { it } from 'vitest'\nit('a', () => {})\n")
  return repo
}
const noRunner = { code: 'HOST_ACCEPT_NO_RUNNER', message: /^Host acceptance refused: / }

await test('vitestPackage finds the nearest package.json and its own installed vitest 5', () => {
  const repo = repoWith()
  assert.deepEqual(vitestPackage({ repo, path: 'server/src/__tests__/a.test.js' }),
    { dir: join(repo, 'server'), entry: join(repo, 'server/node_modules/vitest/vitest.mjs'), version: '5.1.1' })
  // The repo root itself can be the package; a nearer package.json wins over an outer one.
  const root = repoWith({ pkg: '' })
  assert.equal(vitestPackage({ repo: root, path: 'src/__tests__/a.test.js' }).dir, root)
  put(root, 'src/package.json', PKG('jest'))
  assert.throws(() => vitestPackage({ repo: root, path: 'src/__tests__/a.test.js' }), noRunner, 'the nearest package.json decides')
  // verify.sh's own rule: the trimmed script is exactly `vitest run`.
  assert.equal(vitestPackage({ repo: repoWith({ script: '  vitest run ' }), path: 'server/src/__tests__/a.test.js' }).version, '5.1.1')
  assert.equal(vitestPackage({ repo: repoWith({ version: '5.0.0-beta.2' }), path: 'server/src/__tests__/a.test.js' }).version, '5.0.0-beta.2')
})

await test('vitestPackage refuses HOST_ACCEPT_NO_RUNNER, naming the file, for every runner it cannot trust', () => {
  const path = 'server/src/__tests__/a.test.js'
  for (const script of ['vitest', 'vitest run --config x.js', 'npm test', 'vitest  run', 'vitest run && rm -rf /', 'jest']) {
    assert.throws(() => vitestPackage({ repo: repoWith({ script }), path }), noRunner, script)
  }
  for (const version of ['4.1.0', '6.0.0', '50.1.0', 'v5.1.1', '', '5']) {
    assert.throws(() => vitestPackage({ repo: repoWith({ version }), path }), noRunner, version)
  }
  // A different package installed under the name vitest (an alias or a fork): its manifest must say it is vitest.
  for (const meta of [{ name: 'vitest-fork', version: '5.1.1' }, { version: '5.1.1' }, { name: '@acme/vitest', version: '5.1.1' },
    { name: ['vitest'], version: '5.1.1' }, { name: 'Vitest', version: '5.1.1' }]) {
    const repo = repoWith()
    writeFileSync(join(repo, 'server/node_modules/vitest/package.json'), JSON.stringify(meta))
    assert.throws(() => vitestPackage({ repo, path }), noRunner, JSON.stringify(meta))
  }
  assert.throws(() => vitestPackage({ repo: repoWith({ install: false }), path }), { ...noRunner, message: /a\.test\.js/ })
  // A link anywhere on the runner's path refuses: node_modules itself (shared checkouts), the vitest dir, its entry.
  for (const link of ['node_modules', 'node_modules/vitest', 'node_modules/vitest/vitest.mjs']) {
    const repo = repoWith(), real = join(repo, 'server', link), other = repoWith()
    rmSync(real, { recursive: true, force: true })
    symlinkSync(join(other, 'server', link), real)
    assert.throws(() => vitestPackage({ repo, path }), noRunner, link)
  }
  // A linked package.json, a missing entry, unparseable JSON, and no package.json up to the repo root.
  const linked = repoWith()
  rmSync(join(linked, 'server/package.json'))
  symlinkSync(join(repoWith(), 'server/package.json'), join(linked, 'server/package.json'))
  assert.throws(() => vitestPackage({ repo: linked, path }), noRunner, 'linked package.json is not read, so no package')
  const noEntry = repoWith()
  rmSync(join(noEntry, 'server/node_modules/vitest/vitest.mjs'))
  assert.throws(() => vitestPackage({ repo: noEntry, path }), noRunner)
  const bad = repoWith()
  writeFileSync(join(bad, 'server/package.json'), '{ not json')
  assert.throws(() => vitestPackage({ repo: bad, path }), noRunner)
  const badVitest = repoWith()
  writeFileSync(join(badVitest, 'server/node_modules/vitest/package.json'), '[]')
  assert.throws(() => vitestPackage({ repo: badVitest, path }), noRunner)
  assert.throws(() => vitestPackage({ repo: repoWith(), path: 'other/a.test.js' }), noRunner, 'no package.json up to the repo')
})

await test('vitestPackage never looks above the repo root', () => {
  const outer = mkdtempSync(join(BOX, 'outer-'))
  put(outer, 'package.json', PKG())
  put(outer, 'node_modules/vitest/package.json', VITEST())
  put(outer, 'node_modules/vitest/vitest.mjs', '\n')
  const repo = join(outer, 'repo')
  put(repo, 'tests/a.test.js', '\n')
  assert.throws(() => vitestPackage({ repo, path: 'tests/a.test.js' }), noRunner)
})

await test('vitestPackage: a nearest package.json it cannot validate refuses; the search never moves past it', () => {
  const path = 'server/src/__tests__/a.test.js'
  // The repo root is a valid vitest package: moving past server/ would run the cited file under the root's configuration.
  const control = repoWith({ pkg: '' })
  assert.equal(vitestPackage({ repo: control, path }).dir, control, 'no server/package.json: the root package owns the file')
  const valid = join(repoWith(), 'server/package.json')
  const cases = [['JSON null', 'null'], ['an array', '[]'], ['a string', '"vitest run"'], ['a number', '42'], ['not JSON', '{'],
    ['empty', ''], ['over 1 MiB', JSON.stringify({ scripts: { test: 'vitest run' }, pad: 'x'.repeat(1048576) })],
    ['a link to a valid manifest', valid], ['a dangling link', join(BOX, 'nowhere.json')], ['a directory', null]]
  for (const [label, content] of cases) {
    const repo = repoWith({ pkg: '' }), manifest = join(repo, 'server/package.json')
    mkdirSync(join(repo, 'server'), { recursive: true })
    if (content === null) mkdirSync(manifest)
    else if (content.startsWith('/')) symlinkSync(content, manifest)
    else writeFileSync(manifest, content)
    assert.throws(() => vitestPackage({ repo, path }), { code: 'HOST_ACCEPT_NO_RUNNER',
      message: /^Host acceptance refused: server\/src\/__tests__\/a\.test\.js: .*server\/package\.json/ }, label)
  }
  // A manifest lstat cannot look at (an error other than ENOENT/ENOTDIR) is not "no package.json": the search refuses
  // there and never reaches the root's runner. A path segment over 255 bytes fails ENAMETOOLONG for every user, root
  // included (a chmod'd directory does not stop root).
  // server/ exists, so the over-long segment, not a missing parent, is what lstat fails on.
  const long = 'server/' + 'x'.repeat(256) + '/a.test.js', named = repoWith({ pkg: '' })
  mkdirSync(join(named, 'server'))
  const manifest = join(named, 'server', 'x'.repeat(256), 'package.json') // the exact path: TMPDIR may hold spaces
  assert.throws(() => vitestPackage({ repo: named, path: long }),
    e => e.code === 'HOST_ACCEPT_NO_RUNNER' && e.message.includes(': ' + manifest + ' cannot be read as a JSON object'))
})

await test('vitestPackage accepts every semver form of major 5 and nothing else', () => {
  const path = 'server/src/__tests__/a.test.js'
  for (const version of ['5.0.0', '5.12.30', '5.0.0-beta.2', '5.1.1+build.7', '5.0.0-beta.2+local.1', '5.1.1-rc-1.x',
    '5.0.0-0', '5.0.0-rc.10', '5.0.0-0a', '5.0.0-01a', '5.1.1+001']) { // build metadata may keep leading zeros
    assert.equal(vitestPackage({ repo: repoWith({ version }), path }).version, version, version)
  }
  for (const version of ['5.1.1+', '5.1.1-', '5.1.1-beta+', '5.1.1+a+b', '5.1.1 ', ' 5.1.1', '5.1', '5.1.1.1', '05.1.1x',
    '5.0.0-01', '5.0.0-beta.01', '5.0.0-00', '5.01.0']) { // a numeric prerelease identifier has no leading zero
    assert.throws(() => vitestPackage({ repo: repoWith({ version }), path }), noRunner, version)
  }
})

await test('vitestPackage refuses malformed input with Invalid host acceptance', () => {
  const repo = repoWith(), invalid = { message: 'Invalid host acceptance' }
  for (const input of [{ repo, path: '../a.test.js' }, { repo, path: '/abs/a.test.js' }, { repo, path: 'a/./b.test.js' },
    { repo, path: '' }, { repo, path: 3 }, { repo: 'relative', path: 'a.test.js' }, { repo: null, path: 'a.test.js' }, {}]) {
    assert.throws(() => vitestPackage(input), invalid, JSON.stringify(input))
  }
})

await test('vitestArgv runs the package vitest on the absolute file, JSON report, no caches, no file parallelism', () => {
  const argv = vitestArgv({ entry: '/r/server/node_modules/vitest/vitest.mjs', abs: '/r/server/-x [id].test.js', dest: '/e/0.json' })
  assert.deepEqual(argv, [process.execPath, '/r/server/node_modules/vitest/vitest.mjs', 'run', '--reporter=json',
    '--outputFile=/e/0.json', '--includeTaskLocation', '--no-file-parallelism', '--no-cache', '--no-fsModuleCache',
    '--configLoader', 'runner', '/r/server/-x [id].test.js'])
  // Never accept an empty run: a file vitest did not collect must surface as not collected.
  assert.ok(!argv.includes('--passWithNoTests'))
  for (const bad of [{ entry: 'rel.mjs', abs: '/a', dest: '/d' }, { entry: '/e', abs: 'a.test.js', dest: '/d' },
    { entry: '/e', abs: '/a', dest: 'd.json' }, {}]) assert.throws(() => vitestArgv(bad), { message: 'Invalid host acceptance' })
})

// A vitest JSON report: the shape vitest 5.1.1 writes (probed), trimmed to the fields read.
const ABS = join(BOX, 'repo/server/src/__tests__/a.test.js')
const A = (status, line, ancestors = 0) => ({ status, location: { line, column: 3 }, ancestorTitles: Array(ancestors).fill('d'), title: 't' })
// The five counts vitest 5.1.1 writes, which reconcile with the rows of a one-file report (probed: 7 rows passed x4,
// skipped x2, todo x1 gave 7/4/0/2/1; one failing row gave 1/0/1/0/0).
const COUNTS = results => {
  const n = s => results.filter(a => a !== null && typeof a === 'object' && (Array.isArray(s) ? s.includes(a.status) : a.status === s)).length
  return { numTotalTests: results.length, numPassedTests: n('passed'), numFailedTests: n('failed'),
    numPendingTests: n(['skipped', 'pending']), numTodoTests: n('todo') }
}
const REPORT = (results, extra = {}) => ({ ...(Array.isArray(results) ? COUNTS(results) : {}), success: true, testResults: [
  { name: ABS, status: 'passed', message: '', assertionResults: results, ...extra }] })
let n = 0
const write = report => {
  const dest = join(BOX, 'report-' + (n++) + '.json')
  writeFileSync(dest, typeof report === 'string' ? report : JSON.stringify(report))
  return dest
}
const ev = (type, line, nesting, skip = false, todo = false) => ({ type, file: ABS, line, nesting, skip, todo })

await test('vitestEvents maps each status to the exact reporter event at the test call line', () => {
  const dest = write(REPORT([A('passed', 2), A('passed', 5, 2), A('skipped', 7, 1), A('pending', 8, 1), A('todo', 9, 1),
    A('failed', 10, 1), A('passed', 11, 1), A('passed', 11, 1)]))
  assert.deepEqual(vitestEvents({ dest, abs: ABS }), { events: [ev('pass', 2, 0), ev('pass', 5, 2), ev('pass', 7, 1, true),
    ev('pass', 8, 1, true), ev('pass', 9, 1, false, true), ev('fail', 10, 1), ev('pass', 11, 1), ev('pass', 11, 1)], error: null })
})

await test('vitestEvents: zero collected files is NOT_COLLECTED; every other unreadable report is NO_RESULT', () => {
  const notCollected = { events: null, error: 'HOST_ACCEPT_NOT_COLLECTED' }, none = { events: null, error: 'HOST_ACCEPT_NO_RESULT' }
  assert.deepEqual(vitestEvents({ dest: write({ testResults: [] }), abs: ABS }), notCollected)
  const other = { name: ABS.replace('a.test.js', 'xa.test.js'), status: 'passed', assertionResults: [A('passed', 2)] }
  for (const [label, report] of [
    ['missing file', null], ['not JSON', '{ "testResults": ['], ['not an object', '[]'], ['no testResults', { success: true }],
    // vitest's file filter is a substring match: a second file is refused, never ignored.
    ['an extra file', { testResults: [REPORT([A('passed', 2)]).testResults[0], other] }],
    ['another file only', { testResults: [other] }],
    ['a relative name', { testResults: [{ ...REPORT([A('passed', 2)]).testResults[0], name: 'src/__tests__/a.test.js' }] }],
    // A file that failed to load (an import or setup error) has no per-test result: escalate, never rework.
    ['no assertions', REPORT([], { status: 'failed', message: "Cannot find module './missing.js'" })],
    ['assertions not an array', REPORT('x')],
    ['an unknown status', REPORT([A('passed', 2), A('flaky', 3)])], ['no location', REPORT([{ ...A('passed', 2), location: undefined }])],
    ['line 0', REPORT([A('passed', 0)])], ['a string line', REPORT([{ ...A('passed', 2), location: { line: '2' } }])],
    ['ancestors not an array', REPORT([{ ...A('passed', 2), ancestorTitles: 'd' }])], ['a null entry', REPORT([null])],
  ]) {
    const dest = report === null ? join(BOX, 'absent.json') : write(report)
    assert.deepEqual(vitestEvents({ dest, abs: ABS }), none, label)
  }
  // Over 16 MiB is not read.
  const huge = REPORT([A('passed', 2)])
  huge.pad = 'x'.repeat(16 * 1048576)
  assert.deepEqual(vitestEvents({ dest: write(huge), abs: ABS }), none, 'over 16 MiB')
  // A linked report is not read.
  const real = write(REPORT([A('passed', 2)])), link = join(BOX, 'link.json')
  symlinkSync(real, link)
  assert.deepEqual(vitestEvents({ dest: link, abs: ABS }), none, 'a linked report')
  assert.equal(vitestEvents({ dest: real, abs: ABS }).error, null, 'the same report read directly')
})

await test('vitestEvents reads every field at its exact type; any other shape anywhere is NO_RESULT, never a pass', () => {
  const none = { events: null, error: 'HOST_ACCEPT_NO_RESULT' }
  const good = A('passed', 2), file = REPORT([good]).testResults[0]
  const shapes = [
    // status: only the five strings vitest writes. A one-element array or a prototype name must not pass as a key.
    ...[['passed'], ['failed'], {}, 1, null, true, 'PASSED', ' passed', 'constructor', '__proto__', 'toString', 'hasOwnProperty']
      .map(status => ['status ' + JSON.stringify(status), REPORT([{ ...good, status }])]),
    ...[2.5, [2], true, null, -1, '2'].map(line => ['line ' + JSON.stringify(line), REPORT([{ ...good, location: { line } }])]),
    ...[[2], 'x', null].map(location => ['location ' + JSON.stringify(location), REPORT([{ ...good, location }])]),
    ...[[1], [null], [['d']], [{}], { length: 0 }].map(a => ['ancestors ' + JSON.stringify(a), REPORT([{ ...good, ancestorTitles: a }])]),
    ['an assertion that is an array', REPORT([[good]])], ['an assertion that is a string', REPORT(['passed'])],
    ['a file that is an array', { testResults: [[file]] }], ['a name inside an array', { testResults: [{ ...file, name: [ABS] }] }],
    ['testResults that only look like an array', { testResults: { length: 1, 0: file } }],
    ['one bad assertion among good ones', REPORT([good, { ...good, status: ['passed'] }, good])],
  ]
  for (const [label, report] of shapes) assert.deepEqual(vitestEvents({ dest: write(report), abs: ABS }), none, label)
  assert.deepEqual(vitestEvents({ dest: write(REPORT([good])), abs: ABS }), { events: [ev('pass', 2, 0)], error: null }, 'control')
})

await test('vitestEvents: the rows must reconcile with the report counts, row for row, or the report is NO_RESULT', () => {
  const none = { events: null, error: 'HOST_ACCEPT_NO_RESULT' }, p = A('passed', 2), q = A('passed', 3)
  const with_ = (rows, counts) => ({ ...REPORT(rows), ...counts })
  const cases = [
    ['a declared test with no row', with_([p], { numTotalTests: 2, numPassedTests: 2 })],
    ['a declared test with no row, total only', with_([p], { numTotalTests: 2 })],
    ['an extra row', with_([p, q], { numTotalTests: 1, numPassedTests: 1 })],
    ['a duplicated row', with_([p, p], { numTotalTests: 1, numPassedTests: 1 })],
    ['a pass counted as a failure', with_([p], { numPassedTests: 0, numFailedTests: 1 })],
    ['a skip not counted', with_([p, A('skipped', 3)], { numPendingTests: 0, numPassedTests: 2 })],
    ['a todo not counted', with_([p, A('todo', 3)], { numTodoTests: 0, numPassedTests: 2 })],
    ...['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests'].flatMap(k => [
      ['no ' + k, (() => { const r = REPORT([p]); delete r[k]; return r })()],
      ...['1', 1.5, -1, null, [1]].map(v => [k + ' ' + JSON.stringify(v), with_([p], { [k]: v })])]),
  ]
  for (const [label, report] of cases) assert.deepEqual(vitestEvents({ dest: write(report), abs: ABS }), none, label)
  // Control: the probed real shape reconciles.
  const real = REPORT([A('passed', 2), A('passed', 5, 2), A('skipped', 7, 1), A('todo', 8, 1), A('passed', 9, 1), A('passed', 9, 1),
    A('skipped', 11, 1)])
  assert.deepEqual([real.numTotalTests, real.numPassedTests, real.numFailedTests, real.numPendingTests, real.numTodoTests], [7, 4, 0, 2, 1])
  assert.equal(vitestEvents({ dest: write(real), abs: ABS }).events.length, 7)
})

await test('vitestEvents compares the report name with the exact absolute path it was given', () => {
  const dest = write(REPORT([A('passed', 2)]))
  assert.equal(vitestEvents({ dest, abs: ABS }).error, null)
  for (const abs of [ABS + ' ', ABS.toUpperCase(), ABS.replace('/server/', '/server//'), 'src/__tests__/a.test.js', null, 3]) {
    assert.equal(vitestEvents({ dest, abs }).error, 'HOST_ACCEPT_NO_RESULT', String(abs))
  }
})

await test('vitestListArgv lists the collected files only, without running one, on the same filter and config flags', () => {
  const argv = vitestListArgv({ entry: '/r/server/node_modules/vitest/vitest.mjs', abs: '/r/server/-x [id].test.js', dest: '/e/0.list.json' })
  assert.deepEqual(argv, [process.execPath, '/r/server/node_modules/vitest/vitest.mjs', 'list', '--filesOnly', '--json=/e/0.list.json',
    '--no-cache', '--no-fsModuleCache', '--configLoader', 'runner', '/r/server/-x [id].test.js'])
  for (const bad of [{ entry: 'rel.mjs', abs: '/a', dest: '/d' }, { entry: '/e', abs: 'a.test.js', dest: '/d' },
    { entry: '/e', abs: '/a', dest: 'd.json' }, {}]) assert.throws(() => vitestListArgv(bad), { message: 'Invalid host acceptance' })
})

await test('vitestListed: the collected set must be exactly the cited file, or the file never runs', () => {
  // Probed with vitest 5.1.1: `list --filesOnly --json=<f> <abs>` writes [{ file }] per collected file, executes no test
  // file, exits 0 with [] when none is collected, and lists every file whose path contains <abs> (a.test.jsx too).
  assert.equal(vitestListed({ dest: write([{ file: ABS }]), abs: ABS }), null)
  assert.equal(vitestListed({ dest: write([{ file: ABS, projectName: 'server' }]), abs: ABS }), null)
  assert.equal(vitestListed({ dest: write([]), abs: ABS }), 'HOST_ACCEPT_NOT_COLLECTED')
  for (const files of [[{ file: ABS }, { file: ABS + 'x' }], [{ file: ABS + '.test.js' }, { file: ABS }], [{ file: ABS }, { file: ABS }],
    [{ file: ABS + 'x' }], [{ file: ABS.slice(1) }]]) {
    assert.equal(vitestListed({ dest: write(files), abs: ABS }), 'HOST_ACCEPT_NOT_EXACT', JSON.stringify(files))
  }
  for (const bad of ['', 'not json', 'null', '{}', '{"file":"' + ABS + '"}', JSON.stringify([ABS]), JSON.stringify([null]),
    JSON.stringify([{ file: 1 }]), JSON.stringify([{ name: ABS }]), JSON.stringify([[{ file: ABS }]])]) {
    assert.equal(vitestListed({ dest: write(bad), abs: ABS }), 'HOST_ACCEPT_NO_RESULT', bad)
  }
  assert.equal(vitestListed({ dest: join(BOX, 'absent.json'), abs: ABS }), 'HOST_ACCEPT_NO_RESULT')
  assert.equal(vitestListed({ dest: write([{ file: ABS }]), abs: 'a.test.js' }), 'HOST_ACCEPT_NO_RESULT')
})

await test('vitestConfig finds the config vitest itself would load: the first of its 12 names in the package dir', () => {
  // vitest 5.1.1 findConfigFile: vitest.config then vite.config, each .ts .mts .cts .js .mjs .cjs, first that exists.
  const dir = realpathSync(mkdtempSync(join(BOX, 'cfg-')))
  assert.equal(vitestConfig({ dir, path: 'a.test.js' }), null)
  put(dir, 'vite.config.js', 'export default {}\n')
  assert.equal(vitestConfig({ dir, path: 'a.test.js' }), join(dir, 'vite.config.js'))
  put(dir, 'vitest.config.cjs', 'module.exports = {}\n')
  assert.equal(vitestConfig({ dir, path: 'a.test.js' }), join(dir, 'vitest.config.cjs'))
  put(dir, 'vitest.config.ts', 'export default {}\n')
  assert.equal(vitestConfig({ dir, path: 'a.test.js' }), join(dir, 'vitest.config.ts'))
  // A dangling link is skipped, as vitest's existsSync skips it; a link or a directory at the name it loads refuses.
  const other = realpathSync(mkdtempSync(join(BOX, 'cfg-')))
  symlinkSync(join(other, 'gone.mjs'), join(other, 'vitest.config.ts'))
  assert.equal(vitestConfig({ dir: other, path: 'a.test.js' }), null)
  put(other, 'real.mjs', 'export default {}\n'); symlinkSync(join(other, 'real.mjs'), join(other, 'vitest.config.mts'))
  assert.throws(() => vitestConfig({ dir: other, path: 'a.test.js' }), { code: 'HOST_ACCEPT_NO_RUNNER', message: /a\.test\.js: .*vitest\.config\.mts is not a regular file/ })
  mkdirSync(join(other, 'vitest.config.cts'))
  assert.throws(() => vitestConfig({ dir: other, path: 'a.test.js' }), noRunner)
  for (const bad of [{ dir: 'rel', path: 'a' }, { dir: '/x', path: '' }, {}]) assert.throws(() => vitestConfig(bad), { message: 'Invalid host acceptance' })
})

if (summary().fail) process.exitCode = 1
