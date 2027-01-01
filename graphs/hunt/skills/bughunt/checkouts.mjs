// checkouts.mjs - takes the checkout a finished hunt read (<git common dir>/bughunt/<key>/tree) away. Every hunt makes one, and nothing
// else removed them but `pandastack gc`, which someone has to think of. The proof and the removal are gc's own (scripts/gc.mjs settle):
// nothing changed, untracked or ignored in it, a commit something else still holds, nobody working there, and no --force.
//   node checkouts.mjs <state dir>   after the report of a hunt run by hand
// PANDASTACK_CLEAN_HUNT_TREE=0 turns it off.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROVIDERS, readLedger } from '../../../../core/skills/findings/findings.mjs'
import { awaitingFill, fillLedgerPath, readFillAttempts } from './lens-providers.mjs'
import { beginRemoval, closeHunt, openHunts } from './open-hunts.mjs'

const SWEEP_QUIET_MS = 60 * 60 * 1000, SWEEP_LIMIT_MS = 20 * 1000, DECLINE_MS = 24 * 60 * 60 * 1000
const off = () => process.env.PANDASTACK_CLEAN_HUNT_TREE === '0'

// Why a hunt may still need its checkout, or null when it is over: a run was saved since its latest intake, its own or a fill's, and
// every hunt that began here has ended or saved its run. Every hunt and every fill starts with an intake. Steps left to another provider
// keep the checkout for a day, as long as gc would: that provider's own intake makes it again after that.
function stillNeeded(stateDir, intake, now) {
  const ledger = readLedger(join(stateDir, 'ledger.json'), intake.key), { head } = intake.target
  const fills = PROVIDERS.map(name => fillLedgerPath(stateDir, head, name)).filter(file => existsSync(file)).map(file => readLedger(file, intake.key))
  const runs = [ledger, ...fills].flatMap(l => l.runs), saved = runs.filter(run => run.head === head)
  const last = Math.max(...saved.map(run => Date.parse(run.at)))
  if (!(last >= Date.parse(intake.at))) return 'hunt-not-over'
  if (openHunts(stateDir, now).some(at => !runs.some(run => run.startedAt === at))) return 'another-hunt-open'
  if (now - last >= DECLINE_MS) return null
  if (saved.some(run => run.status !== 'done' && run.declined)) return 'declined-step-open'
  return awaitingFill(ledger, stateDir, readFillAttempts(stateDir)).some(line => line.startsWith('HUNT: awaiting ')) ? 'fill-open' : null
}

// 'removed', or the reason the checkout stays. null: there is none.
async function clean(stateDir, quietMs, now) {
  const path = join(stateDir, 'tree')
  if (!existsSync(path)) return null
  const intake = JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8'))
  // Asked before the proof, which takes about a second, and again after it: a new hunt may have begun by then.
  const keep = () => stillNeeded(stateDir, JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8')), now())
  const needed = keep()
  if (needed) return needed
  const { holdsNativeRepoLock } = await import('./native-runner.mjs')
  const { settle } = await import('../../../../scripts/gc.mjs')
  const { huntLocks } = await import('./activity.mjs')
  const common = dirname(dirname(stateDir)), end = beginRemoval(common)
  try {
    // Not the hunt lock itself: one that a kill leaves behind stops every later hunt. A hunt that takes it from here on waits for the end.
    if (!holdsNativeRepoLock(intake.repo) && huntLocks(common).length) return 'hunt-lock'
    return await settle({ path, key: basename(stateDir) }, new Set(), { recordedRoot: () => intake.repo, held: true, quietMs, keep, now }, true)
  } finally { end() }
}

// The checkouts that a crash, or a hunt nobody finished, left under other keys. It starts anywhere in the list, so the ones that stay
// do not take the whole time of every sweep.
export async function sweepHunts(hunts, except, { log = () => {}, stopped = () => false, now = Date.now, random = Math.random } = {}) {
  if (off()) return
  let removed = 0
  try {
    const keys = readdirSync(hunts).filter(key => key !== except && existsSync(join(hunts, key, 'tree')))
    const first = Math.floor(random() * keys.length), end = now() + SWEEP_LIMIT_MS
    for (const key of [...keys.slice(first), ...keys.slice(0, first)]) {
      if (now() >= end || stopped()) break
      try {
        // The full proof takes about a second, so a hunt that changed lately is passed over before it.
        if (now() - lstatSync(join(hunts, key, 'intake.json')).ctimeMs < SWEEP_QUIET_MS) continue
        if (await clean(join(hunts, key), SWEEP_QUIET_MS, now) === 'removed') removed++
      } catch { /* A hunt that cannot be read stays, and gc says why. */ }
    }
  } catch (error) { log(`note: the checkouts of earlier hunts were not looked at: ${error.message}`) }
  if (removed) log(`note: removed the checkout of ${removed} earlier finished hunt(s); their reports stay`)
}

// The intake time of the hunt that ends here, from the result it left in the state dir. A Codex hunt says its own.
function resultStart(stateDir) {
  const file = join(stateDir, 'result.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))?.startedAt : undefined
}
// After a hunt: its own checkout, then the ones earlier hunts left. It never fails the hunt. Who stops a hunt does not wait for
// this: a later hunt does it.
export async function cleanAfterHunt(stateDir, { log = () => {}, startedAt, stopped = () => false, ...sweep } = {}) {
  if (off()) return
  const path = join(stateDir, 'tree')
  try {
    closeHunt(stateDir, startedAt ?? resultStart(stateDir))
    if (stopped()) return
    const result = await clean(stateDir, 0, sweep.now ?? Date.now)
    if (result === 'removed') log(`note: removed the hunt's checkout ${path}; its report and ledger stay`)
    else if (result) log(`note: kept the hunt's checkout ${path}: ${result}`)
  } catch (error) { log(`note: kept the hunt's checkout ${path}: ${error.message}`) }
  await sweepHunts(dirname(stateDir), basename(stateDir), { log, stopped, ...sweep })
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.length !== 3) { console.error('usage: checkouts.mjs <state dir>'); process.exitCode = 2 }
  else cleanAfterHunt(process.argv[2], { log: console.log }) // not awaited: what it imports later imports this module
}
