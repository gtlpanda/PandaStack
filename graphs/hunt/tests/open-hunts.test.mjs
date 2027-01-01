// open-hunts.test.mjs - the two lists of open-hunts.mjs: hunts that began and did not end, and removals at work.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { beginRemoval, closeHunt, openAttempt, openHunt, openHunts, removalAtWork, waitForRemoval, waitForRemovalSync, whileRemoving, whileRemovingUnlessStopped } from '../skills/bughunt/open-hunts.mjs'
import { withNativeRepoLock } from '../skills/bughunt/native-runner.mjs'

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE
async function inFolder(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'open-hunts-')), real = Date.now
  try { return await work(root) } finally { Date.now = real; rmSync(root, { recursive: true, force: true }) }
}
const ago = ms => new Date(Date.now() - ms).toISOString()
// A clock that jumps ahead by `ms` at each look, so that no test waits a minute.
const fast = ms => { const real = Date.now; let n = 0; Date.now = () => real() + n++ * ms }

await test('a repair hunt that begins again is still one, so the next attempt closes it', () => {
  const state = mkdtempSync(join(tmpdir(), 'attempts-')), [by, first, next] = [3, 2, 1].map(n => new Date(Date.now() - n * 1000).toISOString())
  try { openHunt(state, by); openAttempt(state, first); openHunt(state, first); openAttempt(state, next); assert.deepEqual(openHunts(state), [by, next]) }
  finally { rmSync(state, { recursive: true }) }
})
await test('a hunt is open until it closes or a day has passed, and the next one clears the lapsed', () => inFolder(root => {
  assert.deepEqual(openHunts(root), [], 'nothing was written yet')
  const [lapsed, one, two] = [ago(25 * HOUR), ago(23 * HOUR), ago(0)]
  openHunt(root, lapsed); openHunt(root, one); openHunt(root, two)
  assert.deepEqual(readdirSync(join(root, 'open-hunts')).sort(), [one, two]); assert.deepEqual(openHunts(root).sort(), [one, two])
  closeHunt(root, two); assert.deepEqual(openHunts(root), [one]); assert.deepEqual(openHunts(root, Date.now() + 2 * HOUR), [])
}))
await test('closing takes the name of an open hunt and nothing else', () => inFolder(root => {
  const at = ago(0); openHunt(root, at); writeFileSync(join(root, 'ledger.json'), '{}')
  for (const name of ['../ledger.json', join(root, 'ledger.json'), '', '.', '..', undefined, null, 0, {}, []]) closeHunt(root, name)
  assert.ok(existsSync(join(root, 'ledger.json'))); assert.deepEqual(openHunts(root), [at])
}))
await test('a removal is waited for until it ends, by both kinds of waiting, and then leaves nothing', () => inFolder(async root => {
  waitForRemovalSync(root, 'pr-7'); await waitForRemoval(root)
  const end = beginRemoval(root, 'pr-7'), other = beginRemoval(root, 'pr-8'); let waited = false
  const waiting = waitForRemoval(root).then(() => { waited = true })
  end(); await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(waited, false, 'the other one is still at work')
  waitForRemovalSync(root, 'pr-7') // it is not this one's
  other(); await waiting; waitForRemovalSync(root); assert.deepEqual(readdirSync(join(root, 'hunt-cleanup')), [])
}))
await test('one checkout has one removal at a time, and the one that is refused leaves nothing', () => inFolder(root => {
  const end = beginRemoval(root, 'pr-7'), marks = () => readdirSync(join(root, 'hunt-cleanup')).length
  assert.equal(beginRemoval(root, 'pr-7'), null); assert.equal(marks(), 1)
  const other = beginRemoval(root, 'pr-8'); assert.equal(marks(), 2); other(); end()
  const next = beginRemoval(root, 'pr-7'); assert.equal(typeof next, 'function'); next(); assert.equal(marks(), 0)
}))
await test('one that never ends stops the waiting after a minute, and a hunt is refused as for any lock', () => inFolder(async root => {
  execFileSync('git', ['init', '-q', root]); const common = join(root, '.git'); beginRemoval(common, 'pr-7')
  fast(10_000); assert.throws(() => waitForRemovalSync(common, 'pr-7'), /still being removed .*hunt-cleanup/)
  fast(10_000); assert.throws(() => whileRemoving(common, 'pr-7', () => assert.fail('it ran')), /still being removed/)
  fast(10_000); await assert.rejects(whileRemovingUnlessStopped(common, 'pr-7', () => assert.fail('it ran'), () => false), /still being removed/)
  await assert.rejects(withNativeRepoLock(root, () => assert.fail('must not run')), { code: 'HUNT_LOCKED' }); assert.equal(existsSync(join(common, 'native-hunt.lock')), false)
}))
await test('a list of removals that cannot be read stops the hunt and leaves no lock', () => inFolder(async root => {
  execFileSync('git', ['init', '-q', root]); writeFileSync(join(root, '.git', 'hunt-cleanup'), 'no folder')
  await assert.rejects(withNativeRepoLock(root, () => assert.fail('it ran')), { code: 'HUNT_LOCKED' }); assert.equal(existsSync(join(root, '.git', 'native-hunt.lock')), false)
}))
await test('without a ps to ask, a removal that was killed counts until no removal can last that long', () => inFolder(root => {
  const dir = join(root, 'hunt-cleanup'), gone = spawnSync(process.execPath, ['-e', '']).pid, mark = join(dir, `${gone}-pr-7-${randomUUID()}`), path = process.env.PATH
  mkdirSync(dir); writeFileSync(mark, '')
  try {
    process.env.PATH = '/nowhere'; fast(10_000); assert.throws(() => waitForRemovalSync(root, 'pr-7'), /still being removed/)
    const then = (Date.now() - 16 * MINUTE) / 1000; utimesSync(mark, then, then); waitForRemovalSync(root, 'pr-7'); assert.deepEqual(readdirSync(dir), [])
  } finally { process.env.PATH = path }
}))
await test('a git at work is found in a folder with any name, and only the one of this repository and branch counts', () => inFolder(root => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid, { LC_ALL } = process.env, common = join(root, 'caf\u00e9 (1)'), ended = join(root, 'ended')
  const mark = (folder, key) => { const dir = join(folder, 'hunt-cleanup'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${gone}-${key}-${randomUUID()}`), '') }
  // It ends by itself, and says so in a file: this process waits without looking at anything else.
  const git = spawn(process.execPath, ['-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(ended)}, ''), 1500)`, '--', 'worktree', 'remove', '--', join(common, 'bughunt/pr-7/tree')], { stdio: 'ignore' })
  try {
    for (const locale of ['C', 'C.UTF-8']) {
      process.env.LC_ALL = locale; mark(common, 'pr-7'); assert.equal(removalAtWork(common, 'pr-7'), true, locale)
      mark(common, '7'); assert.equal(removalAtWork(common, '7'), false, 'the end of its key is not its key')
      for (const other of [join(root, 'other'), join(root, 'caf'), root]) { mark(other, 'pr-7'); assert.equal(removalAtWork(other, 'pr-7'), false, 'another repository') }
    }
    for (const [found, ...rest] of [[true, '--force', '--', 'fix'], [true, '--', 'fix'], [false, '--', 'work'], [false, '--force', 'fix']]) {
      const at = join(common, 'bughunt/pr-9', rest.pop()), other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', '--', 'worktree', 'remove', ...rest, at], { stdio: 'ignore' })
      try { mark(common, 'pr-9'); assert.equal(removalAtWork(common, 'pr-9'), found, `${rest} ${at}`) } finally { other.kill('SIGKILL') }
    }
    // Its process lives, but the machine slept: the mark is old, and the git goes on.
    const old = join(common, 'hunt-cleanup', `${process.pid}-pr-7-${randomUUID()}`), then = (Date.now() - 16 * MINUTE) / 1000; writeFileSync(old, ''); utimesSync(old, then, then)
    for (const name of readdirSync(join(common, 'hunt-cleanup'))) if (!old.endsWith(name)) rmSync(join(common, 'hunt-cleanup', name))
    assert.equal(removalAtWork(common, 'pr-7'), true, 'an old mark of a living process')
    waitForRemovalSync(common, 'pr-7'); assert.ok(existsSync(ended), 'it waited for that git')
  } finally { if (LC_ALL === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = LC_ALL; git.kill('SIGKILL') }
}))
await test('a leftover does not count: its process is gone, or it is older than any removal', () => inFolder(root => {
  const dir = join(root, 'hunt-cleanup'), gone = spawnSync(process.execPath, ['-e', '']).pid
  mkdirSync(dir); writeFileSync(join(dir, `${gone}-pr-7-${randomUUID()}`), '')
  writeFileSync(join(dir, 'no mark'), '')
  const old = join(dir, `${process.pid}-pr-7-${randomUUID()}`); writeFileSync(old, ''); const then = (Date.now() - 16 * MINUTE) / 1000; utimesSync(old, then, then)
  waitForRemovalSync(root); assert.deepEqual(readdirSync(dir), [])
}))
