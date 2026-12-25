import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { sliceChecks, bughuntChecks } from '../graphs/build/skills/build-app/driver/checks.mjs'
import { copyFileSync, chmodSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { REPO as root, test, summary } from '../scripts/workflow-harness.mjs'
import { portFor } from '../core/skills/verify/packages.mjs'
import { launch, runVerification } from '../graphs/dev/skills/dev/host-verify.mjs'

const repo = realpathSync(mkdtempSync(join(tmpdir(), 'verify lock-')))
const runDir = mkdtempSync(join(root, '.lock-runs-'))
const lock = join(repo, 'shared.lockdir')
const script = join(repo, 'scripts/test.sh')
mkdirSync(join(repo, 'scripts'))
const step = body => writeFileSync(script, '#!/bin/bash\n' + body + '\n', { mode: 0o755 })
// These fixtures start independent verifiers. A detached scheduler cannot
// join the Linux process group that owns the outer repository verification.
function fixtureEnv(path, extra = {}) {
  return { ...process.env, ...extra, PANDASTACK_VERIFY_LOCK: path,
    VERIFY_EVIDENCE_DIR: mkdtempSync(join(runDir, 'evidence-')),
    VERIFY_CAPTURE_SESSION: undefined, VERIFY_CAPTURE_SCOPE_DIR: undefined }
}

function verify(path, role = '', entry = join(root, 'core/skills/verify/verify.sh'), extra = {}) {
  const env = fixtureEnv(path, { ...extra, ROLE: role })
  let output = ''
  const done = new Promise(resolve => {
    const child = execFile('/bin/bash', [entry, repo],
      { env, timeout: 20000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }))
    child.stdout.on('data', data => { output += data })
  })
  return { done, output: () => output }
}
async function until(predicate) {
  for (let i = 0; i < 400 && !predicate(); i++) await delay(25)
  assert.ok(predicate())
}

try {
  await test('native abort stops the verifier and frees the lease before returning', async () => {
    // One inert Bash verifier. No nested capture, project command or descendant.
    const controller = new AbortController()
    const pidFile = join(repo, 'scheduler')
    const env = { ...process.env, PANDASTACK_VERIFY_LOCK: lock }
    const start = (body, signal) => launch(['/bin/bash', '-c', body], {
      cwd: repo, env, signal, deadline: Date.now() + 15000,
    })
    const pending = start('echo $$ > scheduler; while (( SECONDS < 10 )); do :; done', controller.signal)
    const rejected = assert.rejects(pending, /^Error: Verifier failed$/)
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim())
      const pid = Number(readFileSync(pidFile))
      const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)]))
      assert.equal(group, pid)
      const waiting = new AbortController()
      const queued = start('touch unexpected-start', waiting.signal)
      const cancelled = assert.rejects(queued)
      await delay(200)
      waiting.abort()
      await cancelled
      assert.ok(!existsSync(join(repo, 'unexpected-start')))
    } finally {
      controller.abort()
      await rejected
    }
    assert.throws(() => process.kill(Number(readFileSync(pidFile)), 0), { code: 'ESRCH' })
    const again = await start('echo resumed')
    assert.equal(again.stdout, 'resumed\n')
  })

  await test('standalone termination stops the scheduler and frees the lease', async () => {
    // Inert scheduler only. No project command or capture process.
    const fixture = mkdtempSync(join(runDir, 'standalone-'))
    const helper = join(fixture, 'packages.mjs')
    copyFileSync(join(root, 'core/skills/verify/packages.mjs'), helper)
    const scheduler = join(fixture, 'verify.sh')
    const marker = join(fixture, 'scheduler')
    writeFileSync(scheduler, 'echo $$ > scheduler; while (( SECONDS < 3 )); do :; done')
    const child = execFile(process.execPath, [helper, '--verify-locked'], {
      cwd: fixture, env: { ...process.env, PANDASTACK_VERIFY_LOCK: lock },
    })
    const closed = new Promise(resolve => child.once('close', resolve))
    try {
      await until(() => existsSync(marker) && readFileSync(marker, 'utf8').trim())
      const pid = Number(readFileSync(marker))
      assert.equal(Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)])), pid)
      child.kill('SIGTERM')
      assert.notEqual(await closed, 0)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      step('exit 0')
      const again = await verify(lock).done
      assert.equal(again.code, 0)
      assert.doesNotMatch(again.stdout, /Waiting for verification lock/)
    } finally { await closed }
  })

  await test('a silent zero-exit scheduler cannot make locked verification pass', async () => {
    const fixture = mkdtempSync(join(runDir, 'silent-'))
    const helper = join(fixture, 'packages.mjs')
    copyFileSync(join(root, 'core/skills/verify/packages.mjs'), helper)
    writeFileSync(join(fixture, 'verify.sh'), 'exit 0')
    const result = spawnSync(process.execPath, [helper, '--verify-locked'], {
      env: { ...process.env, PANDASTACK_VERIFY_LOCK: lock }, encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /VERIFY: FAIL\n$/)
  })

  await test('project checks and their background jobs cannot inherit the lease from either entry point', async () => {
    // Inspect the descriptor before exec, then join the sleeper in the step.
    // No background job is left behind by this fixture.
    step(`(
  if [[ -S /dev/fd/3 ]]; then touch inherited; fi
  exec sleep 0.1
) >/dev/null 2>&1 &
wait "$!" || exit 1
[[ ! -f inherited && ! -S /dev/fd/3 ]]`)
    const result = await verify(lock).done
    assert.equal(result.code, 0, result.stdout)
    const native = await launch(['/bin/bash', join(root, 'core/skills/verify/verify.sh'), repo], {
      cwd: repo, env: fixtureEnv(lock), deadline: Date.now() + 30000,
    })
    assert.equal(native.code, 0, native.stdout)
    const again = await verify(lock).done
    assert.equal(again.code, 0, again.stdout)
    assert.doesNotMatch(again.stdout, /Waiting for verification lock/)
  })

  await test('locked installed verifier uses only the P2-09 file set and preserves evidence', async () => {
    const source = join(runDir, 'source')
    mkdirSync(source)
    for (const name of ['verify.sh', 'retention.mjs', 'retention.sh', 'packages.mjs', 'scope-record.mjs', 'capture-owner.sh']) {
      copyFileSync(join(root, 'core/skills/verify', name), join(source, name))
    }
    mkdirSync(join(runDir, '.claude/skills'), { recursive: true })
    const link = join(runDir, '.claude/skills/verify')
    symlinkSync(source, link, 'dir')
    for (const exit of [0, 7]) {
      step('echo ACTUAL_TASK_RAN; exit ' + exit)
      const result = await verify(lock, '', join(link, 'verify.sh'), { NODE_OPTIONS: '--preserve-symlinks-main' }).done
      assert.match(result.stdout, /ACTUAL_TASK_RAN/, result.stderr)
      assert.equal(result.code, exit === 0 ? 0 : 1)
      const manifest = result.stdout.match(/^VERIFY_EVIDENCE: (.+)$/m)[1]
      const [record] = JSON.parse(readFileSync(manifest)).steps
      assert.equal(record.exitCode, exit)
      assert.equal(record.log.complete, true)
    }
  })

  await test('Unicode case aliases share a port even for absent lock names', async () => {
    for (const [a, b] of [['σ', 'ς'], ['ΟΣ', 'οσ'], ['ß', 'ss'], ['ẞ', 'SS'], ['ﬀ', 'ff'], ['café', 'CAFÉ']]) {
      assert.equal(portFor(join(repo, a + '.lock')), portFor(join(repo, b + '.lock')), a)
    }
  })

  await test('the lease supervisor catches TERM before entering its synchronous foreground wait', async () => {
    // Inspect the live shell disposition without starting a check or leaving an orphan.
    const source = readFileSync(join(root, 'core/skills/verify/retention.mjs'), 'utf8')
    const prefix = source.match(/command='([^'\n]*)\(exec 3<&-;/)[1]
    const trap = execFileSync('bash', ['-c', prefix + 'trap -p TERM'], { encoding: 'utf8' })
    assert.match(trap, /trap -- ':' SIGTERM/)
  })

  await test('case variants of absent leaves serialize even on case-folding Linux', async () => {
    assert.equal(portFor(lock), portFor(join(repo, 'SHARED.LOCKDIR')))
  })

  await test('case aliases of the private parent share the same lease', {
    skip: existsSync(join(repo, 'SCRIPTS')) ? false : 'case-sensitive volume',
  }, async () => {
    const parent = join(repo, 'Locks')
    mkdirSync(parent, { mode: 0o700 })
    const start = (path, body, signal) => launch(['/bin/bash', '-c', body], {
      cwd: repo, env: { ...process.env, PANDASTACK_VERIFY_LOCK: path }, signal, deadline: Date.now() + 15000,
    })
    const controller = new AbortController()
    const held = start(join(parent, 'shared'), 'touch holding; while (( SECONDS < 10 )); do :; done', controller.signal)
    const stopped = assert.rejects(held)
    try {
      await until(() => existsSync(join(repo, 'holding')))
      await assert.rejects(start(join(repo, 'locks/shared'), 'echo entered', AbortSignal.timeout(400)))
    } finally {
      controller.abort()
      await stopped
    }
  })

  await test('unset and empty preserve ordinary verification, invalid locks fail before tests', async () => {
    step('touch ran')
    for (const path of [undefined, '']) assert.equal((await verify(path).done).code, 0)
    rmSync(join(repo, 'ran'))
    for (const path of ['relative', script, join(repo, 'missing/lock')]) {
      const result = await verify(path).done
      assert.equal(result.code, 1)
      assert.match(result.stdout, /VERIFY: FAIL\n$/)
    }
    assert.ok(!existsSync(join(repo, 'ran')))
  })

  await test('same lock waits once, distinct lock proceeds, failure releases and descendants do not inherit', async () => {
    step(`if [ "$ROLE" = first ]; then
  touch ready
  for ((i=0; i<300; i++)); do [ ! -f release ] || exit 1; sleep .05; done
  exit 2
fi
touch "$ROLE"
test -z "\${PANDASTACK_VERIFY_LOCK+x}"`)
    let other = lock + '-other'
    while (portFor(other) === portFor(lock)) other += 'x'
    const first = verify(lock, 'first')
    let second, next
    try {
      await until(() => existsSync(join(repo, 'ready')))
      second = verify(lock, 'second')
      next = verify(lock, 'next')
      await until(() => next.output().includes('Waiting for verification lock'))
      await until(() => second.output().includes('Waiting for verification lock') || existsSync(join(repo, 'second')))
      assert.equal((await verify(other, 'third').done).code, 0)
      assert.ok(!existsSync(join(repo, 'second')))
    } finally {
      writeFileSync(join(repo, 'release'), '')
      await Promise.all([first.done, second?.done, next?.done])
    }
    assert.equal((await first.done).code, 1)
    assert.equal((await next.done).code, 0)
    const result = await second.done
    assert.equal(result.code, 0)
    assert.equal(result.stdout.match(/Waiting for verification lock/g)?.length, 1)
    assert.ok(!existsSync(lock))
  })

  await test('empty locks and stale markers with dead or reused PIDs never block or get deleted', async () => {
    step('test -z "$PANDASTACK_VERIFY_LOCK"')
    for (const pid of [null, process.pid, 99999999]) {
      const stale = lock + '-' + pid
      mkdirSync(stale)
      const marker = pid ? join(stale, 'owner.' + pid + '.123.456') : stale
      if (pid) mkdirSync(marker)
      const run = verify(stale)
      await until(() => /Waiting for verification lock|VERIFY:/.test(run.output()))
      if (run.output().includes('Waiting for verification lock')) {
        rmSync(stale, { recursive: true })
        await run.done
        assert.fail('waited on stale filesystem state')
      }
      assert.equal((await run.done).code, 0)
      assert.ok(existsSync(marker))
    }
  })

  await test('lock uses only Node and creates no marker during checks', async () => {
    step('test ! -e shared.lockdir')
    assert.equal((await verify(lock).done).code, 0)
    assert.doesNotMatch(readFileSync(join(root, 'core/skills/verify/verify.sh'), 'utf8'), /perl/i)
  })

  await test('both build checks use successful exit and stdout verdict independently of diagnostics', async () => {
    const project = mkdtempSync(join(repo, 'driver-'))
    const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'base')
    const commit = message => git('-c', 'user.name=fixture', '-c', 'user.email=a@example.org',
      'commit', '--allow-empty', '-qm', message)
    commit('start')
    git('checkout', '-qb', 'fix')
    commit('bughunt: fix F1')
    const verified = [git('rev-parse', 'HEAD')]
    git('checkout', '-q', 'base')
    const timed = sliceChecks({
      repo: project, integration: 'base', branch: 'base', frozen: [], allowEmpty: true,
      verifyCommand: 'trap "exit 0" TERM; echo "VERIFY: PASS"; echo warning >&2; while (( SECONDS < 2 )); do :; done',
      verifyTimeoutMs: 150,
    })
    assert.equal(timed.problems.length, 1)
    for (const [verifyCommand, pass] of [
      ['echo "VERIFY: PASS"; echo warning >&2', true],
      ['echo "VERIFY: FAIL"; echo "VERIFY: PASS" >&2', false],
      ['echo "VERIFY: PASS"; exit 1', false],
    ]) {
      const input = { repo: project, integration: 'base', branch: 'base', frozen: [], allowEmpty: true, verifyCommand }
      const slice = sliceChecks(input)
      const hunt = await bughuntChecks({ ...input, branch: 'fix', verified, worktree: join(project, 'missing') })
      assert.deepEqual([!slice.problems.length, !hunt.problems.length], [pass, pass])
    }
  })

  await test('only real Terraform files select the Terraform stack', async () => {
    step('touch shell-ran')
    const result = await verify(join(repo, 'verify.tf')).done
    assert.equal(result.code, 0, result.stdout)
    assert.ok(existsSync(join(repo, 'shell-ran')))
  })

  await test('rejects indirect and writable ancestors before running checks', async () => {
    const parent = join(repo, 'parent')
    mkdirSync(join(parent, 'private'), { recursive: true })
    chmodSync(join(parent, 'private'), 0o700)
    symlinkSync(parent, join(repo, 'alias'))
    step('touch unexpected')
    const alias = await verify(join(repo, 'alias/private/lock')).done
    chmodSync(parent, 0o777)
    const writable = await verify(join(parent, 'private/lock')).done
    assert.deepEqual([alias.code, writable.code], [1, 1])
    assert.ok(!existsSync(join(repo, 'unexpected')))
  })

  await test('native pinned verifier forwards the lock and only positive safe integer job counts', async () => {
    const saved = process.env
    try {
      process.env = { ...saved, PANDASTACK_VERIFY_LOCK: 'relative' }
      await assert.rejects(runVerification({ root, repo, runDir, callId: 'invalid', deadlineMs: Date.now() + 30000 }))
      for (const jobs of ['4', '0', '-2', '2.5', '9007199254740992']) {
        process.env = { ...saved, PANDASTACK_VERIFY_LOCK: lock, PANDASTACK_TEST_JOBS: jobs }
        step(`test "$PANDASTACK_TEST_JOBS" = "${jobs === '4' ? jobs : ''}"`)
        const result = await runVerification({ root, repo, runDir, callId: jobs, deadlineMs: Date.now() + 30000 })
        assert.equal(result.verdict, 'PASS')
        assert.ok(!existsSync(lock))
      }
    } finally { process.env = saved }
  })
  await test('subproject runs inside the outer lock without reacquiring it', async () => {
    rmSync(script)
    mkdirSync(join(repo, 'client'))
    writeFileSync(join(repo, 'client/package.json'), JSON.stringify({
      scripts: { test: 'test ! -e ../shared.lockdir && test -z "$PANDASTACK_VERIFY_LOCK"' }
    }))
    const result = await verify(lock).done
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /verify subproject client/)
    assert.ok(!existsSync(lock))
  })
} finally {
  for (const dir of [repo, runDir]) rmSync(dir, { recursive: true, force: true })
}
if (summary().fail) process.exitCode = 1
