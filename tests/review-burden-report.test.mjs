import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SAFE_GIT } from '../graphs/autobuild/tool/lib/proc.mjs'
import { test, summary } from '../scripts/workflow-harness.mjs'

const script = name => fileURLToPath(new URL('../scripts/' + name + '.mjs', import.meta.url))
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const [task, attempt, retry, otherTask, otherAttempt, thirdTask, thirdAttempt] =
  [1, 2, 3, 4, 5, 6, 7].map(id)
const minute = 60_000
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

function fixture(work) {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'review-report-'))
  const dir = join(cwd, '.git', 'pandastack-review')
  const run = (name, args = [], input) =>
    spawnSync(process.execPath, [script(name), ...args], { cwd, encoding: 'utf8', env, input })
  let sequence = 0
  function event(at, verb, taskId, attemptId, ...fields) {
    if (!sequence) {
      mkdirSync(dir, { mode: 0o700 })
      chmodSync(dir, 0o700)
    }
    const intent = [verb, id(100 + ++sequence), taskId, attemptId, ...fields]
    writeFileSync(join(dir, sequence + '.json'), JSON.stringify({
      schemaVersion: 1, sequence, atMs: at * minute, source: 'reviewer-attested', intent,
    }), { mode: 0o600 })
    return intent
  }
  const report = input => {
    const result = run('review-burden-report', input === undefined ? [] : ['--runs'], input)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    return JSON.parse(result.stdout)
  }
  try {
    execFileSync('git', [...SAFE_GIT, 'init', '-q'], { cwd, env })
    work({ dir, event, report, run })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

await test('missing journal stays absent and has no timed samples', () => fixture(({ dir, report }) => {
  assert.deepEqual(report(), { schemaVersion: 1, journalPresent: false, tasks: [],
    review: { observedCorrections: 0, medianActiveReviewMinutes: null, timedTasks: 0, tasks: 0 } })
  assert.equal(existsSync(dir), false)
}))

await test('journal report counts completed intervals and retries, and marks incomplete samples', () => fixture(({ dir, event, report, run }) => {
  event(0, 'register', task, attempt, 'dev', 'codex')
  event(20, 'start', task, attempt)
  event(22, 'stop', task, attempt)
  event(40, 'start', task, attempt)
  event(41, 'stop', task, attempt)
  const correction = event(60, 'correct', task, attempt, 'tests')
  event(61, 'close', task, attempt, 1)
  event(80, 'register', task, retry, 'dev', 'codex')
  event(100, 'start', task, retry)
  event(103, 'stop', task, retry)
  event(110, 'close', task, retry, 0)
  event(120, 'register', otherTask, otherAttempt, 'dev', 'codex')
  event(121, 'start', otherTask, otherAttempt)
  event(123, 'stop', otherTask, otherAttempt)
  event(125, 'close', otherTask, otherAttempt, 0)
  event(126, 'register', task, thirdAttempt, 'dev', 'codex')
  event(127, 'close', task, thirdAttempt, 0)
  event(128, 'register', thirdTask, attempt, 'dev', 'codex')
  event(129, 'start', thirdTask, attempt)
  event(130, 'stop', thirdTask, attempt)
  event(135, 'start', thirdTask, attempt)
  const snapshot = () => readdirSync(dir).sort().map(file => [file, readFileSync(join(dir, file), 'utf8')])
  const before = snapshot()
  const replay = run('review-burden', correction)
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(JSON.parse(replay.stdout).status, 'replayed')
  const result = report()
  assert.deepEqual(result.review,
    { observedCorrections: 1, medianActiveReviewMinutes: 2, timedTasks: 1, tasks: 3 })
  const [first, second, third] = result.tasks
  assert.deepEqual(first.attempts.map(({ observedActiveReviewMs, missing }) =>
    [observedActiveReviewMs, missing]), [[3 * minute, []], [3 * minute, []], [null, ['timer']]])
  assert.equal(first.activeReviewMs, null)
  assert.equal(second.activeReviewMs, 2 * minute)
  assert.equal(third.activeReviewMs, null)
  assert.deepEqual(third.attempts[0], {
    attemptId: attempt, backend: 'codex', observedCorrections: 0, observedActiveReviewMs: minute,
    missing: ['stop', 'close'],
  })
  assert.deepEqual(snapshot(), before)
  const duplicate = JSON.parse(before.find(([file]) => file === '5.json')[1])
  writeFileSync(join(dir, '20.json'), JSON.stringify({ ...duplicate, sequence: 20 }), { mode: 0o600 })
  const corrupt = run('review-burden-report')
  assert.equal(corrupt.status, 1)
  assert.equal(corrupt.stdout, '')
  assert.equal(corrupt.stderr, 'CORRUPT_STORE\n')
}))

await test('median weights tasks and includes an observed zero-minute timer', () => fixture(({ event, report }) => {
  event(0, 'register', task, attempt, 'dev', 'codex')
  event(1, 'start', task, attempt)
  event(1, 'stop', task, attempt)
  event(1, 'close', task, attempt, 0)
  event(2, 'register', otherTask, otherAttempt, 'dev', 'codex')
  event(3, 'start', otherTask, otherAttempt)
  event(9, 'stop', otherTask, otherAttempt)
  event(9, 'close', otherTask, otherAttempt, 0)
  assert.deepEqual(report().review,
    { observedCorrections: 0, medianActiveReviewMinutes: 3, timedTasks: 2, tasks: 2 })
}))

// A checkout can carry a file named git. Neither tool may run it, however PATH names that directory.
await test('journal tools never run a git executable that lives in the checkout', () => fixture(({ dir, event }) => {
  const cwd = join(dir, '..', '..'), bin = join(cwd, 'bin'), ran = join(cwd, 'ran')
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'review-path-'))
  try {
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), '#!/bin/sh\n: > "' + ran + '"\nexit 1\n', { mode: 0o755 })
    symlinkSync(bin, join(outside, 'link'))
    mkdirSync(join(outside, 'tools'))
    symlinkSync(join(bin, 'git'), join(outside, 'tools', 'git'))
    // A '..' after a symlink is resolved by the filesystem, in order, as the OS would: this entry is
    // <outside>/real/bin (a working git), never the lexically collapsed <outside>/bin (the fake).
    mkdirSync(join(outside, 'real', 'bin'), { recursive: true })
    mkdirSync(join(outside, 'real', 'sdk'))
    symlinkSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8', env }).trim(), join(outside, 'real', 'bin', 'git'))
    symlinkSync(join(outside, 'real', 'sdk'), join(outside, 'sdk-link'))
    mkdirSync(join(outside, 'bin'))
    writeFileSync(join(outside, 'bin', 'git'), '#!/bin/sh\n: > "' + ran + '"\nexit 1\n', { mode: 0o755 })
    const dotdot = spawnSync(process.execPath, [script('review-burden-report')],
      { cwd, encoding: 'utf8', env: { ...env, PATH: join(outside, 'sdk-link') + '/../bin' } })
    assert.equal(existsSync(ran), false, 'a collapsed .. ran another directory\'s git')
    assert.equal(dotdot.status, 0, dotdot.stderr)
    event(0, 'register', task, attempt, 'dev', 'codex')
    const paths = { absolute: bin, relative: 'bin', dot: '.' + delimiter + 'bin', empty: '', linked: join(outside, 'link'),
      linkedFile: join(outside, 'tools') }
    for (const [name, first] of Object.entries(paths)) {
      for (const [tool, args] of [['review-burden-report', []], ['review-burden', ['start', id(900), task, attempt]]]) {
        const result = spawnSync(process.execPath, [script(tool), ...args],
          { cwd: tool === 'review-burden' ? bin : cwd, encoding: 'utf8', env: { ...env, PATH: first + delimiter + env.PATH } })
        assert.equal(existsSync(ran), false, name + ' ' + tool + ' ran the checkout git')
        assert.equal(result.status, 0, name + ' ' + tool + ' ' + result.stderr)
      }
    }
    // Nothing trusted is left: the tool stops, it does not fall back to the checkout.
    for (const path of [bin, join(outside, 'tools'), '']) {
      const only = spawnSync(process.execPath, [script('review-burden-report')],
        { cwd, encoding: 'utf8', env: { ...env, PATH: path } })
      assert.equal(existsSync(ran), false)
      assert.deepEqual([only.status, only.stdout, only.stderr], [1, '', 'GIT_UNAVAILABLE\n'], path)
    }
    // A layout the tools refuse without Git keeps its own diagnostic when no Git is usable.
    renameSync(join(cwd, '.git'), join(outside, 'moved'))
    symlinkSync(join(outside, 'moved'), join(cwd, '.git'))
    const unsafe = spawnSync(process.execPath, [script('review-burden'), 'register', id(903), task, attempt, 'dev', 'codex'],
      { cwd, encoding: 'utf8', env: { ...env, PATH: '' } })
    assert.deepEqual([unsafe.status, unsafe.stdout, unsafe.stderr], [1, '', 'UNSAFE_STORAGE\n'])
  } finally { rmSync(outside, { recursive: true, force: true }) }
}))

function checkGitLauncher(launcher) {
  return fixture(({ dir }) => {
    const cwd = join(dir, '..', '..'), outside = mkdtempSync(join(realpathSync(tmpdir()), 'review-shim-'))
    try {
      const git = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8', env }).trim()
      const dispatch = join(outside, 'dispatch.cjs'), setup = join(outside, 'setup.cjs')
      symlinkSync(git, join(outside, 'git.real'))
      // Node preserves the OS argv0 as process.argv0. Preload a dispatcher before it loads a script.
      writeFileSync(dispatch, `
        const { spawnSync } = require('node:child_process')
        ${launcher}
        const git = spawnSync(require('node:fs').realpathSync(bundledGit),
          ['rev-parse', ...process.argv.slice(2)], { stdio: 'inherit' })
        process.exit(git.status ?? 1)
      `)
      writeFileSync(setup, 'process.env.NODE_OPTIONS = ' + JSON.stringify('--require ' + JSON.stringify(dispatch)))
      symlinkSync(process.execPath, join(outside, 'git'))
      const results = [
        ['review-burden', ['register', id(901), task, attempt, 'dev', 'codex']],
        ['review-burden-report', []],
      ].map(([tool, args]) => {
        const result = spawnSync(process.execPath, ['--require', setup, script(tool), ...args],
          { cwd, env: { ...env, PATH: outside }, encoding: 'utf8' })
        assert.ifError(result.error)
        return [result.status, result.stderr, result.stdout]
      })
      assert.deepEqual(results.map(([status, stderr]) => [status, stderr]), [[0, ''], [0, '']])
      assert.equal(JSON.parse(results[0][2]).status, 'created')
      assert.equal(JSON.parse(results[1][2]).tasks[0].taskId, task)
    } finally { rmSync(outside, { recursive: true, force: true }) }
  })
}

await test('both journal tools support a PATH shim that dispatches by name', () => checkGitLauncher(`
  if (process.argv0 !== 'git' && !process.argv0.endsWith('/git')) process.exit(1)
  const bundledGit = require('node:path').join(__dirname, 'git.real')
`))

await test('both journal tools support a launcher that finds Git beside argv0', () => checkGitLauncher(`
  const { dirname, resolve } = require('node:path')
  const bundledGit = resolve(dirname(process.argv0), 'git.real')
`))

await test('loading the writer file runs it, unless the loader asked for the library only', () => fixture(({ dir }) => {
  const cwd = join(dir, '..', '..'), url = JSON.stringify(pathToFileURL(script('review-burden')).href)
  const load = before => spawnSync(process.execPath, ['--input-type=module', '-e',
    before + "process.argv = [process.execPath, 'writer', '--help']; await import(" + url + ')'], { cwd, encoding: 'utf8', env })
  const [entry, library] = [load(''), load("globalThis[Symbol.for('pandastack.review-burden.library-only')] = true; ")]
  assert.equal(entry.status, 0, entry.stderr)
  assert.match(entry.stdout, /register ACTION/)
  assert.deepEqual([library.status, library.stdout, library.stderr], [0, '', ''])
}))

await test('the journal writer runs through a symlink with preserved main symlinks', () => fixture(({ dir }) => {
  const cwd = join(dir, '..', '..'), outside = mkdtempSync(join(realpathSync(tmpdir()), 'review-link-'))
  try {
    const link = join(outside, 'review-burden-link.mjs')
    symlinkSync(script('review-burden'), link)
    for (const flags of [['--preserve-symlinks-main'], []]) {
      const result = spawnSync(process.execPath, [...flags, link, 'register', id(901), task, attempt, 'dev', 'codex'],
        { cwd, encoding: 'utf8', env })
      assert.equal(result.status, 0, result.stderr)
      assert.match(JSON.parse(result.stdout).status, /^(created|replayed)$/)
    }
    assert.equal(readdirSync(dir).length, 1)
    if (process.allowedNodeEnvironmentFlags.has('--entry-url')) {
      const byUrl = spawnSync(process.execPath, ['--entry-url', pathToFileURL(script('review-burden')).href,
        'register', id(904), otherTask, otherAttempt, 'dev', 'codex'], { cwd, encoding: 'utf8', env })
      assert.equal(byUrl.status, 0, byUrl.stderr)
      assert.equal(JSON.parse(byUrl.stdout).status, 'created')
    }
  } finally { rmSync(outside, { recursive: true, force: true }) }
}))

await test('a closed stdout is one IO_ERROR line and status 1, for both tools', () => fixture(({ dir, event }) => {
  const cwd = join(dir, '..', '..')
  event(0, 'register', task, attempt, 'dev', 'codex')
  for (const [tool, args] of [['review-burden-report', ''], ['review-burden', ' start ' + id(902) + ' ' + task + ' ' + attempt]]) {
    // The reader exits at once; the tool writes after it has gone.
    const line = '{ sleep 0.4; "$NODE" "$TOOL"' + args + ' 2>"$OUT.err"; echo $? >"$OUT"; } | :'
    const out = join(cwd, 'status-' + tool)
    const shell = spawnSync('/bin/sh', ['-c', line], { cwd, encoding: 'utf8', env: { ...env, NODE: process.execPath, TOOL: script(tool), OUT: out } })
    assert.deepEqual([shell.error, shell.status], [undefined, 0], tool + ' launch')
    assert.deepEqual([readFileSync(out, 'utf8'), readFileSync(out + '.err', 'utf8')], ['1\n', 'IO_ERROR\n'], tool)
  }
}))

const runFacts = (taskId, attemptId, runId, changes = {}) => ({
  taskId, attemptId, runId, outcome: 'finished', durationMs: 100, costUsd: 0,
  independentlyVerified: false, plannedApprovals: 0, ...changes,
})
const asInput = attempts => JSON.stringify({ attempts })

await test('run evidence rejects repeated JSON keys before emitting a report', () => fixture(({ run }) => {
  const row = JSON.stringify(runFacts(task, attempt, 'local'))
  const inputs = [
    '{"attempts":[' + row + '],"attempts":[]}',
    '{"attempts":[' + row.replace('"costUsd":0', '"costUsd":1,"costUsd":0') + ']}',
    '{"attempts":[' + row.replace('"costUsd":0', String.raw`"costUsd":0,"cost\u0055sd":0`) + ']}',
  ]
  const results = inputs.map(input => {
    const result = run('review-burden-report', ['--runs'], input)
    assert.ifError(result.error)
    return [result.status, result.stdout, result.stderr]
  })
  assert.deepEqual(results, inputs.map(() => [2, '', 'INVALID_INPUT\n']))
}))

await test('run summaries count each kind of missing journal evidence', () => fixture(({ event, report }) => {
  event(0, 'register', task, attempt, 'dev', 'codex')
  event(1, 'register', otherTask, otherAttempt, 'dev', 'codex')
  event(2, 'start', otherTask, otherAttempt)
  const { runs: [first, second], acrossRuns } = report(asInput([
    runFacts(task, attempt, 'first'), runFacts(otherTask, otherAttempt, 'second'),
    runFacts(thirdTask, thirdAttempt, 'second'),
  ]))
  const journalCounts = ({ missing: { journal, timer, stop, close } }) => ({ journal, timer, stop, close })
  assert.deepEqual(journalCounts(first), { journal: 0, timer: 1, stop: 0, close: 1 })
  assert.deepEqual(journalCounts(second), { journal: 1, timer: 0, stop: 1, close: 1 })
  assert.deepEqual(journalCounts(acrossRuns), { journal: 1, timer: 1, stop: 1, close: 2 })
}))

await test('unreadable run evidence stdin reports an I/O error', () => fixture(({ dir }) => {
  const cwd = join(dir, '..', '..')
  const fd = openSync(join(cwd, 'write-only'), 'w')
  try {
    const result = spawnSync(process.execPath, [script('review-burden-report'), '--runs'],
      { cwd, env, encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'] })
    assert.ifError(result.error)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', 'IO_ERROR\n'])
  } finally {
    closeSync(fd)
  }
}))

await test('run reports count retries, planned approvals and one active sample per task', () => fixture(({ event, report }) => {
  for (const [taskId, attemptId, start, minutes] of [
    [task, attempt, 0, 1], [task, retry, 10, 5], [otherTask, otherAttempt, 20, 12],
    [thirdTask, thirdAttempt, 40, 2],
  ]) {
    event(start, 'register', taskId, attemptId, 'dev', 'codex')
    event(start, 'start', taskId, attemptId)
    event(start + minutes, 'stop', taskId, attemptId)
    if (attemptId === attempt) event(start + minutes, 'correct', taskId, attemptId, 'tests')
    event(start + minutes, 'close', taskId, attemptId, attemptId === attempt ? 1 : 0)
  }
  const failed = runFacts(task, attempt, 'first', { outcome: 'failed', costUsd: 2, plannedApprovals: 3 })
  const result = report(asInput([
    failed, runFacts(task, retry, 'second', { costUsd: 4, independentlyVerified: true }),
    runFacts(otherTask, otherAttempt, 'second'), runFacts(thirdTask, thirdAttempt, 'second'), failed,
  ]))
  const [first, second] = result.runs
  assert.equal(first.runId, 'first')
  assert.deepEqual(first.outcomes, { failed: 1 })
  assert.equal(first.costPerVerifiedCompletionUsd, null)
  assert.equal(second.runId, 'second')
  assert.equal(second.costPerVerifiedCompletionUsd, 4)
  assert.equal(second.medianActiveReviewMinutes, 5)
  assert.equal(result.attempts.length, 4)
  assert.deepEqual(result.acrossRuns, {
    observedCorrections: 1, medianActiveReviewMinutes: 6, timedTasks: 3, tasks: 3, attempts: 4,
    outcomes: { failed: 1, finished: 3 }, durationMs: 400, observedCostUsd: 6,
    verifiedCompletions: 1, costPerVerifiedCompletionUsd: 6, observedPlannedApprovals: 3,
    missing: { runId: 0, outcome: 0, durationMs: 0, costUsd: 0, independentlyVerified: 0, plannedApprovals: 0,
      journal: 0, timer: 0, stop: 0, close: 0 },
  })
}))

await test('unknown spend and missing run or journal evidence remain visible', () => fixture(({ event, report }) => {
  event(0, 'register', task, attempt, 'dev', 'codex')
  const input = asInput([
    { taskId: otherTask, attemptId: otherAttempt, runId: 'unknown', independentlyVerified: true },
    runFacts(thirdTask, thirdAttempt, 'free', { independentlyVerified: true }),
  ])
  const { runs: [unknown, free], acrossRuns, attempts } = report(input)
  assert.equal(unknown.observedCostUsd, null)
  assert.equal(unknown.costPerVerifiedCompletionUsd, null)
  assert.equal(unknown.verifiedCompletions, 1)
  assert.equal(unknown.durationMs, null)
  assert.deepEqual(unknown.outcomes, {})
  assert.equal(unknown.observedPlannedApprovals, null)
  assert.equal(free.observedCostUsd, 0)
  assert.equal(free.costPerVerifiedCompletionUsd, 0)
  assert.equal(acrossRuns.costPerVerifiedCompletionUsd, null)
  assert.deepEqual(acrossRuns.missing, { runId: 1, outcome: 2, durationMs: 2, costUsd: 2,
    independentlyVerified: 1, plannedApprovals: 2, journal: 2, timer: 1, stop: 0, close: 1 })
  assert.deepEqual(attempts.find(row => row.attemptId === attempt).missing, ['timer', 'close'])
  assert.deepEqual(attempts.find(row => row.attemptId === otherAttempt).missing, ['journal'])
  assert.equal(acrossRuns.medianActiveReviewMinutes, null)
}))

await test('cost per completion uses distinct verified tasks and requires verification coverage', () => fixture(({ report }) => {
  const first = runFacts(task, attempt, 'one', { costUsd: 1, independentlyVerified: true })
  const second = runFacts(task, retry, 'two', { costUsd: 2, independentlyVerified: true })
  const complete = report(asInput([first, second])).acrossRuns
  assert.equal(complete.verifiedCompletions, 1)
  assert.equal(complete.costPerVerifiedCompletionUsd, 3)
  const incomplete = report(asInput([first, { ...second, independentlyVerified: null }])).acrossRuns
  assert.equal(incomplete.verifiedCompletions, 1)
  assert.equal(incomplete.observedCostUsd, 3)
  assert.equal(incomplete.costPerVerifiedCompletionUsd, null)
}))

await test('run evidence rejects malformed and conflicting records before emitting a report', () => fixture(({ run }) => {
  const facts = runFacts(task, attempt, 'local')
  for (const input of ['not JSON', asInput([{ ...facts, durationMs: -1 }]),
    asInput([{ ...facts, runId: '../outside' }]), asInput([{ ...facts, plannedApprovals: 0.5 }]),
    asInput([{ ...facts, extra: true }]), asInput([facts, { ...facts, costUsd: 1 }])]) {
    const result = run('review-burden-report', ['--runs'], input)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'INVALID_INPUT\n')
  }
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = summary().fail ? 1 : 0
}
