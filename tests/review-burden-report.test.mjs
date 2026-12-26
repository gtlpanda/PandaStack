import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
    const result = run('review-burden-report', [], input)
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = summary().fail ? 1 : 0
}
