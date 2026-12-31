// A stop request to the /build-app driver counts whenever it comes: the running session ends, nothing is pushed, no PR is
// opened, the lock goes, and the driver exits 130. Fakes stand in for `claude` and `gh`, a local folder for the remote.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'

const DRIVER = join(REPO, 'graphs/build/skills/build-app/driver/driver.mjs')
const FIXTURES = join(REPO, 'graphs/build/tests/fixtures')
const FAKE_CODEX = join(REPO, 'acceptance/codex-parity/cp-02f-fake-codex.cjs')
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
  const start = (steps, verify = 'echo "VERIFY: PASS"', env = {}, flags = []) => {
    if (steps) writeFileSync(script, JSON.stringify(steps))
    // detached: a process group of its own, as a terminal gives it, so a Ctrl-C to it does not reach this test.
    const child = spawn(process.execPath, [DRIVER, 'run', '--repo', repo, '--app', APP, '--pr', ...flags], { stdio: 'ignore', detached: true, env: {
      ...process.env, HOME: home, PANDASTACK_PROVIDER: 'claude', PANDASTACK_NOTIFY: '', FAKE_CLAUDE_SCRIPT: script, FAKE_GH_LOG: ghLog,
      HARNESS_BUILD_CLAUDE_BIN: join(FIXTURES, 'fake-claude.mjs'), HARNESS_BUILD_GH: join(FIXTURES, 'fake-gh.mjs'),
      HARNESS_BUILD_VERIFY: verify, HARNESS_BUILD_MAX_SLEEP_MS: '50', HARNESS_BUILD_BUGHUNT: '0', ...env } })
    // A driver that does not stop must not hold the suite.
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    return { child, ended: new Promise(resolve => child.on('close', (code, signal) => { clearTimeout(timer); resolve(code ?? signal) })) }
  }
  return {
    repo, remote, state, start,
    // What `driver.mjs stop` does: a signal to the driver alone.
    kill: `kill -TERM "$(cat '${state}/driver.pid')"`,
    // What a terminal does: a signal to the driver and the command it runs.
    ctrlC: `kill -INT -- "-$(cat '${state}/driver.pid')"; sleep 5`,
    // Ctrl-C to the driver and the command it runs, which goes on if it can.
    press: `kill -INT -- "-$(cat '${state}/driver.pid')"; sleep 0.3`,
    // A `git` that first does `action` once, at the command `pattern` matches (a bash glob over its arguments).
    gitThat(pattern, action) {
      const bin = join(root, 'bin'), real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
      mkdirSync(bin)
      writeFileSync(join(bin, 'git'), `#!/bin/bash\nif [[ " $* " == ${pattern} && ! -e "${bin}/done" ]]; then touch "${bin}/done"; ${action}; fi\nexec ${real} "$@"\n`, { mode: 0o755 })
      return { PATH: `${bin}:${process.env.PATH}` }
    },
    // The driver's own verify, with a stop while it checks `branch`; it ends with `result`.
    stopOn: (branch, result, stop) => `if [ "$(git symbolic-ref --short HEAD)" = ${branch} ]; then ${stop}; echo "VERIFY: ${result}"; else echo "VERIFY: PASS"; fi`,
    status: () => { try { return JSON.parse(readFileSync(join(state, 'status.json'), 'utf8')) } catch { return {} } },
    ledger: () => { try { return JSON.parse(readFileSync(join(state, 'ledger.json'), 'utf8')).slices } catch { return {} } },
    // The one branch that keeps an attempt.
    kept(id) {
      const branches = git(repo, 'branch', '--list', '--format=%(refname:short)', `attempt/${id}-*`)
      assert.match(branches, /^attempt\/\S+$/, 'no attempt branch, or more than one')
      return branches
    },
    sessions: () => readFileSync(`${script}.calls`, 'utf8').trim().split('\n').length,
    assertStopped(code, { pushed = false } = {}) {
      assert.equal(code, 130, JSON.stringify(this.status()))
      assert.equal(this.status().state, 'stopped')
      assert.equal(git(remote, 'branch', '--format=%(refname:short)'), pushed ? `${INTEGRATION}\nmain` : 'main', 'what is pushed')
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
  const code = await f.start([S1, QA], f.stopOn('slice/S1', 'PASS', f.kill)).ended
  f.assertStopped(code)
  assert.equal(f.sessions(), 1, 'no final QA session')
  assert.match(git(f.repo, 'log', '-1', '--format=%s', INTEGRATION), /^S1: /, 'a slice that passed its checks stays landed')
}, deliveryMode)

await stopTest('a Ctrl-C that ends the check of a slice is no failed attempt of the slice', async f => {
  const code = await f.start([S1, QA], f.stopOn('slice/S1', 'FAIL', f.ctrlC)).ended
  f.assertStopped(code)
  assert.deepEqual(f.ledger(), {}, 'no attempt is recorded')
  assert.match(git(f.repo, 'branch', '--list', 'attempt/S1-*'), /attempt\/S1-/, 'its work is kept')
  assert.match(f.status().message, /the driver's checks: .*verify did not pass/s, 'what the checks found is said')
})

await stopTest('a check that really failed is recorded for the next attempt, also when a stop came', async f => {
  const code = await f.start([S1, QA], f.stopOn('slice/S1', 'FAIL', f.kill)).ended
  f.assertStopped(code)
  assert.equal(f.ledger().S1.escalations, 1)
  assert.equal(f.sessions(), 1, 'no second attempt')
})

await stopTest('a stop during the final QA session ends that session and the driver', async f => {
  const { child, ended } = f.start([S1, { hang: true }])
  let session = 0
  try {
    await until(() => {
      try { session = Number(readFileSync(join(f.state, 'session.pid'), 'utf8')) } catch { session = 0 }
      return f.status().slice === 'final' && session > 0
    })
    assert.equal(readFileSync(join(f.state, 'driver.pid'), 'utf8'), String(child.pid), 'the lock is held')
    const asked = Date.now()
    child.kill('SIGTERM')
    f.assertStopped(await ended)
    assert.equal(alive(session), false, 'the session ended')
    // It gives a session 30 s to end; this one ends at once.
    assert.ok(Date.now() - asked < 20_000, `the driver stayed for ${Date.now() - asked} ms`)
  } finally {
    child.kill('SIGKILL')
    if (session > 0 && alive(session)) process.kill(session, 'SIGKILL')
  }
})

for (const [how, result, stop] of [['SIGTERM', 'PASS', 'kill'], ['SIGTERM', 'FAIL', 'kill'], ['Ctrl-C', 'FAIL', 'ctrlC']]) await stopTest(`a stop during the check of the final QA pushes nothing (${how}, ${result})`, async f => {
  f.assertStopped(await f.start([S1, QA], f.stopOn('slice/final', result, f[stop])).ended)
})

// The remote runs this while it receives the push.
for (const deliveryMode of ['full', 'pr-first']) for (const stop of ['kill', 'ctrlC']) await stopTest(`a stop during the push opens no PR (${stop}, ${deliveryMode})`, async f => {
  writeFileSync(join(f.remote, 'hooks/pre-receive'), `#!/bin/bash\n${f[stop]}\n`, { mode: 0o755 })
  f.assertStopped(await f.start([S1, QA]).ended, { pushed: stop === 'kill' })
}, deliveryMode)

await stopTest('a stop during the bug hunt\'s intake is no failure of the hunt', async f => {
  // The driver asks Git for a merge-base too; only the intake's own question counts here.
  const env = f.gitThat('*" merge-base "*', `if [[ "$(ps -o args= -p $PPID)" == *intake.mjs* ]]; then ${f.press}; else rm "$(dirname "$0")/done"; fi`)
  f.assertStopped(await f.start([S1, QA], undefined, { HARNESS_BUILD_BUGHUNT: '1', ...env }).ended)
  assert.match(f.status().message, /intake failed/)
})

const HUNT = { hunt: 'done', commits: [{ subject: 'bughunt: fix F1', files: { 'src/S1.js': 'export const S1 = 2\n' } }], findings: [{ fix: 'verified' }] }
for (const [when, pattern] of [['first', 'log --format=%s integration/toy..bughunt/'], ['last', 'checkout -q -f integration/toy']]) for (const stop of ['kill', 'press']) await stopTest(`a stop while the hunt's fixes are checked keeps them (${when} Git command, ${stop})`, async f => {
  const env = f.gitThat(`*" ${pattern}"*`, f[stop])
  f.assertStopped(await f.start([S1, QA, HUNT], undefined, { HARNESS_BUILD_BUGHUNT: '1', ...env }).ended)
  assert.equal(git(f.repo, 'log', '-1', '--format=%s', f.kept('bughunt')), 'bughunt: fix F1')
  assert.equal(existsSync(join(f.state, 'bughunt.json')), false, 'the hunt is not recorded as landed')
})

await stopTest('a Ctrl-C during a check that says PASS lands nothing: a test runner can answer it with exit 0', async f => {
  f.assertStopped(await f.start([S1, QA], f.stopOn('slice/S1', 'PASS', `trap '' INT; ${f.press}`)).ended)
  assert.equal(git(f.repo, 'log', '-1', '--format=%s', INTEGRATION), 'blueprint: design and backlog for toy')
  assert.deepEqual(f.ledger(), {})
  assert.match(git(f.repo, 'branch', '--list', 'attempt/S1-*'), /attempt\/S1-/, 'its work is kept')
})

// Its session leaves an edit that is not committed.
const LEFT = { dev: 'escalate', reason: 'stuck', dirty: { 'README.md': 'half done\n' } }
for (const command of ['add', 'commit', 'branch -q -f']) await stopTest(`a Ctrl-C while the driver saves unfinished work does not lose it (git ${command})`, async f => {
  f.assertStopped(await f.start([LEFT], undefined, f.gitThat(`*" ${command} "*`, f.press)).ended)
  assert.equal(git(f.repo, 'show', `${f.kept('S1')}:README.md`), 'half done')
})

await stopTest('work that Git cannot save stays where it is', async f => {
  const code = await f.start([LEFT], undefined, f.gitThat('*" add "*', 'exit 1')).ended
  assert.equal(code, 12, JSON.stringify(f.status()))
  assert.match(f.status().message, /could not be saved \(git add failed: .*it is left on slice\/S1 as it is/)
  assert.equal(f.ledger().S1.escalations, 1, 'the attempt still counts')
  assert.equal(readFileSync(join(f.repo, 'README.md'), 'utf8'), 'half done\n')
  assert.equal(existsSync(join(f.state, 'driver.pid')), false)
})

for (const missing of ['user.email', 'user.name']) await stopTest(`unfinished work is saved on a machine without ${missing}`, async f => {
  git(f.repo, 'config', '--unset', missing)
  git(f.repo, 'config', 'user.useConfigOnly', 'true')
  f.assertStopped(await f.start([LEFT], undefined, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...f.gitThat('*" checkout -q -f "*', f.kill) }).ended)
  assert.equal(git(f.repo, 'show', `${f.kept('S1')}:README.md`), 'half done')
})

// A Codex session that leaves an edit, prints that the provider declined, and ends or stays.
const declining = (f, stays) => {
  const codex = join(f.repo, '../codex.sh'), pid = join(f.repo, '../leaf.pid')
  writeFileSync(codex, `#!/bin/bash\necho 'half done' > README.md\necho '{"type":"turn.failed","error":{"message":"This content was flagged for possible cybersecurity risk."}}'\n${stays ? `echo $$ > "${pid}"; exec sleep 300` : 'exit 1'}\n`, { mode: 0o755 })
  return { pid, env: { HARNESS_BUILD_CODEX_BIN: codex }, flags: ['--backend', 'codex'] }
}
await stopTest('a slice that Codex declined is recorded as declined, also when its work cannot be saved', async f => {
  const { env, flags } = declining(f, false)
  assert.equal(await f.start([], undefined, { ...env, ...f.gitThat('*" add "*', 'exit 1') }, flags).ended, 12)
  assert.deepEqual(f.ledger().S1.declinedBy, ['codex'])
})
await stopTest('a slice that Codex declined is recorded as declined, also when it changed a Git hook', async f => {
  const { env, flags } = declining(f, false)
  writeFileSync(env.HARNESS_BUILD_CODEX_BIN, readFileSync(env.HARNESS_BUILD_CODEX_BIN, 'utf8').replace("echo 'half done'", "mkdir -p .git/hooks; echo '#!/bin/sh' > .git/hooks/pre-commit; echo 'half done'"))
  assert.equal(await f.start([], undefined, env, flags).ended, 12)
  assert.match(f.status().message, /changed git control files/)
  assert.deepEqual(f.ledger().S1.declinedBy, ['codex'])
})
await stopTest('a slice that Codex declined is recorded as declined, also when a stop came', async f => {
  const { pid, env, flags } = declining(f, true)
  const { child, ended } = f.start([], undefined, env, flags)
  await until(() => existsSync(pid) || child.exitCode !== null)
  child.kill('SIGTERM')
  f.assertStopped(await ended)
  assert.deepEqual(f.ledger().S1.declinedBy, ['codex'])
})

await stopTest('a Ctrl-C during the check of the final QA does not say that the QA failed', async f => {
  f.assertStopped(await f.start([S1, QA], f.stopOn('slice/final', 'PASS', `trap '' INT; ${f.press}`)).ended)
  assert.match(f.status().message, /^stopped by request during the checks of the final QA/)
})

await stopTest('a Ctrl-C after a SIGTERM is known as one: the check it reached does not count', async f => {
  f.assertStopped(await f.start([S1, QA], f.stopOn('slice/S1', 'PASS', `trap '' INT; ${f.kill}; ${f.press}`)).ended)
  assert.equal(git(f.repo, 'log', '-1', '--format=%s', INTEGRATION), 'blueprint: design and backlog for toy')
})

// Its password prompt needs the terminal, and a Ctrl-C must end it.
await stopTest('only a Git command that talks to the remote stays in the process group of its caller', async f => {
  const bin = join(f.repo, '../bin'), seen = join(f.repo, '../groups'), real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  mkdirSync(bin)
  const own = '"$(ps -o pgid= -p $$ | tr -d " ")"', group = '"$(ps -o pgid= -p $PPID | tr -d " ")"'
  writeFileSync(join(bin, 'git'), `#!/bin/bash\nfor word in "$@"; do case $word in push|fetch|checkout) echo "$word $([ ${own} = ${group} ] && echo caller || echo own)" >> "${seen}"; break;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 })
  const pr = { number: 1, title: 't', body: '', baseRefName: 'main', headRefOid: 'a'.repeat(40), url: 'https://example.com/1' }
  writeFileSync(join(bin, 'gh'), `#!/bin/bash\necho '${JSON.stringify(pr)}'\n`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
  spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/intake.mjs'), f.repo, '--pr', '1'], { env })
  await f.start([S1, QA], undefined, { PATH: env.PATH }).ended
  assert.deepEqual([...new Set(readFileSync(seen, 'utf8').trim().split('\n'))].sort(), ['checkout own', 'fetch caller', 'push caller'])
})

for (const deliveryMode of ['full', 'pr-first']) await stopTest(`a stop just before the push pushes nothing (${deliveryMode})`, async f => {
  f.assertStopped(await f.start([S1, QA], undefined, f.gitThat('*" remote get-url origin "*', f.kill)).ended)
  assert.match(f.status().message, /every slice landed.*but nothing was pushed; run \/build-app resume/)
  if (deliveryMode === 'pr-first') assert.ok(f.status().pendingChecks.includes('review'))
}, deliveryMode)

for (const stop of ['kill', 'press']) await stopTest(`a stop during the preflight is no failed preflight (${stop})`, async f => {
  f.assertStopped(await f.start([S1], undefined, f.gitThat('*" show integration/toy:docs/backlog.json "*', f[stop])).ended)
})

await stopTest('a stop when the usage limit is too far away is still a stop', async f => {
  const limit = { limit: "You've hit your weekly limit · resets in 40h" }
  f.assertStopped(await f.start([limit], undefined, f.gitThat('*" checkout -q -f "*', f.kill)).ended)
  assert.match(f.status().message, /the usage limit resets around/)
})

await stopTest('a stop during a usage-limit probe does not wait for the reset', async f => {
  // The first session hits the limit without a time, the probe names one far away and the stop comes before it ends.
  const claude = join(f.repo, '../claude.sh')
  writeFileSync(claude, `#!/bin/bash
trap '' TERM
"${join(FIXTURES, 'fake-claude.mjs')}" "$@"; code=$?
if [ -e "${claude}.called" ]; then ${f.kill}; sleep 0.5; fi
touch "${claude}.called"
exit $code
`, { mode: 0o755 })
  const { ended } = f.start([{ limit: "You've hit your usage limit" }, { limit: "You've hit your session limit · resets in 5h" }], undefined,
    { HARNESS_BUILD_CLAUDE_BIN: claude, HARNESS_BUILD_PROBE_MINUTES: '0.001', HARNESS_BUILD_MAX_SLEEP_MS: '60000' })
  f.assertStopped(await ended)
  assert.equal(f.sessions(), 2)
  assert.match(readFileSync(join(f.state, 'logs/driver.log'), 'utf8'), /the probe reports a reset at/)
})

await stopTest('a stop during the final QA on Codex ends the model process too, not only the QA loop', async f => {
  const box = join(f.repo, '../codex'), codex = join(box, 'codex'), leafPid = join(box, 'leaf.pid')
  mkdirSync(box)
  const reply = { status: 'done', reason: 'done', questions: [] }
  writeFileSync(join(box, 'script.json'), JSON.stringify({ roles: [{ role: 'S1', prefix: 'UNATTENDED BUILD (PandaStack /build-app, Codex). Slice S1:' }],
    replies: { S1: { json: JSON.stringify(reply), writes: { 'src/S1.js': 'export const S1 = 1\n' } } } }))
  // The QA loop's own model calls do not get the driver's environment: that one hangs.
  writeFileSync(codex, `#!/bin/bash\nif [ -z "$FAKE_CODEX_DIR" ]; then echo $$ > "${leafPid}"; exec sleep 300; fi\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`, { mode: 0o755 })
  const { child, ended } = f.start(null, undefined, { HARNESS_BUILD_CODEX_BIN: codex, FAKE_CODEX_DIR: box }, ['--backend', 'codex'])
  let leaf = 0
  try {
    await until(() => { try { leaf = Number(readFileSync(leafPid, 'utf8')) } catch { leaf = 0 } return leaf > 0 })
    child.kill('SIGTERM')
    f.assertStopped(await ended)
    assert.equal(alive(leaf), false, 'the model process ended')
  } finally {
    child.kill('SIGKILL')
    if (leaf > 0 && alive(leaf)) process.kill(leaf, 'SIGKILL')
  }
})
