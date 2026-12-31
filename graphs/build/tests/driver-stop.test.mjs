// A stop request to the /build-app driver counts whenever it comes: the running session ends, nothing is pushed, no PR is
// opened, the lock goes, and the driver exits 130. Fakes stand in for `claude` and `gh`, a local folder for the remote.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'

const DRIVER = join(REPO, 'graphs/build/skills/build-app/driver/driver.mjs')
const FIXTURES = join(REPO, 'graphs/build/tests/fixtures')
const APP = 'toy', INTEGRATION = `integration/${APP}`
const S1 = { dev: 'done', commits: [{ subject: 'S1: C1: build S1', files: { 'src/S1.js': 'export const S1 = 1\n' } }] }
const QA = { qa: 'done' }

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const until = async condition => {
  for (const end = Date.now() + 30_000; !condition();) {
    assert.ok(Date.now() < end, 'what the test waits for did not happen')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

// A backlog of one slice, on its integration branch, with a remote that has only main.
function fixture(root, deliveryMode) {
  const repo = join(root, 'repo'), remote = join(root, 'remote'), home = join(root, 'home')
  for (const dir of [repo, remote, home]) mkdirSync(dir)
  git(remote, 'init', '-q', '--bare', '-b', 'main')
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, 'README.md'), 'toy\n')
  if (deliveryMode) writeFileSync(join(repo, 'autobuild.json'), JSON.stringify({ deliveryMode }))
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'init')
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'switch', '-q', '-c', INTEGRATION)
  mkdirSync(join(repo, 'docs'))
  writeFileSync(join(repo, 'docs/backlog.json'), JSON.stringify({ version: 1, app: APP, integrationBranch: INTEGRATION, requirements: ['R1'],
    slices: [{ id: 'S1', title: 'slice 1', goal: 'build 1', requirements: ['R1'], depends_on: [], acceptance: [{ id: 'S1-AC1', criterion: 'works', fails_when: 'breaks' }] }] }))
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'blueprint: design and backlog for toy')

  const state = join(repo, '.git/harness-build', APP), script = join(root, 'script.json'), ghLog = join(root, 'gh.log')
  const start = (steps, verify = 'echo "VERIFY: PASS"') => {
    if (steps) writeFileSync(script, JSON.stringify(steps))
    const child = spawn(process.execPath, [DRIVER, 'run', '--repo', repo, '--app', APP, '--pr'], { stdio: 'ignore', env: {
      ...process.env, HOME: home, PANDASTACK_PROVIDER: 'claude', PANDASTACK_NOTIFY: '', FAKE_CLAUDE_SCRIPT: script, FAKE_GH_LOG: ghLog,
      HARNESS_BUILD_CLAUDE_BIN: join(FIXTURES, 'fake-claude.mjs'), HARNESS_BUILD_GH: join(FIXTURES, 'fake-gh.mjs'),
      HARNESS_BUILD_VERIFY: verify, HARNESS_BUILD_MAX_SLEEP_MS: '50', HARNESS_BUILD_BUGHUNT: '0' } })
    return { child, ended: new Promise(resolve => child.on('close', (code, signal) => resolve(code ?? signal))) }
  }
  return {
    repo, state, start,
    // What a user's `kill` or Ctrl-C does, while the driver's own verify runs on `branch`; the verify ends with `result`.
    stopOn: (branch, result) => `if [ "$(git symbolic-ref --short HEAD)" = ${branch} ]; then kill -TERM "$(cat '${state}/driver.pid')"; echo "VERIFY: ${result}"; else echo "VERIFY: PASS"; fi`,
    status: () => { try { return JSON.parse(readFileSync(join(state, 'status.json'), 'utf8')) } catch { return {} } },
    sessions: () => readFileSync(`${script}.calls`, 'utf8').trim().split('\n').length,
    assertStopped(code) {
      assert.equal(code, 130, JSON.stringify(this.status()))
      assert.equal(this.status().state, 'stopped')
      assert.equal(git(remote, 'branch', '--format=%(refname:short)'), 'main', 'nothing is pushed')
      assert.equal(existsSync(ghLog), false, 'gh is not asked for a PR')
      assert.equal(existsSync(join(state, 'driver.pid')), false, 'the lock is gone')
      assert.equal(existsSync(join(state, 'session.pid')), false, 'no session is left')
      assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), INTEGRATION)
      assert.equal(git(repo, 'status', '--porcelain'), '')
    },
  }
}

const stopTest = (name, body, deliveryMode) => test(name, async () => {
  const root = mkdtempSync(join(tmpdir(), 'driver-stop-'))
  try { await body(fixture(root, deliveryMode)) } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const deliveryMode of ['full', 'pr-first']) await stopTest(`a stop during the check of the last slice starts and pushes nothing more (${deliveryMode})`, async f => {
  const code = await f.start([S1, QA], f.stopOn('slice/S1', 'PASS')).ended
  f.assertStopped(code)
  assert.equal(f.sessions(), 1, 'no final QA session')
  assert.match(git(f.repo, 'log', '-1', '--format=%s', INTEGRATION), /^S1: /, 'a slice that passed its checks stays landed')
}, deliveryMode)

await stopTest('a stop that ends the check of a slice is no failed attempt of the slice', async f => {
  const code = await f.start([S1, QA], f.stopOn('slice/S1', 'FAIL')).ended
  f.assertStopped(code)
  // The ledger is first written when an attempt counts.
  assert.equal(existsSync(join(f.state, 'ledger.json')), false, 'no attempt is recorded')
  assert.match(git(f.repo, 'branch', '--list', 'attempt/S1-*'), /attempt\/S1-/, 'its work is kept')
  assert.match(f.status().message, /the driver's checks: .*VERIFY: FAIL/s, 'what the checks found is said')
})

await stopTest('a stop during the final QA session ends that session and the driver', async f => {
  const { child, ended } = f.start([S1, { hang: true }])
  await until(() => f.status().slice === 'final' && existsSync(join(f.state, 'session.pid')))
  const session = Number(readFileSync(join(f.state, 'session.pid'), 'utf8'))
  try {
    // The lock is held: a second driver starts nothing.
    assert.equal(await f.start(null).ended, 11)
    const asked = Date.now()
    child.kill('SIGTERM')
    f.assertStopped(await ended)
    assert.equal(alive(session), false, 'the session ended')
    // It gives a session 30 s to end; this one ends at once.
    assert.ok(Date.now() - asked < 20_000, `the driver stayed for ${Date.now() - asked} ms`)
  } finally {
    child.kill('SIGKILL')
    if (alive(session)) process.kill(session, 'SIGKILL')
  }
})

for (const result of ['PASS', 'FAIL']) await stopTest(`a stop during the check of the final QA pushes nothing (${result})`, async f => {
  f.assertStopped(await f.start([S1, QA], f.stopOn('slice/final', result)).ended)
})
