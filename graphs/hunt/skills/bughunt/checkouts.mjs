// checkouts.mjs - takes the checkout a finished hunt read (<git common dir>/bughunt/<key>/tree) away. Every hunt makes one, and nothing
// else removed them but `pandastack gc`, which someone has to think of. The proof and the removal are gc's own (scripts/gc.mjs settle):
// nothing changed, untracked or ignored in it, a commit something else still holds, nobody working there, and no --force.
//   node checkouts.mjs <state dir> [<fill state dir>]   after the report of a hunt, or of a fill, run by hand
// PANDASTACK_CLEAN_HUNT_TREE=0 turns it off.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deliverSignals } from '../../../autobuild/tool/lib/proc.mjs'
import { git } from '../../../build/skills/build-app/driver/proc.mjs'
import { PROVIDERS, readLedger } from '../../../../core/skills/findings/findings.mjs'
import { awaitingFill, fillLedgerPath, readFillAttempts } from './lens-providers.mjs'
import { beginRemoval, closeHunt, openHunts } from './open-hunts.mjs'

const SWEEP_QUIET_MS = 60 * 60 * 1000, SWEEP_LIMIT_MS = 20 * 1000, DECLINE_MS = 24 * 60 * 60 * 1000
const off = () => process.env.PANDASTACK_CLEAN_HUNT_TREE === '0'

// Why a hunt may still need its checkout, or null when it is over: a run was saved since its latest intake, its own or a fill's, and
// every hunt that began here has ended. A saved one still runs its tests again; an hour later it counts as ended, in case it crashed.
// Every hunt and every fill starts with an intake. Steps left to another provider keep the checkout for a day, as long as gc would:
// that provider's own intake makes it again after that. A step that was declined is open only until a later run at this commit finished.
function stillNeeded(stateDir, intake, now) {
  const ledger = readLedger(join(stateDir, 'ledger.json'), intake.key), { head } = intake.target
  const fills = PROVIDERS.map(name => fillLedgerPath(stateDir, head, name)).filter(file => existsSync(file)).map(file => readLedger(file, intake.key))
  const runs = [ledger, ...fills].flatMap(l => l.runs), saved = runs.filter(run => run.head === head)
  const last = Math.max(...saved.map(run => Date.parse(run.at)))
  if (!(last >= Date.parse(intake.at))) return 'hunt-not-over'
  if (openHunts(stateDir, now).some(at => !runs.some(run => run.startedAt === at && now - Date.parse(run.at) >= SWEEP_QUIET_MS))) return 'another-hunt-open'
  if (now - last >= DECLINE_MS) return null
  const finished = Math.max(...saved.filter(run => run.status === 'done').map(run => Date.parse(run.at)))
  if (saved.some(run => run.status !== 'done' && run.declined && Date.parse(run.at) > finished)) return 'declined-step-open'
  // Whether another provider is installed here does not matter: the step may be taken from a session with another home.
  return awaitingFill(ledger, stateDir, readFillAttempts(stateDir), () => true).some(line => line.startsWith('HUNT: awaiting ')) ? 'fill-open' : null
}

// 'removed', or the reason the checkout stays. null: there is none.
async function clean(stateDir, quietMs, now, stopped) {
  const path = join(stateDir, 'tree')
  if (!existsSync(path)) return null
  const intake = JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8'))
  // Asked before the proof, which takes about a second, and again after it: a new hunt may have begun by then, or a stop come.
  const keep = () => stopped() ? 'stopped' : stillNeeded(stateDir, JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8')), now())
  const needed = keep()
  if (needed) return needed
  const { holdsNativeRepoLock } = await import('./native-runner.mjs')
  const { settle } = await import('../../../../scripts/gc.mjs')
  // Not the hunt lock itself: one that a kill leaves behind stops every later hunt.
  const lock = holdsNativeRepoLock(intake.repo) ? 'held' : 'free'
  return settle({ path, key: basename(stateDir) }, new Set(), { recordedRoot: () => intake.repo, lock, quietMs, keep, lastLook: async () => { await deliverSignals(); return keep() }, now }, true)
}

// A hunt's checkout that someone deleted, or whose removal was killed near its end, leaves its registration, which Git itself drops only
// after months. Each goes by its own path, never with `prune` (see analysisTree in intake.mjs), and not while a hunt is about to make it.
function dropRegistration(common, path) {
  const [, hunts, key] = /^(.*\/bughunt)\/([^/]+)\/(?:tree|fix)$/.exec(path) ?? []
  if (hunts !== join(common, 'bughunt') || existsSync(path)) return
  const end = beginRemoval(common, key)
  if (!end) return
  try { if (!openHunts(join(hunts, key)).length) git(common, ['worktree', 'remove', '--', path]) } finally { end() }
}
const registered = common => git(common, ['worktree', 'list', '--porcelain']).stdout.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9))

// The checkouts that a crash, or a hunt nobody finished, left under other keys. It starts anywhere in the list, so the ones that stay
// do not take the whole time of every sweep.
export async function sweepHunts(hunts, except, { log = () => {}, stopped = () => false, now = Date.now, random = Math.random } = {}) {
  if (off()) return
  const end = now() + SWEEP_LIMIT_MS
  let removed = 0
  try {
    const keys = readdirSync(hunts).filter(key => key !== except && existsSync(join(hunts, key, 'tree')))
    const first = Math.floor(random() * keys.length)
    for (const key of [...keys.slice(first), ...keys.slice(0, first)]) {
      await deliverSignals() // a stop that came while Git blocked this process
      if (now() >= end || stopped()) break
      try {
        // The full proof takes about a second, so a hunt that changed lately is passed over before it.
        if (now() - lstatSync(join(hunts, key, 'intake.json')).ctimeMs < SWEEP_QUIET_MS) continue
        if (await clean(join(hunts, key), SWEEP_QUIET_MS, now, stopped) === 'removed') removed++
      } catch { /* A hunt that cannot be read stays, and gc says why. */ }
    }
  } catch (error) { log(`note: the checkouts of earlier hunts were not looked at: ${error.message}`) }
  try { for (const path of registered(dirname(hunts))) { await deliverSignals(); if (now() >= end || stopped()) break; dropRegistration(dirname(hunts), path) } }
  catch (error) { log(`note: the registrations of deleted checkouts were not looked at: ${error.message}`) }
  if (removed) log(`note: removed the checkout of ${removed} earlier finished hunt(s); their reports stay`)
}

// Closes the hunt whose result is in `resultIn`: the state dir, or the folder of a fill. Another one may still run.
function closeEnded(stateDir, resultIn = stateDir) {
  const file = join(resultIn, 'result.json')
  if (!existsSync(file)) return
  let result = null
  try { result = JSON.parse(readFileSync(file, 'utf8')) } catch { /* It names no hunt; that one's mark lapses by itself. */ }
  closeHunt(stateDir, result?.startedAt)
}

// After a hunt: its own checkout, then the ones earlier hunts left. It never fails the hunt. Who stops a hunt does not wait for
// this: a later hunt does it. startedAt: the hunt that ends, from one that knows it, or null when it has closed itself; left out, its result
// says it (resultIn, see closeEnded).
export async function cleanAfterHunt(stateDir, { log = () => {}, startedAt, resultIn, stopped = () => false, ...sweep } = {}) {
  if (off()) return
  const path = join(stateDir, 'tree')
  try {
    if (startedAt) closeHunt(stateDir, startedAt); else if (startedAt !== null) closeEnded(stateDir, resultIn)
    await deliverSignals()
    if (stopped()) return
    const result = await clean(stateDir, 0, sweep.now ?? Date.now, stopped)
    if (result === 'removed') log(`note: removed the hunt's checkout ${path}; its report and ledger stay`)
    else if (result) log(`note: kept the hunt's checkout ${path}: ${result}`)
  } catch (error) { log(`note: kept the hunt's checkout ${path}: ${error.message}`) }
  await sweepHunts(dirname(stateDir), basename(stateDir), { log, stopped, ...sweep })
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [stateDir, resultIn, ...more] = process.argv.slice(2)
  if (!stateDir || more.length) { console.error('usage: checkouts.mjs <state dir> [<fill state dir>]'); process.exitCode = 2 }
  else cleanAfterHunt(stateDir, { log: console.log, resultIn }) // not awaited: what it imports later imports this module
}
