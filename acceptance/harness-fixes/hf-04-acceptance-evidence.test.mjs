// HF-04 frozen acceptance: evidence.mjs recheck runs each ledger.acceptance
// test at the head in the existing sandbox and records PASS / FAIL / ERROR
// (spec/contracts/harness-fixes-hf-04.md).
//
// What runs where:
// - The pure classifier and argv builder are asserted on every platform.
// - The no-isolation path is asserted on every platform: on macOS isolation()
//   is false by itself; on Linux the probe is faked to fail.
// - The wiring cases fake a successful probe and the one sandboxed spawn
//   (cp.spawnSync of `unshare`, with syncBuiltinESMExports, as
//   acceptance/harness/support.mjs does) so the verdict logic is reached on
//   macOS too. Each uses a fresh evidence.mjs instance (isolation() memoizes).
// - Only the genuinely sandboxed real run skips, keyed to the product's own
//   probe, isolation().pidns, never to process.platform.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const EVIDENCE = join(ROOT, 'graphs/hunt/skills/bughunt/evidence.mjs')
const FINDINGS = join(ROOT, 'core/skills/findings/findings.mjs')
// Imported before any fake: retention.mjs fixes OWNED_CAPTURE from the real
// platform at import, and these instances are the ones the fresh copies share.
const real = await import(pathToFileURL(EVIDENCE).href)
const { readLedger, disposition } = await import(pathToFileURL(FINDINGS).href)
const TMP = fs.realpathSync(tmpdir())
const ISOLATION_REASON = 'Required non-root execution isolation is unavailable'
const REAL_ISOLATION = typeof real.isolation === 'function' && real.isolation().pidns === true
// The faked-isolation cases keep the real uid: evidence ownership checks compare
// file owners with process.getuid(). As root, isolation() refuses by design and
// no fake can stand in for a non-root uid, so only there do those cases skip.
const FAKED = process.getuid?.() === 0 ? 'running as root: isolation() refuses uid 0, and faking another uid breaks the evidence ownership checks' : false

// ---------- the fixture repository (shared, read-only) ----------
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'hf04', GIT_AUTHOR_EMAIL: 'hf04@invalid', GIT_COMMITTER_NAME: 'hf04', GIT_COMMITTER_EMAIL: 'hf04@invalid' }
const git = (cwd, ...args) => {
  const r = cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: GIT_ENV })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (path, text) => { fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, text) }
const FEATURE = (id, testKind = 'node', passes = false) => ({ id, title: id, description: id, dependencies: [], test: `acceptance/${id.toLowerCase()}.test.mjs`, testKind, passes })
const FEATURES = passes => ({ features: [FEATURE('HF-A', 'node', passes), FEATURE('HF-B', 'node', passes), FEATURE('HF-K', 'chained', passes), FEATURE('HF-M', 'unknown', passes)] })
const PASSING = "import test from 'node:test'\ntest('passes', () => {})\n"
const FAILING = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fails', () => { assert.fail('HF-B is not built') })\n"

const repo = fs.mkdtempSync(join(TMP, 'hf04-repo-'))
process.on('exit', () => fs.rmSync(repo, { recursive: true, force: true }))
git(repo, 'init', '-q', '-b', 'main')
put(join(repo, 'autobuild.json'), JSON.stringify({ featuresFile: 'features-x.json', runners: { node: { group: 'node', command: 'node --test' }, chained: { command: 'node --test && echo done' } } }, null, 2))
put(join(repo, 'features-x.json'), JSON.stringify(FEATURES(false), null, 2))
for (const id of ['hf-a', 'hf-k', 'hf-m']) put(join(repo, `acceptance/${id}.test.mjs`), PASSING)
put(join(repo, 'acceptance/hf-b.test.mjs'), FAILING)
put(join(repo, 'src/app.js'), 'export const value = 1\n')
git(repo, 'add', '-A')
git(repo, 'commit', '-qm', 'base')
const MERGE_BASE = git(repo, 'rev-parse', 'HEAD')
git(repo, 'checkout', '-q', '-b', 'feature')
put(join(repo, 'features-x.json'), JSON.stringify(FEATURES(true), null, 2))
put(join(repo, 'src/app.js'), 'export const value = 2\n')
git(repo, 'add', '-A')
git(repo, 'commit', '-qm', 'build and flip')
const HEAD = git(repo, 'rev-parse', 'HEAD')

const FLIP = id => ({ id, test: `acceptance/${id.toLowerCase()}.test.mjs` })
const ENTRY = id => ({ ...FLIP(id), verdict: null, reason: null })
// A state dir as /bughunt leaves it after `findings.mjs save`: intake.json with
// the flips, and a done ledger whose acceptance verdicts are still null.
function state(t, { flips = ['HF-A', 'HF-B', 'HF-K', 'HF-M'].map(FLIP), entries = ['HF-A'].map(ENTRY) } = {}) {
  const dir = fs.mkdtempSync(join(TMP, 'hf04-state-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = { kind: 'branch', label: 'branch feature', base: 'main', baseSha: MERGE_BASE, head: HEAD, mergeBase: MERGE_BASE, dirty: false }
  fs.writeFileSync(join(dir, 'intake.json'), JSON.stringify({
    version: 1, key: 'hf04', at: 't', repo, tree: null, stateDir: dir, target,
    files: [
      { path: 'features-x.json', status: 'M', added: 4, deleted: 4, isTest: false, isCode: true, hunks: [[1, 40]] },
      { path: 'src/app.js', status: 'M', added: 1, deleted: 1, isTest: false, isCode: true, hunks: [[1, 1]] },
    ],
    lenses: { routed: ['logic'], reasons: {} }, signals: {}, untrusted: { description: '' },
    acceptance: { file: 'features-x.json', flips },
  }, null, 2))
  fs.writeFileSync(join(dir, 'ledger.json'), JSON.stringify({
    version: 1, key: 'hf04', target, findings: [], coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1 }],
    routing: null, status: 'done', reason: 'done', runs: [], acceptance: entries,
  }, null, 2))
  return dir
}
const acceptanceOf = dir => readLedger(join(dir, 'ledger.json'), 'hf04').acceptance
const byId = (dir, id) => (acceptanceOf(dir) || []).find(e => e.id === id)

// ---------- fakes ----------
// One sandboxed spawn per acceptance run: write its output where the caller
// asked (an fd, as the reproduction arms do), answer the capture relay's
// receipt when the argv carries --receipt, and return the scripted status.
const exits = (status, text = '', { receipt = true } = {}) => (args, opts) => {
  const fd = Array.isArray(opts.stdio) && typeof opts.stdio[1] === 'number' ? opts.stdio[1] : null
  if (fd !== null) fs.writeSync(fd, text)
  const i = args.indexOf('--receipt')
  if (receipt && i >= 0) fs.writeFileSync(args[i + 1], JSON.stringify({ schemaVersion: 1, exitCode: status, bytes: Buffer.byteLength(text), complete: true }), { flag: 'wx', mode: 0o600 })
  return { pid: 0, status, signal: null, output: [], stdout: fd === null ? text : null, stderr: fd === null ? '' : null }
}
const timesOut = () => () => ({ pid: 0, status: null, signal: 'SIGKILL', output: [], stdout: null, stderr: null, error: Object.assign(new Error('spawnSync unshare ETIMEDOUT'), { code: 'ETIMEDOUT' }) })

let instance = 0
// Runs body(evidenceModule, calls) with `isolated` deciding what the isolation
// probe proves, and `outcomes` (test path -> spawn result) answering each
// sandboxed run. Every builtin is restored afterwards.
async function withSandbox({ isolated, outcomes = {} }, body) {
  const calls = []
  const saved = { spawnSync: cp.spawnSync, readlinkSync: fs.readlinkSync, platform: Object.getOwnPropertyDescriptor(process, 'platform'), token: process.env.HF04_PROBE_MARKER }
  const runOf = args => Object.keys(outcomes).find(t => args.some(a => a === t || a.endsWith(`/${t}`)))
  cp.spawnSync = (cmd, args = [], opts = {}) => {
    if (cmd !== 'unshare') return saved.spawnSync(cmd, args, opts)
    const t = runOf(args)
    if (t === undefined) {
      calls.push({ probe: true, args })
      return { pid: 0, status: isolated ? 0 : 1, signal: null, output: [], stdout: '', stderr: '' }
    }
    calls.push({ test: t, args, opts })
    return outcomes[t](args, opts)
  }
  if (isolated) {
    Object.defineProperty(process, 'platform', { ...saved.platform, value: 'linux' })
    fs.readlinkSync = (path, ...rest) => (String(path).startsWith('/proc/self/ns/') ? `${String(path).slice(14)}:[4026531836]` : saved.readlinkSync(path, ...rest))
  }
  process.env.HF04_PROBE_MARKER = 'must-not-reach-the-test'
  syncBuiltinESMExports()
  try {
    const mod = await import(`${pathToFileURL(EVIDENCE).href}?hf04=${++instance}`)
    return await body(mod, calls)
  } finally {
    cp.spawnSync = saved.spawnSync
    fs.readlinkSync = saved.readlinkSync
    Object.defineProperty(process, 'platform', saved.platform)
    if (saved.token === undefined) delete process.env.HF04_PROBE_MARKER
    else process.env.HF04_PROBE_MARKER = saved.token
    syncBuiltinESMExports()
  }
}
const recheckIn = (mod, dir) => mod.recheck(dir, { timeoutMs: 5000 })

// ===================== pure: the classifier =====================
test('acceptanceVerdictOf: only a completed run that exits 0 is PASS; a non-zero exit is FAIL, never PASS', () => {
  assert.equal(typeof real.acceptanceVerdictOf, 'function', 'evidence.mjs exports acceptanceVerdictOf')
  const v = real.acceptanceVerdictOf
  assert.deepEqual(v({ exit: 0, timedOut: false, error: null }), ['PASS', 'the acceptance test passes at the head'])
  assert.deepEqual(v({ exit: 1, timedOut: false, error: null }), ['FAIL', 'the acceptance test fails at the head (exit 1)'])
  assert.deepEqual(v({ exit: 2, timedOut: false, error: null, tail: 'ok 1 - all good\n# fail 0\nVERIFY: PASS' }), ['FAIL', 'the acceptance test fails at the head (exit 2)'])
  assert.deepEqual(v({ exit: 0, timedOut: false, error: 'Evidence capture did not complete' }), ['ERROR', 'the acceptance test could not run at the head: Evidence capture did not complete'])
  assert.deepEqual(v({ exit: 0, timedOut: true, error: null }), ['ERROR', 'the acceptance test timed out at the head'])
  assert.deepEqual(v({ exit: null, timedOut: true, error: null }), ['ERROR', 'the acceptance test timed out at the head'])
  assert.deepEqual(v({ exit: null, timedOut: false, error: null }), ['ERROR', 'the acceptance test could not run at the head: no exit status'])
  for (const bad of [null, undefined, 'PASS', 0, []]) assert.deepEqual(v(bad), ['ERROR', 'the acceptance test could not run at the head: no run'], JSON.stringify(bad))
})
test('acceptanceVerdictOf: across every combination, PASS appears exactly when exit === 0 with no error and no timeout', () => {
  const v = real.acceptanceVerdictOf
  assert.equal(typeof v, 'function', 'evidence.mjs exports acceptanceVerdictOf')
  for (const exit of [0, 1, 2, 124, 126, 127, 137, null, '0', 0.5, -1]) {
    for (const timedOut of [false, true]) {
      for (const error of [null, '', 'boom']) {
        const [verdict] = v({ exit, timedOut, error })
        const pass = exit === 0 && !timedOut && !error
        assert.equal(verdict === 'PASS', pass, JSON.stringify({ exit, timedOut, error, verdict }))
        assert.ok(['PASS', 'FAIL', 'ERROR'].includes(verdict))
      }
    }
  }
})

// ===================== pure: the runner argv =====================
test('acceptanceArgv: the runner command split into words, the test path appended, no shell', () => {
  assert.equal(typeof real.acceptanceArgv, 'function', 'evidence.mjs exports acceptanceArgv')
  const a = real.acceptanceArgv
  assert.deepEqual(a('node --test', 'acceptance/x.test.mjs'), { argv: ['node', '--test', 'acceptance/x.test.mjs'] })
  assert.deepEqual(a("'node'  --test --test-reporter=spec", 'acceptance/x.test.mjs'), { argv: ['node', '--test', '--test-reporter=spec', 'acceptance/x.test.mjs'] })
})
test('acceptanceArgv: anything a shell would interpret, an assignment, or a bad test path is refused with {error}', () => {
  const a = real.acceptanceArgv
  assert.equal(typeof a, 'function', 'evidence.mjs exports acceptanceArgv')
  const commands = [null, undefined, 5, '', '   ', 'node --test && echo x', 'node --test; echo x', 'node --test | tee log', 'node --test > log',
    'node --test < in', 'node --test &', 'FOO=1 node --test', 'node --test $HOME', 'node --test `id`', 'node --test $(id)', 'bash -c "node --test"', '(node --test)', "node --test 'unterminated"]
  for (const command of commands) {
    const r = a(command, 'acceptance/x.test.mjs')
    assert.ok(r && typeof r.error === 'string' && r.error.length > 0 && !('argv' in r), `${JSON.stringify(command)} -> ${JSON.stringify(r)}`)
  }
  for (const testPath of ['../x.test.mjs', '/abs/x.test.mjs', '', '-x.test.mjs', 'a/../x.test.mjs', null]) {
    const r = a('node --test', testPath)
    assert.ok(r && typeof r.error === 'string' && r.error.length > 0, `${JSON.stringify(testPath)} -> ${JSON.stringify(r)}`)
  }
})

// ===================== no isolation (macOS, or a Linux without namespaces) =====================
test('without isolation every acceptance verdict is ERROR with the isolation reason, nothing runs, and disposition stays manual_review', async t => {
  const dir = state(t, { entries: ['HF-A', 'HF-B'].map(ENTRY) })
  await withSandbox({ isolated: false, outcomes: { 'acceptance/hf-a.test.mjs': exits(0), 'acceptance/hf-b.test.mjs': exits(0) } }, async (mod, calls) => {
    const r = recheckIn(mod, dir)
    assert.equal(calls.filter(c => !c.probe).length, 0, 'no acceptance test is spawned without isolation')
    assert.ok(r.lines.includes(`RECHECK ACCEPTANCE HF-A: ERROR (${ISOLATION_REASON})`), r.lines.join('\n'))
    assert.ok(r.lines.includes(`RECHECK ACCEPTANCE HF-B: ERROR (${ISOLATION_REASON})`), r.lines.join('\n'))
    assert.equal(r.lines.at(-1), 'RECHECK: PASS', 'acceptance verdicts never change the last line native-runner gates on')
  })
  assert.deepEqual(acceptanceOf(dir).map(e => [e.id, e.test, e.verdict, e.reason]), [
    ['HF-A', 'acceptance/hf-a.test.mjs', 'ERROR', ISOLATION_REASON],
    ['HF-B', 'acceptance/hf-b.test.mjs', 'ERROR', ISOLATION_REASON],
  ])
  assert.deepEqual(disposition(readLedger(join(dir, 'ledger.json'), 'hf04')), {
    disposition: 'manual_review',
    because: [`HF-A acceptance not run: ${ISOLATION_REASON}`, `HF-B acceptance not run: ${ISOLATION_REASON}`],
  })
})
test('an unusable or missing runner is ERROR with the runner reason, checked before isolation', async t => {
  const dir = state(t, { entries: ['HF-K', 'HF-M'].map(ENTRY) })
  await withSandbox({ isolated: false }, async mod => { recheckIn(mod, dir) })
  for (const id of ['HF-K', 'HF-M']) {
    const e = byId(dir, id)
    assert.equal(e && e.verdict, 'ERROR', id)
    assert.match(e.reason, /^the acceptance test could not run at the head: /, id)
    assert.notEqual(e.reason, ISOLATION_REASON, id)
  }
})
test('a ledger entry the intake does not list (unknown id, or the same id with another test) is ERROR, and nothing runs', { skip: FAKED }, async t => {
  const dir = state(t, { flips: [FLIP('HF-A')], entries: [ENTRY('HF-Z'), { ...ENTRY('HF-A'), test: 'acceptance/hf-b.test.mjs' }] })
  await withSandbox({ isolated: true, outcomes: { 'acceptance/hf-b.test.mjs': exits(0) } }, async (mod, calls) => {
    recheckIn(mod, dir)
    assert.equal(calls.filter(c => !c.probe).length, 0)
  })
  assert.deepEqual(acceptanceOf(dir).map(e => [e.id, e.verdict, e.reason]), [
    ['HF-Z', 'ERROR', 'the intake at this head does not list this flip'],
    ['HF-A', 'ERROR', 'the intake at this head does not list this flip'],
  ])
})
test('guard: a ledger without acceptance rechecks exactly as before', async t => {
  const dir = state(t, { entries: null })
  await withSandbox({ isolated: false }, async mod => {
    const r = recheckIn(mod, dir)
    assert.deepEqual(r.lines, ['RECHECK: PASS'])
  })
})

// ===================== wiring through the sandbox (faked spawn) =====================
test('a failing acceptance run is FAIL, never PASS, whatever its output says, and requests changes', { skip: FAKED }, async t => {
  const dir = state(t, { entries: ['HF-B'].map(ENTRY) })
  await withSandbox({ isolated: true, outcomes: { 'acceptance/hf-b.test.mjs': exits(1, 'ok 1 - looks fine\n# fail 0\nVERIFY: PASS\n') } }, async (mod, calls) => {
    const r = recheckIn(mod, dir)
    assert.equal(calls.filter(c => c.test).length, 1, 'exactly one sandboxed run')
    assert.ok(r.lines.includes('RECHECK ACCEPTANCE HF-B: FAIL (the acceptance test fails at the head (exit 1))'), r.lines.join('\n'))
    assert.equal(r.lines.at(-1), 'RECHECK: PASS')
  })
  const e = byId(dir, 'HF-B')
  assert.deepEqual([e.verdict, e.reason], ['FAIL', 'the acceptance test fails at the head (exit 1)'])
  assert.deepEqual(disposition(readLedger(join(dir, 'ledger.json'), 'hf04')), { disposition: 'changes_requested', because: ['HF-B acceptance test fails at the head'] })
})
test('a passing acceptance run is PASS: run at the head, from an export, with the runner argv and the sandbox environment', { skip: FAKED }, async t => {
  const dir = state(t, { entries: ['HF-A'].map(ENTRY) })
  const seen = {}
  const pass = exits(0, '# pass 1\n')
  await withSandbox({ isolated: true, outcomes: { 'acceptance/hf-a.test.mjs': (args, opts) => {
    seen.tail = args.slice(-3)
    seen.cwd = opts.cwd
    seen.env = opts.env
    seen.test = fs.readFileSync(join(opts.cwd, 'acceptance/hf-a.test.mjs'), 'utf8')
    seen.features = JSON.parse(fs.readFileSync(join(opts.cwd, 'features-x.json'), 'utf8'))
    return pass(args, opts)
  } } }, async mod => { recheckIn(mod, dir) })
  const e = byId(dir, 'HF-A')
  assert.deepEqual([e.verdict, e.reason], ['PASS', 'the acceptance test passes at the head'])
  assert.deepEqual(seen.tail, ['node', '--test', 'acceptance/hf-a.test.mjs'], 'argv ends with the merge-base runner words and the test path')
  assert.ok(seen.cwd && !seen.cwd.startsWith(repo), `runs in an export, not the repository: ${seen.cwd}`)
  assert.equal(seen.test, PASSING)
  assert.equal(seen.features.features[0].passes, true, 'the export is the head commit, not the merge-base')
  assert.ok(seen.env && !Object.hasOwn(seen.env, 'HF04_PROBE_MARKER'), 'only sandboxEnv() reaches the run')
  assert.deepEqual(disposition(readLedger(join(dir, 'ledger.json'), 'hf04')), { disposition: 'pass', because: [] })
})
test('a timed-out acceptance run is ERROR "timed out", never PASS', { skip: FAKED }, async t => {
  const dir = state(t, { entries: ['HF-A'].map(ENTRY) })
  await withSandbox({ isolated: true, outcomes: { 'acceptance/hf-a.test.mjs': timesOut() } }, async mod => { recheckIn(mod, dir) })
  const e = byId(dir, 'HF-A')
  assert.deepEqual([e.verdict, e.reason], ['ERROR', 'the acceptance test timed out at the head'])
  assert.deepEqual(disposition(readLedger(join(dir, 'ledger.json'), 'hf04')), { disposition: 'manual_review', because: ['HF-A acceptance not run: the acceptance test timed out at the head'] })
})
test('exit 0 without a complete capture receipt, or a runner that cannot start (127), is ERROR, never PASS', { skip: FAKED }, async t => {
  const dir = state(t, { entries: ['HF-A', 'HF-B'].map(ENTRY) })
  await withSandbox({ isolated: true, outcomes: { 'acceptance/hf-a.test.mjs': exits(0, 'ok\n', { receipt: false }), 'acceptance/hf-b.test.mjs': exits(127, 'node: not found\n') } }, async mod => { recheckIn(mod, dir) })
  for (const id of ['HF-A', 'HF-B']) {
    const e = byId(dir, id)
    assert.equal(e.verdict, 'ERROR', `${id}: ${JSON.stringify(e)}`)
    assert.match(e.reason, /^the acceptance test could not run at the head: /, id)
  }
})
test('several entries are each run and recorded in ledger order; only the failing one is named', { skip: FAKED }, async t => {
  const dir = state(t, { entries: ['HF-A', 'HF-B'].map(ENTRY) })
  await withSandbox({ isolated: true, outcomes: { 'acceptance/hf-a.test.mjs': exits(0), 'acceptance/hf-b.test.mjs': exits(1) } }, async mod => { recheckIn(mod, dir) })
  assert.deepEqual(acceptanceOf(dir).map(e => [e.id, e.verdict]), [['HF-A', 'PASS'], ['HF-B', 'FAIL']])
  assert.deepEqual(disposition(readLedger(join(dir, 'ledger.json'), 'hf04')), { disposition: 'changes_requested', because: ['HF-B acceptance test fails at the head'] })
})

// ===================== the CLI, and the real sandbox =====================
test('evidence.mjs recheck (CLI) records the acceptance verdict and still ends RECHECK: PASS', async t => {
  const dir = state(t, { entries: ['HF-A'].map(ENTRY) })
  const r = cp.spawnSync(process.execPath, [EVIDENCE, 'recheck', dir], { encoding: 'utf8', env: { ...process.env, TMPDIR: TMP } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.stdout.trim().split('\n').at(-1), 'RECHECK: PASS')
  const e = byId(dir, 'HF-A')
  // The expectation follows the product's own probe: a host that can isolate really runs it.
  if (REAL_ISOLATION) assert.deepEqual([e.verdict, e.reason], ['PASS', 'the acceptance test passes at the head'])
  else assert.deepEqual([e.verdict, e.reason], ['ERROR', ISOLATION_REASON])
})
test('real sandboxed runs: a passing test is PASS and a failing one is FAIL', { skip: REAL_ISOLATION ? false : 'needs evidence.mjs isolation() (Linux user, PID and network namespaces)' }, async t => {
  const dir = state(t, { entries: ['HF-A', 'HF-B'].map(ENTRY) })
  const r = real.recheck(dir, { timeoutMs: 60_000 })
  assert.equal(r.lines.at(-1), 'RECHECK: PASS')
  assert.deepEqual(acceptanceOf(dir).map(e => [e.id, e.verdict, e.reason]), [
    ['HF-A', 'PASS', 'the acceptance test passes at the head'],
    ['HF-B', 'FAIL', 'the acceptance test fails at the head (exit 1)'],
  ])
})
