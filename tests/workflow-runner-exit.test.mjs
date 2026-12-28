// workflow-runner-exit.test.mjs — every way of running workflow tests ends with one rule: a failed
// test, a child that exits non-zero or is killed, or a file that cannot load is a non-zero exit.
// Each case builds a fixture repository holding copies of the runner scripts and one test file.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { REPO, test } from '../scripts/workflow-harness.mjs'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'

const COPIED = ['scripts/test-workflow.mjs', 'scripts/workflow-pool.mjs', 'scripts/workflow-file-runner.mjs',
  'scripts/workflow-harness.mjs', 'graphs/autobuild/tool/lib/shard.mjs']
const HARNESS = "import { test } from '../scripts/workflow-harness.mjs'\n"
const NODE_TEST = "import test from 'node:test'\n"
// name -> source of tests/<name>.test.mjs. Every failing one must fail every path.
const FAILING = {
  'node-test-fails': `${NODE_TEST}test('fails', () => { throw new Error('boom') })\n`,
  'harness-fails': `${HARNESS}await test('fails', () => { throw new Error('boom') })\n`,
  'load-fails': `${HARNESS}throw new Error('cannot load')\n`,
  'exits-1-after-passing': `${HARNESS}await test('passes', () => {})\nprocess.exitCode = 1\n`,
}
const PASSING = {
  'node-test-passes': `${NODE_TEST}test('passes', () => {})\n`,
  'harness-passes': `${HARNESS}await test('passes', () => {})\n`,
}

// What each fixture prints first: its presence shows the child ran that file, not something else. The fixture
// prints it itself, so no reporter a caller picks (NODE_OPTIONS=--test-reporter=dot drops passing test names)
// decides whether a probe counts (r2 F3).
const markerOf = name => `fixture ${name} ran`

// r1 F3: a setup that fails part way removes the directory it made.
function fixture(name, source, parent = realpathSync(tmpdir())) {
  const root = mkdtempSync(join(parent, 'runner-exit-'))
  try {
    for (const f of COPIED) { mkdirSync(join(root, f, '..'), { recursive: true }); copyFileSync(join(REPO, f), join(root, f)) }
    mkdirSync(join(root, 'tests'))
    writeFileSync(join(root, 'tests', `${name}.test.mjs`), `console.log(${JSON.stringify(markerOf(name))})\n${source}`)
    return root
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error }
}

// r1 F1: spawnSync's result r, only when the child really ran to an exit code and printed marker; else throws.
// A spawn error, a signal or a timeout gives a null status, which must never count as an exit code.
function childRan(r, marker) {
  if (r.error || r.signal || !Number.isInteger(r.status)) {
    throw new Error(`the child did not run: ${r.error?.code ?? r.error?.message ?? r.signal ?? `status ${r.status}`}`)
  }
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  if (!out.includes(marker)) throw new Error(`the child exited ${r.status} but never showed "${marker}":\n${out}`)
  return r
}

// The runner over the fixture, as test-workflow.sh runs it, with its own settings only.
function runner(root, jobs, name) {
  const env = { ...process.env, PANDASTACK_TEST_JOBS: String(jobs) }
  delete env.AUTOBUILD_SHARD
  const r = childRan(spawnSync(process.execPath, [join(root, 'scripts', 'test-workflow.mjs')], { cwd: root, env, encoding: 'utf8', timeout: 120_000 }), markerOf(name))
  const line = /^TEST-WORKFLOW: (\d+) passed, (\d+) failed/m.exec(r.stdout)
  return { status: r.status, failed: line ? Number(line[2]) : null, out: `${r.stdout}${r.stderr}` }
}

for (const jobs of [1, 2]) {
  for (const [name, source] of Object.entries(FAILING)) {
    await test(`PANDASTACK_TEST_JOBS=${jobs}: ${name} exits non-zero and is counted as failed`, () => {
      const root = fixture(name, source)
      try {
        const r = runner(root, jobs, name)
        assert.notEqual(r.status, 0, r.out)
        assert.ok(r.failed > 0, r.out)
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
  }
  for (const [name, source] of Object.entries(PASSING)) {
    await test(`PANDASTACK_TEST_JOBS=${jobs}: ${name} exits zero with nothing failed`, () => {
      const root = fixture(name, source)
      try {
        const r = runner(root, jobs, name)
        assert.deepEqual([r.status, r.failed], [0, 0], r.out)
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
  }
}

// A file run by hand, at its real path and through a symlinked directory. A dual-mode file picks the
// harness when argv[1] (the link) differs from import.meta.url (the resolved path).
const DUAL = "import nodeTest from 'node:test'\nimport { pathToFileURL } from 'node:url'\n" +
  "import { test as workflowTest } from '../scripts/workflow-harness.mjs'\n" +
  "const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest\n"
const BY_HAND = { ...FAILING, 'dual-mode-fails': `${DUAL}await test('fails', () => { throw new Error('boom') })\n` }
const BY_HAND_PASSING = { ...PASSING, 'dual-mode-passes': `${DUAL}await test('passes', () => {})\n` }
function byHand(root, name) {
  symlinkSync(root, `${root}-link`)
  try {
    return ['', '-link'].map(at => childRan(spawnSync(process.execPath, [join(`${root}${at}`, 'tests', `${name}.test.mjs`)], { encoding: 'utf8', timeout: 60_000 }), markerOf(name)).status)
  } finally { rmSync(`${root}-link`, { force: true }) }
}
for (const [cases, expectFail] of [[BY_HAND, true], [BY_HAND_PASSING, false]]) {
  for (const [name, source] of Object.entries(cases)) {
    await test(`run by hand at its real path and through a symlink: ${name} exits ${expectFail ? 'non-zero' : 'zero'}`, () => {
      const root = fixture(name, source)
      try {
        const [real, linked] = byHand(root, name)
        // childRan made both integers: a launch that failed can no longer read as non-zero.
        if (expectFail) assert.ok(real !== 0 && linked !== 0, `real ${real}, through a symlink ${linked}`)
        else assert.deepEqual([real, linked], [0, 0])
      } finally { rmSync(root, { recursive: true, force: true }) }
    })
  }
}

// ---------- r1 F1, F3: a child that never ran is never evidence; a failed setup leaves nothing ----------
await test('r1 F1: a child that did not run fails the check: spawn error, signal or timeout, whatever its status reads', () => {
  for (const [why, r] of [
    ['spawn error', spawnSync(join(REPO, 'no-such-program'), [])],
    ['killed by a signal', spawnSync(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")'])],
    ['timed out', spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 100 })],
  ]) assert.throws(() => childRan(r, 'x'), /did not run/, why)
  // Ran, but not our test: its output lacks the fixture's own marker.
  assert.throws(() => childRan(spawnSync(process.execPath, ['-e', 'process.exit(1)'], { encoding: 'utf8' }), 'boom'), /never showed/)
  assert.equal(childRan(spawnSync(process.execPath, ['-e', 'console.log("boom"); process.exit(1)'], { encoding: 'utf8' }), 'boom').status, 1)
})
// What act(parent) leaves behind of fixtures made under parent.
// r2 F1: only in a parent of its own, so another run sharing TMPDIR is never counted.
function fixturesLeftBy(act) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'runner-exit-own-'))
  try {
    act(parent)
    return readdirSync(parent)
  } finally { rmSync(parent, { recursive: true, force: true }) }
}
await test('r1 F3: a fixture whose setup fails removes what it made', () => {
  assert.deepEqual(fixturesLeftBy(parent => assert.throws(() => fixture('no-such-dir/x', 'x', parent))), [], 'no partial fixture is left behind')
})
// r2 F1: another workflow run sharing TMPDIR makes its own fixtures meanwhile; they are not this run's leak.
await test('r2 F1: the cleanup check counts only its own fixtures, never another run\'s made meanwhile', () => {
  const others = []
  try {
    const left = fixturesLeftBy(parent => {
      assert.throws(() => fixture('no-such-dir/x', 'x', parent))
      others.push(mkdtempSync(join(realpathSync(tmpdir()), 'runner-exit-'))) // another run's fixture, still in use
    })
    assert.deepEqual(left, [])
  } finally { for (const d of others) rmSync(d, { recursive: true, force: true }) }
})

// r1 F2: a spawn the system refuses (EMFILE, ENFILE) is a failed file in the report, never a crash of the pool.
// Measured on Node 25.9 under `ulimit -n 64`: the child has no pid and no stdio at all, and emits error later.
await test('r1 F2: a child the system cannot spawn is one failed file; the run goes on, reports, and removes its state', async () => {
  const own = mkdtempSync(join(realpathSync(tmpdir()), 'runner-exit-spawn-'))
  const realSpawn = childProcess.spawn, realTmp = process.env.TMPDIR
  // Only the child for /refused.test.mjs is refused; the pool picks its own order.
  childProcess.spawn = (...args) => {
    if (!args[1]?.includes('/refused.test.mjs')) return realSpawn(...args)
    const refused = new EventEmitter()
    for (const k of ['pid', 'stdout', 'stderr', 'stdio']) refused[k] = undefined
    setImmediate(() => refused.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })))
    return refused
  }
  syncBuiltinESMExports()
  process.env.TMPDIR = own
  try {
    const passing = fixture('harness-passes', PASSING['harness-passes'])
    try {
      let text = ''
      const files = ['/refused.test.mjs', join(passing, 'tests', 'harness-passes.test.mjs')]
      // The fixture's own copy of the pool, so its runner and the passing file share one harness.
      const { runPool } = await import(pathToFileURL(join(passing, 'scripts', 'workflow-pool.mjs')).href)
      const r = await runPool(files, { jobs: 1, cwd: passing, write: t => { text += t } })
      assert.deepEqual([r.fail, r.pass], [1, 1], `${JSON.stringify({ fail: r.fail, pass: r.pass, skipped: r.skipped })}\n${text}`)
      assert.match(text, /EMFILE/, 'the report names the refusal')
      assert.deepEqual(readdirSync(own).filter(n => n.startsWith('workflow-tests-state-')), [], 'no state directory is left behind')
    } finally { rmSync(passing, { recursive: true, force: true }) }
  } finally {
    childProcess.spawn = realSpawn; syncBuiltinESMExports()
    if (realTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = realTmp
    rmSync(own, { recursive: true, force: true })
  }
})

// The runner's own report reaches a pipe whole, however much the files print: process.exit() used to drop what
// was still queued for the pipe (measured: 1,029,066 bytes to a file, 65,611 through a pipe, no TEST-WORKFLOW
// line and no FAIL line, though the exit code was right). /verify reads the runner through a pipe.
const LOUD = `${HARNESS}for (let i = 0; i < 20000; i++) console.log('line ' + i + ' ' + 'x'.repeat(40))\nawait test('fails at the end', () => { throw new Error('boom') })\n`
for (const jobs of [1, 2]) {
  await test(`PANDASTACK_TEST_JOBS=${jobs}: a file that prints a megabyte and then fails is reported whole through a pipe`, () => {
    const root = fixture('loud-fails', LOUD)
    try {
      const r = runner(root, jobs, 'loud-fails')
      assert.notEqual(r.status, 0)
      assert.match(r.out, /^ {2}FAIL fails at the end$/m, `the failing test's line reached the pipe (${r.out.length} bytes)`)
      assert.match(r.out, /^TEST-WORKFLOW: \d+ passed, 1 failed/m, 'the summary reached the pipe')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

// ---------- r2 F2-F4 ----------
// r2 F3: the reporter a caller picks in NODE_OPTIONS must not decide whether a probe counts. The dot reporter prints
// no names of passing tests.
await test('r2 F3: the probes hold under NODE_OPTIONS=--test-reporter=dot', () => {
  const was = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = `${was ?? ''} --test-reporter=dot`.trim()
  try {
    for (const [name, source, passes] of [['node-test-passes', PASSING['node-test-passes'], true], ['node-test-fails', FAILING['node-test-fails'], false]]) {
      const root = fixture(name, source)
      try {
        const r = runner(root, 1, name)
        assert.equal(r.status === 0, passes, `${name}: ${r.out}`)
        assert.deepEqual(byHand(root, name).map(status => status === 0), [passes, passes], name)
      } finally { rmSync(root, { recursive: true, force: true }) }
    }
  } finally { if (was === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = was }
})

// r2 F2: a run whose setup fails still ends with the summary line, as a failure. Here the pool cannot make a
// state directory because TMPDIR cannot be written.
for (const jobs of [1, 2]) {
  await test(`r2 F2: PANDASTACK_TEST_JOBS=${jobs}: an unwritable TMPDIR is a failed run with a summary, not a crash`, () => {
    const root = fixture('harness-passes', PASSING['harness-passes'])
    const locked = mkdtempSync(join(realpathSync(tmpdir()), 'runner-exit-ro-'))
    chmodSync(locked, 0o500)
    try {
      const env = { ...process.env, PANDASTACK_TEST_JOBS: String(jobs), TMPDIR: locked }
      delete env.AUTOBUILD_SHARD
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'test-workflow.mjs')], { cwd: root, env, encoding: 'utf8', timeout: 120_000 })
      assert.ok(!r.error && !r.signal && Number.isInteger(r.status), `the runner did not run: ${r.error?.code ?? r.signal}`)
      const out = `${r.stdout}${r.stderr}`
      assert.notEqual(r.status, 0, out)
      assert.match(r.stdout, /^TEST-WORKFLOW: \d+ passed, [1-9]\d* failed/m, `the summary line: ${out}`)
      assert.match(out, /EACCES|permission denied/i, 'the report says why')
    } finally {
      chmodSync(locked, 0o700)
      rmSync(locked, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true })
    }
  })
}

