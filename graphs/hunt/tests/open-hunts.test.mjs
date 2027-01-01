// open-hunts.test.mjs - the two lists of open-hunts.mjs: hunts that began and did not end, and removals at work.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { beginRemoval, closeHunt, openHunt, openHunts, waitForRemoval, waitForRemovalSync } from '../skills/bughunt/open-hunts.mjs'
import { withNativeRepoLock } from '../skills/bughunt/native-runner.mjs'

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE
async function inFolder(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'open-hunts-')), real = Date.now
  try { return await work(root) } finally { Date.now = real; rmSync(root, { recursive: true, force: true }) }
}
const ago = ms => new Date(Date.now() - ms).toISOString()
// A clock that jumps ahead by `ms` at each look, so that no test waits a minute.
const fast = ms => { const real = Date.now; let n = 0; Date.now = () => real() + n++ * ms }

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
  waitForRemovalSync(root); await waitForRemoval(root)
  const end = beginRemoval(root), other = beginRemoval(root); let waited = false
  const waiting = waitForRemoval(root).then(() => { waited = true })
  end(); await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(waited, false, 'the other one is still at work')
  other(); await waiting; waitForRemovalSync(root); assert.deepEqual(readdirSync(join(root, 'hunt-cleanup')), [])
}))
await test('one that never ends stops the waiting after a minute, and a hunt is refused as for any lock', () => inFolder(async root => {
  execFileSync('git', ['init', '-q', root]); const common = join(root, '.git'); beginRemoval(common)
  fast(10_000); assert.throws(() => waitForRemovalSync(common), /still being removed .*hunt-cleanup/)
  await assert.rejects(withNativeRepoLock(root, () => assert.fail('must not run')), { code: 'HUNT_LOCKED' }); assert.equal(existsSync(join(common, 'native-hunt.lock')), false)
}))
await test('a leftover does not count: its process is gone, or it is older than any removal', () => inFolder(root => {
  const dir = join(root, 'hunt-cleanup'), gone = spawnSync(process.execPath, ['-e', '']).pid
  mkdirSync(dir); writeFileSync(join(dir, `${gone}-a`), '')
  const old = join(dir, `${process.pid}-b`); writeFileSync(old, ''); const then = (Date.now() - 16 * MINUTE) / 1000; utimesSync(old, then, then)
  waitForRemovalSync(root); assert.deepEqual(readdirSync(dir), [])
}))
