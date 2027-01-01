// checkouts-stop-signal.test.mjs - a stop (Ctrl-C, `autobuild stop`) that comes while a finished hunt takes the checkouts of earlier hunts
// away ends that before the next checkout. A git that signals this process during a removal stands in for the person who stops it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { cleanAfterHunt, sweepHunts } from '../skills/bughunt/checkouts.mjs'

delete process.env.PANDASTACK_CLEAN_HUNT_TREE
const INTAKE = fileURLToPath(new URL('../skills/bughunt/intake.mjs', import.meta.url)), HOUR = 60 * 60 * 1000

async function fixture(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'checkouts-stop-')), repo = join(root, 'repo'), bin = join(root, 'bin')
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const git = (...args) => execFileSync(real, ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  try {
    mkdirSync(repo); mkdirSync(bin); git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'f@example.invalid')
    writeFileSync(join(repo, 'index.mjs'), 'export const a = 1\n'); git('add', '.'); git('commit', '-qm', 'base')
    // A finished hunt of a new branch: the real intake, and its run saved as the skill does.
    const hunt = name => {
      git('switch', '-qc', name, 'main'); writeFileSync(join(repo, 'index.mjs'), `export const a = '${name}'\n`); git('commit', '-qam', name); git('switch', '-q', 'main')
      return again(name)
    }
    const again = name => {
      const run = spawnSync(process.execPath, [INTAKE, repo, '--branch', name, '--base', 'main'], { encoding: 'utf8' }); assert.equal(run.status, 0, run.stdout + run.stderr)
      const state = dirname(run.stdout.split('\n')[0]), doc = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8'))
      const file = join(state, 'ledger.json'), result = { status: 'done', findings: [], startedAt: doc.at }
      writeFileSync(join(state, 'result.json'), JSON.stringify(result)); writeLedger(file, saveRun(readLedger(file, doc.key), doc, result, new Date().toISOString()))
      return { state, tree: join(state, 'tree') }
    }
    // From here on, git sends SIGTERM to the process that started it when it removes any checkout but `own`, and then removes it.
    const signalOnRemoval = own => {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"worktree remove -- ${own}") ;; *"worktree remove -- "*) kill -TERM $PPID ;; esac\nexec '${real}' "$@"\n`)
      chmodSync(join(bin, 'git'), 0o755); process.env.PATH = bin + delimiter + process.env.PATH
    }
    // From here on, git sends SIGTERM to the process that started it at its call number `n`, and lists all calls.
    const signalOnCall = n => {
      const calls = join(root, 'calls'); rmSync(calls, { force: true })
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${calls}'\n[ "$(wc -l < '${calls}')" -eq ${n} ] && kill -TERM $PPID\nexec '${real}' "$@"\n`)
      chmodSync(join(bin, 'git'), 0o755); return () => readFileSync(calls, 'utf8').trim().split('\n')
    }
    return await work({ hunt, again, signalOnRemoval, signalOnCall, path: bin + delimiter + process.env.PATH })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a stop that comes while the checkout of an earlier hunt is removed keeps the ones after it', () => fixture(async f => {
  const earlier = ['one', 'two', 'three'].map(f.hunt), own = f.hunt('four'), log = [], { PATH } = process.env
  let requested = false
  const onSignal = () => { requested = true } // as autobuild's own handler notes the stop
  process.on('SIGTERM', onSignal)
  try {
    f.signalOnRemoval(own.tree)
    await cleanAfterHunt(own.state, { log: line => log.push(line), stopped: () => requested, now: () => Date.now() + 2 * HOUR, random: () => 0 })
    const left = earlier.filter(h => existsSync(h.tree)).length
    for (let turn = 0; turn < 2; turn++) await new Promise(next => setImmediate(next)) // a signal not handled yet is handled here
    assert.equal(existsSync(own.tree), false, log.join('\n')); assert.equal(requested, true, `the stop came during a removal: ${log.join('\n')}`)
    assert.equal(left, 2, `BUGHUNT-F3 the stop came during the first removal of an earlier checkout, and the cleanup went on to the next ones: ${left} of 3 left`)
  } finally { process.env.PATH = PATH; process.off('SIGTERM', onSignal) }
}))
await test('one that came just before the cleanup keeps the hunt\'s own checkout, and one during a deregistration the next registration', () => fixture(async f => {
  const gone = ['one', 'two', 'three'].map(f.hunt), own = f.hunt('four'), { PATH } = process.env; let requested = false
  const onSignal = () => { requested = true }, registered = () => execFileSync('git', ['-C', own.tree, 'worktree', 'list'], { encoding: 'utf8' }).split('\n').filter(line => line.includes('prunable')).length
  for (const { state } of gone) rmSync(state, { recursive: true })
  process.on('SIGTERM', onSignal)
  try {
    spawnSync('sh', ['-c', 'kill -TERM $PPID']); await cleanAfterHunt(own.state, { stopped: () => requested })
    assert.deepEqual([requested, existsSync(own.tree), registered()], [true, true, 3])
    requested = false; f.signalOnRemoval(own.tree); await sweepHunts(dirname(own.state), null, { stopped: () => requested })
    assert.deepEqual([requested, registered()], [true, 2])
  } finally { process.env.PATH = PATH; process.off('SIGTERM', onSignal) }
}))
await test('one that comes while the checkout is proved keeps it, whichever call of git it meets', () => fixture(async f => {
  const { PATH } = process.env, sweep = { now: () => Date.now() + 2 * HOUR, random: () => 0 }; let requested = false, n = 0
  const onSignal = () => { requested = true }, own = f.hunt('own'), other = f.hunt('other'), removal = call => / worktree remove -- /.test(call)
  const ways = { own: [own, log => cleanAfterHunt(own.state, { log, stopped: () => requested })], other: [other, log => sweepHunts(dirname(other.state), 'own', { log, stopped: () => requested, ...sweep })] }
  process.on('SIGTERM', onSignal)
  try {
    process.env.PATH = f.path
    for (const [name, [h, clean]] of Object.entries(ways)) {
      // Call 0 never comes: this one removes it and shows how many calls come before. The next intake makes it again.
      const calls = f.signalOnCall(0); requested = false; await clean(() => {}); const before = calls().findIndex(removal); assert.ok(before > 5 && !existsSync(h.tree), `${name} ${before}`)
      process.env.PATH = PATH; f.again(name); process.env.PATH = f.path
      for (const at of [1, Math.floor(before / 2), before - 1, before]) {
        const seen = f.signalOnCall(at), log = []; requested = false; await clean(line => log.push(line)); n++
        assert.deepEqual([requested, existsSync(h.tree), seen().some(removal)], [true, true, false], `${name}: call ${at} of ${before}, ${seen()[at - 1]}\n${log.join('\n')}`)
      }
    }
    assert.equal(n, 8)
  } finally { process.env.PATH = PATH; process.off('SIGTERM', onSignal) }
}))
