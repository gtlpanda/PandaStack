// CP-05d implementation edges the frozen acceptance leaves to review
// (spec/contracts/codex-parity-cp-05d.md, "Enforced by review"). qa-loop.mjs is run from
// a copy of its own tree whose core/skills/native-runtime/graph-host.mjs is a STUB that
// follows a per-case plan file. That also shows qa-loop takes the host from its own
// tree (<codeRoot>), not from installationRoot. Cases:
// - a tampered result.json or a wrong host stdout is INVALID_RESULT, with the ledger
//   unchanged and the inflight file kept, and the rerun resumes the same invocation;
// - host exits map to pass-through codes, exit 4 with the hint, or HOST_FAILED, and the
//   inflight file is kept exactly when the run directory exists;
// - a ledger write failure is LEDGER_IO_ERROR with the inflight file kept, and the rerun
//   records; a ledger read failure is LEDGER_IO_ERROR before the host runs;
// - a native-runs symlink is IO_ERROR before any inflight file or host run;
// - verify past timeoutMs is FAIL (a builtin-only spin, no child process), a missing
//   verify.sh is FAIL, and a done result with no touched list is TOUCHED_MISMATCH.
// The 64 MiB stdout bound and the EEXIST race stay review-only: AGENTS.md blocks the
// nested-capture overflow and filesystem-race reproductions, so no case floods output or
// races the inflight file. Every repository is an owned temp repo; no codex, no network.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'qa loop ')))
const TREE = join(WORK, 'code tree')
const QA_LOOP = join(TREE, 'graphs/qa/tool/qa-loop.mjs')
const INSTALL = join(WORK, 'install root')
const MARKER = 'QA-LOOP-STUB-MARKER'

// The stub host: logs its argv and whether qa-loop's env reached it, then does what the
// plan says. "$ID" in plan.recordText is replaced by the invocation id from the args file.
// A plan that is a list gives one entry per host run; plan.checkpoints are the files of the store it leaves.
const STUB_HOST = `import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const hostArgs = JSON.parse(readFileSync(process.argv[3], 'utf8'))
const plans = [JSON.parse(readFileSync(process.env.QA_STUB_PLAN, 'utf8'))].flat()
const earlier = existsSync(process.env.QA_STUB_LOG) ? readFileSync(process.env.QA_STUB_LOG, 'utf8').split('\\n').length - 1 : 0
const plan = plans[Math.min(earlier, plans.length - 1)]
appendFileSync(process.env.QA_STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), invocationId: hostArgs.invocationId,
  marker: process.env.QA_STUB_MARKER ?? null }) + '\\n')
if (plan.runDir) mkdirSync(hostArgs.runDir, { recursive: true })
if (plan.checkpoints) {
  const store = join(hostArgs.runDir, 'checkpoints')
  mkdirSync(store, { recursive: true, mode: 0o700 })
  for (const [name, text] of Object.entries(plan.checkpoints)) writeFileSync(join(store, name), text, { mode: 0o600 })
}
if (plan.storeIsFile) writeFileSync(join(hostArgs.runDir, 'checkpoints'), '')
const resultPath = join(hostArgs.runDir, 'result.json')
if (typeof plan.recordText === 'string') {
  const text = plan.recordText.replaceAll('$ID', hostArgs.invocationId)
  if (plan.symlinkResult) {
    writeFileSync(resultPath + '.real', text)
    symlinkSync(resultPath + '.real', resultPath)
  } else writeFileSync(resultPath, text)
}
if (plan.signal) process.kill(process.pid, plan.signal)
process.stdout.write(plan.stdout ?? '')
process.stderr.write(plan.stderr ?? '')
process.exitCode = plan.exit ?? 0
`

const VERIFY = {
  // Records each run in $QA_VERIFY_LOG (qa-loop's env reaches verify.sh).
  pass: 'echo run >> "$QA_VERIFY_LOG"\necho "  [0] ok"\necho "VERIFY: PASS"\n',
  // Builtins only: bash never forks, so the SIGKILL leaves no child behind.
  spin: 'echo "VERIFY: PASS"\nwhile :; do :; done\n',
}

function setup() {
  mkdirSync(join(TREE, 'graphs/qa/tool'), { recursive: true })
  for (const name of ['qa-loop.mjs', 'qa-ledger.mjs']) cpSync(join(ROOT, 'graphs/qa/tool', name), join(TREE, 'graphs/qa/tool', name))
  // The real native runtime (graph-reconcile reads checkpoints for `fresh`, D134), with the host stubbed over it.
  cpSync(join(ROOT, 'core/skills/native-runtime'), join(TREE, 'core/skills/native-runtime'), { recursive: true })
  writeFileSync(join(TREE, 'core/skills/native-runtime/graph-host.mjs'), STUB_HOST)
}

const GIT_ENV = { PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: WORK,
  GIT_AUTHOR_NAME: 'qa', GIT_AUTHOR_EMAIL: 'qa@example.invalid', GIT_COMMITTER_NAME: 'qa', GIT_COMMITTER_EMAIL: 'qa@example.invalid' }
function git(repo, ...args) {
  const r = spawnSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd: repo, env: GIT_ENV, encoding: 'utf8' })
  assert.equal(r.status, 0, `fixture: git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}

let caseNo = 0
// An owned repo with one commit, its install root (verify.sh by mode) and plan files.
function makeCase({ verify = 'pass' } = {}) {
  const dir = join(WORK, `case ${++caseNo}`)
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'fixture')
  const install = join(INSTALL, `case ${caseNo}`)
  if (verify !== null) {
    mkdirSync(join(install, 'core/skills/verify'), { recursive: true })
    writeFileSync(join(install, 'core/skills/verify/verify.sh'), VERIFY[verify])
  } else mkdirSync(install, { recursive: true })
  const ledgerDir = join(repo, '.git', 'harness-loop')
  return { dir, repo, install, plan: join(dir, 'plan.json'), log: join(dir, 'host-calls.jsonl'), verifyLog: join(dir, 'verify-calls.log'), ledgerDir,
    ledgerFile: join(ledgerDir, 'ledger.json'), inflight: join(ledgerDir, 'native-inflight.json'), runsDir: join(ledgerDir, 'native-runs') }
}

const record = (result, over = {}) => JSON.stringify({ schemaVersion: 1, workflowId: 'harness-repair', offeringId: 'dev',
  invocationId: '$ID', status: result.status, result, ...over })
const DONE = { status: 'done', reason: 'VERIFY: PASS', fixRounds: 0, touched: [] }
const donePlan = (result = DONE) => ({ runDir: true, recordText: record(result), stdout: `${JSON.stringify({ status: result.status })}\n` })

function loop(c, plan, patch = {}) {
  writeFileSync(c.plan, JSON.stringify(plan))
  const args = { schemaVersion: 1, repo: c.repo, installationRoot: c.install, codexBin: join(WORK, 'no-codex'), env: { PATH: '/usr/bin' },
    timeoutMs: 60000, ...patch }
  const file = join(c.dir, `args-${++caseNo}.json`)
  writeFileSync(file, JSON.stringify(args))
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: WORK,
    QA_STUB_PLAN: c.plan, QA_STUB_LOG: c.log, QA_STUB_MARKER: MARKER, QA_VERIFY_LOG: c.verifyLog }
  const r = spawnSync(process.execPath, [QA_LOOP, '--args-file', file], { env, encoding: 'utf8', timeout: 120000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
const hostCalls = c => existsSync(c.log) ? readFileSync(c.log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
function assertError(r, exit, code) {
  assert.deepEqual(r, { code: exit, stdout: '', stderr: `${JSON.stringify({ error: code })}\n` })
}
function assertDone(r) {
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stderr, '')
  return JSON.parse(r.stdout)
}

try {
  setup()

  await test('the stub host round trip: the host comes from qa-loop\'s own tree, gets qa-loop\'s env and exactly --args-file <host args>', () => {
    const c = makeCase()
    const report = assertDone(loop(c, donePlan()))
    assert.deepEqual([report.status, report.graphStatus, report.recorded, report.resumed], ['done', 'done', true, false])
    assert.deepEqual(report.checks, { verify: 'PASS', touched: 'MATCH', changed: [], verifyTail: '  [0] ok\nVERIFY: PASS' })
    assert.deepEqual(hostCalls(c), [{ argv: ['--args-file', join(c.runsDir, `${report.invocationId}.host-args.json`)],
      invocationId: report.invocationId, marker: MARKER }])
    assert.equal(readJson(c.ledgerFile).runs.length, 1)
    assert.equal(readFileSync(c.verifyLog, 'utf8'), 'run\n', 'verify ran once')
    assert.equal(existsSync(c.inflight), false)
  })

  await test('a tampered result.json or a wrong host stdout is exit 3 INVALID_RESULT: ledger unchanged, inflight kept, no verify', () => {
    const variants = {
      'another invocationId': { ...donePlan(), recordText: record(DONE, { invocationId: 'qa-20260101T000000Z-00000000' }) },
      'status differs from result.status': { ...donePlan(), recordText: record(DONE, { status: 'escalate' }) },
      'an extra key': { ...donePlan(), recordText: record(DONE, { extra: 1 }) },
      'another workflowId': { ...donePlan(), recordText: record(DONE, { workflowId: 'other' }) },
      'another offeringId': { ...donePlan(), recordText: record(DONE, { offeringId: 'autobuild' }) },
      'schemaVersion 2': { ...donePlan(), recordText: record(DONE, { schemaVersion: 2 }) },
      'a status other than done or escalate': donePlan({ ...DONE, status: 'pending' }),
      'a result that is an array': { ...donePlan(), recordText: record(DONE, { result: [], status: null }) },
      'not JSON': { ...donePlan(), recordText: '{"schemaVersion":' },
      'a symlinked result.json': { ...donePlan(), symlinkResult: true },
      'no result.json': { runDir: true, stdout: '{"status":"done"}\n' },
      'stdout names another status': { ...donePlan(), stdout: '{"status":"escalate"}\n' },
      'stdout without its newline': { ...donePlan(), stdout: '{"status":"done"}' },
    }
    for (const [label, plan] of Object.entries(variants)) {
      const c = makeCase()
      try {
        assertError(loop(c, plan), 3, 'INVALID_RESULT')
        assert.equal(existsSync(c.ledgerFile), false, 'the ledger was written')
        assert.equal(existsSync(c.verifyLog), false, 'verify ran')
        const inflight = readJson(c.inflight)
        assert.equal(hostCalls(c)[0].invocationId, inflight.invocationId, 'the inflight file names the invocation the host ran')
      } catch (error) { error.message = `[${label}] ${error.message}`; throw error }
    }
  })

  await test('after INVALID_RESULT the rerun resumes the same invocation and records it', () => {
    const c = makeCase()
    assertError(loop(c, { ...donePlan(), stdout: '' }), 3, 'INVALID_RESULT')
    const { invocationId } = readJson(c.inflight)
    const report = assertDone(loop(c, donePlan()))
    assert.deepEqual([report.invocationId, report.resumed, report.recorded, report.status], [invocationId, true, true, 'done'])
    assert.deepEqual(hostCalls(c).map(call => call.invocationId), [invocationId, invocationId])
    assert.equal(readJson(c.ledgerFile).runs[0].invocationId, invocationId)
    assert.equal(existsSync(c.inflight), false)
  })

  // D134: a caller that rebuilt the tree since an earlier invocation ran (the /build-app driver rebuilds
  // slice/final from integration before every final QA) passes `fresh: true`, so finished fixes are never
  // replayed onto a tree that does not hold them.
  await test('fresh: true drops an in-flight invocation and mints a new one; the earlier run directory stays', () => {
    const c = makeCase()
    assertError(loop(c, { ...donePlan(), stdout: '' }), 3, 'INVALID_RESULT')
    const { invocationId: earlier, runDir } = readJson(c.inflight)
    assert.ok(existsSync(runDir), 'the earlier invocation ran')
    const report = assertDone(loop(c, donePlan(), { fresh: true }))
    const second = hostCalls(c)[1]
    assert.notEqual(second.invocationId, earlier)
    assert.deepEqual([report.invocationId, report.resumed, report.status], [second.invocationId, false, 'done'])
    assert.ok(existsSync(runDir), 'the earlier run directory stays for inspection')
    assert.equal(existsSync(c.inflight), false)
  })

  // An earlier invocation left in flight, with these checkpoint files in its run directory.
  const leftInFlight = (files) => {
    const c = makeCase()
    assertError(loop(c, { ...donePlan(), stdout: '' }), 3, 'INVALID_RESULT')
    const inflight = readJson(c.inflight)
    const dir = join(inflight.runDir, 'checkpoints')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
    return { c, inflight }
  }
  const callId = 'nr-' + 'a'.repeat(64)
  const row = (state, extra = {}) => ({ [`${callId}.json`]: { version: 1, callId, binding: { callId }, state, ...extra } })
  const refusedAsHeld = (c, inflight, code) => {
    const hint = `node ${realpathSync(TREE)}/core/skills/native-runtime/graph-reconcile.mjs list --run-dir ${inflight.runDir}`
    assert.deepEqual(loop(c, donePlan(), { fresh: true }), { code: 4, stdout: '', stderr: `${JSON.stringify({ error: code, invocationId: inflight.invocationId, hint })}\n` })
    assert.deepEqual(readJson(c.inflight), inflight, 'the inflight file is kept')
    assert.equal(hostCalls(c).length, 1, 'no new host run')
  }

  await test('fresh with a held call in the earlier run is exit 4 CHECKPOINT_UNCERTAIN with the hint; nothing dropped or run', () => {
    for (const files of [row('prepared'), row('uncertain', { code: 'RUNTIME_ABORTED' }), { [`${callId}.json`]: 'not json' }]) {
      const { c, inflight } = leftInFlight(files)
      refusedAsHeld(c, inflight, 'CHECKPOINT_UNCERTAIN')
    }
  })

  await test('fresh with a checkpoint lock in the earlier run (its host may be alive) is exit 4 OWNER_BUSY', () => {
    const { c, inflight } = leftInFlight({ '.lock': JSON.stringify({ nonce: 'b'.repeat(64), pid: process.pid }) + '\n' })
    refusedAsHeld(c, inflight, 'OWNER_BUSY')
  })

  await test('fresh drops an earlier run whose calls all settled (failed, deferred), and runs a new invocation', () => {
    const failed = { outcome: 'failed', code: 'USAGE_LIMIT', usage: null, receipt: {} }
    for (const files of [row('failed', { completion: failed }), row('deferred', { completion: failed })]) {
      const { c, inflight } = leftInFlight(files)
      const report = assertDone(loop(c, donePlan(), { fresh: true }))
      assert.notEqual(report.invocationId, inflight.invocationId)
      assert.equal(report.resumed, false)
    }
  })

  await test('fresh with no inflight file mints as usual (the driver\'s first final QA); an invalid one is still exit 2 INFLIGHT_INVALID, kept', () => {
    const c = makeCase()
    const report = assertDone(loop(c, donePlan(), { fresh: true }))
    assert.equal(report.resumed, false)
    const bad = makeCase()
    mkdirSync(dirname(bad.inflight), { recursive: true })
    writeFileSync(bad.inflight, 'not json')
    assertError(loop(bad, donePlan(), { fresh: true }), 2, 'INFLIGHT_INVALID')
    assert.equal(readFileSync(bad.inflight, 'utf8'), 'not json')
    assert.deepEqual(hostCalls(bad), [])
  })

  await test('fresh must be a boolean; fresh: false resumes the in-flight invocation as before', () => {
    for (const fresh of [1, 'yes', null, {}]) {
      const c = makeCase()
      assertError(loop(c, donePlan(), { fresh }), 1, 'INVALID_LOOP_INPUT')
      assert.deepEqual(hostCalls(c), [], 'nothing ran')
    }
    const c = makeCase()
    assertError(loop(c, { ...donePlan(), stdout: '' }), 3, 'INVALID_RESULT')
    const { invocationId } = readJson(c.inflight)
    const report = assertDone(loop(c, donePlan(), { fresh: false }))
    assert.deepEqual([report.invocationId, report.resumed], [invocationId, true])
  })

  await test('host exits: codes pass through, OWNER_BUSY and CHECKPOINT_UNCERTAIN are exit 4 with the hint, anything else is HOST_FAILED; inflight kept exactly when the run directory exists', () => {
    const line = error => `${JSON.stringify({ error })}\n`
    const variants = [
      ['exit 1 INVALID_HOST_INPUT, no run dir', { exit: 1, stderr: line('INVALID_HOST_INPUT') }, 1, 'INVALID_HOST_INPUT'],
      ['exit 2 OFFERING_UNSUPPORTED, no run dir', { exit: 2, stderr: line('OFFERING_UNSUPPORTED') }, 2, 'OFFERING_UNSUPPORTED'],
      ['exit 3 IO_ERROR with a run dir', { runDir: true, exit: 3, stderr: line('IO_ERROR') }, 3, 'IO_ERROR'],
      ['exit 3 WORKFLOW_ERROR, no run dir', { exit: 3, stderr: line('WORKFLOW_ERROR') }, 3, 'WORKFLOW_ERROR'],
      ['exit 4 OWNER_BUSY', { runDir: true, exit: 4, stderr: line('OWNER_BUSY') }, 4, 'OWNER_BUSY'],
      ['exit 3 CHECKPOINT_UNCERTAIN', { runDir: true, exit: 3, stderr: line('CHECKPOINT_UNCERTAIN') }, 4, 'CHECKPOINT_UNCERTAIN'],
      ['exit 4 with another code', { runDir: true, exit: 4, stderr: line('IO_ERROR') }, 3, 'HOST_FAILED'],
      ['exit 3 with text on stderr', { runDir: true, exit: 3, stderr: 'boom\n' }, 3, 'HOST_FAILED'],
      ['exit 3 with two error lines', { exit: 3, stderr: line('IO_ERROR') + line('IO_ERROR') }, 3, 'HOST_FAILED'],
      ['exit 3 with an extra key', { exit: 3, stderr: `${JSON.stringify({ error: 'IO_ERROR', at: 1 })}\n` }, 3, 'HOST_FAILED'],
      ['exit 2 with a lowercase code', { exit: 2, stderr: line('refused') }, 3, 'HOST_FAILED'],
      ['exit 3 with no newline', { exit: 3, stderr: JSON.stringify({ error: 'IO_ERROR' }) }, 3, 'HOST_FAILED'],
      ['exit 7', { runDir: true, exit: 7, stderr: line('IO_ERROR') }, 3, 'HOST_FAILED'],
      ['killed by SIGKILL', { runDir: true, signal: 'SIGKILL' }, 3, 'HOST_FAILED'],
    ]
    for (const [label, plan, exit, code] of variants) {
      const c = makeCase()
      try {
        const r = loop(c, plan)
        const [call] = hostCalls(c)
        assert.ok(call, 'the host ran')
        if (exit === 4) {
          const runDir = join(c.runsDir, call.invocationId)
          const hint = `node ${realpathSync(TREE)}/core/skills/native-runtime/graph-reconcile.mjs list --run-dir ${runDir}`
          assert.deepEqual(r, { code: 4, stdout: '', stderr: `${JSON.stringify({ error: code, invocationId: call.invocationId, hint })}\n` })
        } else assertError(r, exit, code)
        assert.equal(existsSync(c.ledgerFile), false, 'the ledger was written')
        assert.equal(existsSync(c.inflight), plan.runDir === true, 'the inflight file is kept exactly when the run directory exists')
      } catch (error) { error.message = `[${label}] ${error.message}`; throw error }
    }
  })

  // The host says CHECKPOINT_UNCERTAIN when a save was still open at its deadline, and that save can finish while the
  // host closes its store. Only the store knows, so qa-loop asks it before it sends a person to settle a call.
  const uncertainPlan = files => ({ runDir: true, exit: 3, stderr: `${JSON.stringify({ error: 'CHECKPOINT_UNCERTAIN' })}\n`,
    checkpoints: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)])) })
  const saved = row('returned', { completion: { outcome: 'returned', wire: { json: '{}' }, usage: null, receipt: {} } })
  const allSaved = uncertainPlan(saved), otherId = 'nr-' + 'b'.repeat(64)
  const lock = { '.lock': JSON.stringify({ nonce: 'b'.repeat(64), pid: process.pid }) + '\n' }
  const settleHint = runDir => `node ${realpathSync(TREE)}/core/skills/native-runtime/graph-reconcile.mjs list --run-dir ${runDir}`
  const exit4 = (c, r, error, hint) => {
    const { invocationId, runDir } = readJson(c.inflight)
    assert.deepEqual(r, { code: 4, stdout: '', stderr: `${JSON.stringify({ error, invocationId, hint: hint(runDir) })}\n` })
    assert.ok(hostCalls(c).every(call => call.invocationId === invocationId), 'one invocation')
    assert.equal(existsSync(c.ledgerFile), false, 'the ledger is unchanged')
  }

  await test('CHECKPOINT_UNCERTAIN with every call saved: the same invocation runs once more, with the same args file, and is recorded', () => {
    for (const fresh of [false, true]) {
      const c = makeCase()
      const report = assertDone(loop(c, [allSaved, donePlan()], { fresh }))
      const [first, second, ...more] = hostCalls(c)
      assert.deepEqual([second, more], [first, []], 'the same command, twice in all')
      assert.deepEqual([report.status, report.invocationId, report.resumed, report.recorded], ['done', first.invocationId, false, true])
      assert.equal(existsSync(c.inflight), false)
    }
  })

  await test('CHECKPOINT_UNCERTAIN twice with every call saved: exit 4 UNCERTAIN_NOTHING_HELD with the command to run again; that command resumes it', () => {
    const c = makeCase()
    const r = loop(c, allSaved)
    exit4(c, r, 'UNCERTAIN_NOTHING_HELD', () => `node ${realpathSync(QA_LOOP)} --args-file ${join(c.dir, `args-${caseNo}.json`)}`)
    assert.equal(hostCalls(c).length, 2, 'one more run, never a third')
    const { invocationId } = readJson(c.inflight)
    const report = assertDone(loop(c, donePlan()))
    assert.deepEqual([report.invocationId, report.resumed], [invocationId, true])
    // With `fresh` the same command starts over, which is right only on a rebuilt tree: the hint says so.
    const f = makeCase()
    exit4(f, loop(f, allSaved, { fresh: true }), 'UNCERTAIN_NOTHING_HELD',
      () => `rebuild the tree, then: node ${realpathSync(QA_LOOP)} --args-file ${join(f.dir, `args-${caseNo}.json`)}`)
  })

  await test('CHECKPOINT_UNCERTAIN with a held call, a lock, or a store that cannot be read is exit 4 with the reconcile hint, and nothing more runs', () => {
    const variants = { prepared: row('prepared'), uncertain: row('uncertain', { code: 'RUNTIME_ABORTED' }), corrupt: { [`${callId}.json`]: 'not json' }, lock,
      'a saved call beside a held one': { ...saved, [`${otherId}.json`]: { version: 1, callId: otherId, binding: { callId: otherId }, state: 'prepared' } } }
    for (const [label, files] of Object.entries(variants)) {
      const c = makeCase()
      try {
        exit4(c, loop(c, uncertainPlan(files)), 'CHECKPOINT_UNCERTAIN', settleHint)
        assert.equal(hostCalls(c).length, 1)
      } catch (error) { error.message = `[${label}] ${error.message}`; throw error }
    }
    // No store at all, and one that `graph-reconcile list` refuses (a file where the directory goes).
    for (const plan of [{ ...allSaved, checkpoints: undefined }, { ...allSaved, checkpoints: undefined, storeIsFile: true }]) {
      const c = makeCase()
      exit4(c, loop(c, plan), 'CHECKPOINT_UNCERTAIN', settleHint)
      assert.equal(hostCalls(c).length, 1)
    }
  })

  await test('after the one more run, a held call or another host error is reported as from any run', () => {
    const c = makeCase()
    exit4(c, loop(c, [allSaved, uncertainPlan(row('uncertain', { code: 'RUNTIME_ABORTED' }))]), 'CHECKPOINT_UNCERTAIN', settleHint)
    assert.equal(hostCalls(c).length, 2)
    const other = makeCase()
    assertError(loop(other, [allSaved, { runDir: true, exit: 3, stderr: `${JSON.stringify({ error: 'RUNTIME_ABORTED' })}\n` }]), 3, 'RUNTIME_ABORTED')
    assert.equal(hostCalls(other).length, 2)
  })

  await test('another host error is never run again, even with every call saved', () => {
    const c = makeCase()
    assertError(loop(c, { ...allSaved, stderr: `${JSON.stringify({ error: 'RUNTIME_ABORTED' })}\n` }), 3, 'RUNTIME_ABORTED')
    assert.equal(hostCalls(c).length, 1)
  })

  // G4 (D133, spec/contracts/g4-limit-pause.md): a usage-limit pause holds no call, and the tree its finished
  // leaves edited may not be the one a later run sees (/build-app sets the final QA's tree aside), so the
  // invocation is dropped and the next run starts the QA over.
  await test('a usage-limit pause (exit 3 USAGE_LIMIT_PAUSED) drops the inflight file even with a run directory; the next run starts a new invocation', () => {
    const c = makeCase()
    assertError(loop(c, { runDir: true, exit: 3, stderr: `${JSON.stringify({ error: 'USAGE_LIMIT_PAUSED' })}\n` }), 3, 'USAGE_LIMIT_PAUSED')
    const [first] = hostCalls(c)
    assert.ok(existsSync(join(c.runsDir, first.invocationId)), 'the paused run directory stays')
    assert.equal(existsSync(c.inflight), false, 'nothing is held, so the invocation is not kept')
    assert.equal(existsSync(c.ledgerFile), false, 'the ledger is unchanged')
    const report = assertDone(loop(c, donePlan()))
    const second = hostCalls(c)[1]
    assert.notEqual(second.invocationId, first.invocationId)
    assert.deepEqual([report.invocationId, report.resumed], [second.invocationId, false])
  })

  await test('a ledger write failure is exit 3 LEDGER_IO_ERROR with the inflight file kept; the rerun replays and records', () => {
    const c = makeCase()
    mkdirSync(c.ledgerFile, { recursive: true })   // a directory where ledger.json goes: read as unparseable, the write fails
    assertError(loop(c, donePlan()), 3, 'LEDGER_IO_ERROR')
    const { invocationId } = readJson(c.inflight)
    rmSync(c.ledgerFile, { recursive: true })
    const report = assertDone(loop(c, donePlan()))
    assert.deepEqual([report.invocationId, report.resumed, report.recorded, report.ledgerWarning], [invocationId, true, true, null])
    assert.equal(readJson(c.ledgerFile).runs.length, 1)
    assert.equal(existsSync(c.inflight), false)
  })

  await test('a file where the ledger directory goes is exit 3 IO_ERROR at the loop lock (step 2a), before any write or host run', () => {
    const c = makeCase()
    writeFileSync(c.ledgerDir, 'a file where the ledger directory goes\n')
    assertError(loop(c, donePlan()), 3, 'IO_ERROR')
    assert.deepEqual(hostCalls(c), [])
    assert.equal(readFileSync(c.ledgerDir, 'utf8'), 'a file where the ledger directory goes\n')
  })

  await test('a ledger read failure is exit 3 LEDGER_IO_ERROR before any write or host run, and the loop lock is released', () => {
    const c = makeCase()
    // An unreadable ledger file: its open fails with EACCES (qa-ledger.mjs readLedgerBytes).
    mkdirSync(c.ledgerDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(c.ledgerDir, 'ledger.json'), '{}\n', { mode: 0o000 })
    chmodSync(join(c.ledgerDir, 'ledger.json'), 0o000)
    if (process.getuid?.() === 0) return // root reads it anyway; the case needs a non-root user
    assertError(loop(c, donePlan()), 3, 'LEDGER_IO_ERROR')
    assert.deepEqual(hostCalls(c), [])
    assert.equal(existsSync(c.inflight), false)
    assert.equal(existsSync(join(c.ledgerDir, 'native-loop.lock')), false)
  })

  await test('a native-runs symlink is exit 3 IO_ERROR: no inflight file, nothing written through it, no host run', () => {
    const c = makeCase()
    const elsewhere = join(c.dir, 'elsewhere')
    mkdirSync(elsewhere)
    mkdirSync(c.ledgerDir, { mode: 0o700 })
    symlinkSync(elsewhere, c.runsDir)
    assertError(loop(c, donePlan()), 3, 'IO_ERROR')
    assert.deepEqual(hostCalls(c), [])
    assert.equal(existsSync(c.inflight), false)
    assert.deepEqual(readdirSync(elsewhere), [])
  })

  await test('verify past timeoutMs is FAIL (killed; its VERIFY: PASS line does not count) and the run is a VERIFY_FAILED escalate', () => {
    const c = makeCase({ verify: 'spin' })
    const started = Date.now()
    const report = assertDone(loop(c, donePlan(), { timeoutMs: 1001 }))
    assert.ok(Date.now() - started < 60000, 'verify was bounded')
    assert.deepEqual([report.status, report.graphStatus, report.reason], ['escalate', 'done', 'VERIFY_FAILED'])
    assert.deepEqual(report.checks, { verify: 'FAIL', touched: 'MATCH', changed: [], verifyTail: 'VERIFY: PASS' })
  })

  await test('a missing verify.sh is FAIL with an empty tail', () => {
    const c = makeCase({ verify: null })
    const report = assertDone(loop(c, donePlan()))
    assert.deepEqual([report.status, report.reason], ['escalate', 'VERIFY_FAILED'])
    assert.deepEqual(report.checks, { verify: 'FAIL', touched: 'MATCH', changed: [], verifyTail: '' })
  })

  await test('a done result with no touched list, or a non-string entry, is TOUCHED_MISMATCH even on a clean tree; the report touched is [] when absent', () => {
    const noList = makeCase()
    const withoutTouched = { status: 'done', reason: 'VERIFY: PASS', fixRounds: 0 }
    const a = assertDone(loop(noList, donePlan(withoutTouched)))
    assert.deepEqual([a.status, a.reason, a.touched, a.checks.touched, a.checks.changed], ['escalate', 'TOUCHED_MISMATCH', [], 'MISMATCH', []])
    const run = readJson(noList.ledgerFile).runs[0]
    assert.deepEqual([run.downgradedFrom, run.stuckSig, 'touched' in run], ['done', null, false])
    const badEntry = makeCase()
    const b = assertDone(loop(badEntry, donePlan({ ...DONE, touched: [1] })))
    assert.deepEqual([b.reason, b.checks.touched], ['TOUCHED_MISMATCH', 'MISMATCH'])
  })
} finally {
  spawnSync('/bin/chmod', ['-R', 'u+rwx', WORK])
  rmSync(WORK, { recursive: true, force: true })
}
