// open-hunts.mjs - who still needs a hunt's checkout, and whether one is being removed right now.
// <state dir>/open-hunts/<time of its intake>: a hunt that began. Two hunts of one branch read the same checkout, so the first to end must
// not take it. Only the hunt's own end closes it, because all else in the state dir can be another hunt's by then; one that crashed lapses
// after a day. A Claude hunt run by hand knows itself only by the result.json there, so beside another one by hand it can close that one.
// The mark of a repair hunt says `attempt`: a branch has one at a time, so the next one closes it.
// <git common dir>/hunt-cleanup/<pid>-<key>-<id>: a removal at work. A hunt writes its mark or takes its lock first and then looks here, and a
// removal writes its file first and then looks for those, so one of the two always sees the other. One whose process is gone counts only
// while its git is at work, or for 15 minutes where ps cannot tell, so a removal that was killed stops no later hunt for good.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DAY_MS = 24 * 60 * 60 * 1000, REMOVAL_LIMIT_MS = 15 * 60 * 1000, ATTEMPT = 'attempt'
const hunts = stateDir => join(stateDir, 'open-hunts'), removals = common => join(common, 'hunt-cleanup')
function names(dir) {
  try { return readdirSync(dir) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
}
export function processGone(pid) {
  try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' }
}

// By its own time alone: what another hunt writes meanwhile is not judged by an earlier look.
const lapsed = (at, now = Date.now()) => !(now - Date.parse(at) < DAY_MS)

export function openHunt(stateDir, at) {
  for (const name of names(hunts(stateDir))) if (lapsed(name)) closeHunt(stateDir, name)
  mkdirSync(hunts(stateDir), { recursive: true })
  writeFileSync(join(hunts(stateDir), at), '', { flag: 'a' }) // one that is there keeps what it says
}
// The hunt that began at `at` is a repair hunt. Ones before it are over, however they ended: it takes their fix worktree.
export function openAttempt(stateDir, at) {
  const isAttempt = name => { try { return readFileSync(join(hunts(stateDir), name), 'utf8') === ATTEMPT } catch (e) { if (e.code === 'ENOENT') return false; throw e } }
  for (const name of names(hunts(stateDir))) if (isAttempt(name)) closeHunt(stateDir, name)
  writeFileSync(join(hunts(stateDir), at), ATTEMPT)
}
// `at` can come from a result file, so only a name that is there is removed.
export function closeHunt(stateDir, at) {
  if (names(hunts(stateDir)).includes(at)) rmSync(join(hunts(stateDir), at), { force: true })
}
// The intake times of the hunts that began in the last day and did not end.
export const openHunts = (stateDir, now = Date.now()) => names(hunts(stateDir)).filter(at => !lapsed(at, now))

// Says that this process removes the checkout of `key`, until the function it returns is called. Null when another removal of it is at work:
// Git deletes the registration last, by the id it read at its start, so the slower of two would delete one that a new checkout got meanwhile.
export function beginRemoval(common, key) {
  const name = `${process.pid}-${key}-${randomUUID()}`, file = join(removals(common), name), end = () => rmSync(file, { force: true })
  mkdirSync(removals(common), { recursive: true })
  writeFileSync(file, '')
  if (!removalAtWork(common, key, name)) return end
  end()
  return null
}
// Whether a removal that was killed left its git at work, or null where ps cannot tell. ps can print any letter outside ASCII in another
// way, so only the plain parts of the path are compared.
function gitStillRemoves(common, key) {
  const path = join(common, 'bughunt', key).split(/[^ -~]+/).map(part => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.+')
  const { status, stdout } = spawnSync('ps', ['-A', '-ww', '-o', 'args='], { encoding: 'utf8', maxBuffer: 64 << 20 })
  return status !== 0 ? null : new RegExp(` worktree remove (--force )?-- ${path}/(tree|fix)`).test(stdout)
}
// Git may take ten minutes for one removal. An older file is a leftover, unless its git is seen at work.
export function removalAtWork(common, only, except) {
  return names(removals(common)).filter(name => name !== except).some(name => {
    const file = join(removals(common), name), [, pid, key] = /^(\d+)-(.+)-[0-9a-f-]{36}$/.exec(name) ?? []
    if (only !== undefined && key !== only) return false
    const recent = () => Date.now() - statSync(file).mtimeMs < REMOVAL_LIMIT_MS
    try {
      if (pid && !processGone(Number(pid)) && recent()) return true
      if (pid && (gitStillRemoves(common, key) ?? recent())) return true
    } catch (e) { if (e.code !== 'ENOENT') throw e }
    rmSync(file, { force: true })
    return false
  })
}
// Nobody waits for a removal: it takes about a second, and a wait would have to answer a stop. Who needs that checkout is refused.
export const beingRemoved = common => `the checkout of an earlier hunt of this branch is being removed (${removals(common)}); start again in a moment`
// Runs `work`, a removal, as the only one for `key`.
export function removeAlone(common, key, work) {
  const end = beginRemoval(common, key)
  if (!end) throw new Error(beingRemoved(common))
  try { return work() } finally { end() }
}
