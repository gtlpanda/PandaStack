import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { sliceChecks, bughuntChecks } from '../graphs/build/skills/build-app/driver/checks.mjs'
import { chmodSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { REPO as root, test, summary } from '../scripts/workflow-harness.mjs'
import { runVerification } from '../graphs/dev/skills/dev/host-verify.mjs'

const repo = realpathSync(mkdtempSync(join(tmpdir(), 'verify lock-')))
const runDir = mkdtempSync(join(root, '.lock-runs-'))
const lock = join(repo, 'shared.lockdir')
const script = join(repo, 'scripts/test.sh')
mkdirSync(join(repo, 'scripts'))
const step = body => writeFileSync(script, '#!/bin/bash\n' + body + '\n', { mode: 0o755 })
function verify(path, role = '') {
  const env = { ...process.env, PANDASTACK_VERIFY_LOCK: path, ROLE: role,
    VERIFY_EVIDENCE_DIR: mkdtempSync(join(runDir, 'evidence-')), VERIFY_CAPTURE_SESSION: undefined }
  let output = ''
  const done = new Promise(resolve => {
    const child = execFile('/bin/bash', [join(root, 'core/skills/verify/verify.sh'), repo],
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
    const first = verify(lock, 'first')
    let second, next
    try {
      await until(() => existsSync(join(repo, 'ready')))
      second = verify(lock, 'second')
      next = verify(lock, 'next')
      await until(() => next.output().includes('Waiting for verification lock'))
      await until(() => second.output().includes('Waiting for verification lock') || existsSync(join(repo, 'second')))
      assert.equal((await verify(lock + '-other', 'third').done).code, 0)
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
