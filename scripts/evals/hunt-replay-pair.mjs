// Run a planned replay one version at a time. A step is admitted only after its hold is saved, and a decline ends its
// item for both versions, now and in every later replay.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { SIDES, replayHold, replayHolds } from './hunt-replay-plan.mjs'

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
const makeFolder = (path, recursive = false) => mkdirSync(path, { recursive, mode: 0o700 })
const notStarted = skipped => ({ finished: false, declined: false, skipped })

// One replay at a time per user: two could start the two versions of one item blind of each other.
async function withLock(state, fn) {
  makeFolder(state, true)
  const lock = join(state, 'lock')
  try { makeFolder(lock) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`Another replay is running, or one was killed. If none is running, remove ${lock}`)
  }
  try { return await fn() } finally { rmSync(lock, { recursive: true }) }
}

async function withStopSignals(fn) {
  let received = null
  const handlers = STOP_SIGNALS.map(signal => [signal, () => { received ??= signal }])
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    const result = await fn(() => received !== null)
    await setImmediate() // a signal that arrived during the last synchronous step
    return { ...result, signal: received }
  } finally { for (const [signal, handler] of handlers) process.off(signal, handler) }
}

// One file per branch. `pending` is written before a step is sent, so a killed replay leaves its item held.
function holdStore(state) {
  makeFolder(join(state, 'holds'), true)
  const holds = replayHolds(state)
  const file = ({ branchKey }) => join(state, 'holds', `${branchKey}.json`)
  const row = ({ branchKey, target }, status) => ({ branchKey, head: target.head, status })
  const write = (path, value, flag) => writeFileSync(path, JSON.stringify(value), { flag, mode: 0o600, flush: true })
  return {
    reason: item => replayHold(item, holds),
    open: item => write(file(item), row(item, 'pending'), 'wx'),
    keep(item, status) {
      holds.push(row(item, status))
      write(`${file(item)}.tmp`, row(item, status), 'w')
      renameSync(`${file(item)}.tmp`, file(item))
    },
    release: item => rmSync(file(item)),
  }
}

// Runs one item in `order`. The second version starts only after the first one's answer is known and is not a decline.
async function replayItem(item, order, { store, steps, stopped, run, folders }) {
  const arms = {}
  let open = false
  for (const side of order) {
    if (stopped()) { arms[side] = notStarted('stopped'); continue }
    let admitted = false, declined = false
    const admit = () => {
      if (admitted || declined || stopped() || steps.used >= steps.max) throw new Error('Replay dispatch is not permitted')
      if (!open) store.open(item)
      open = admitted = true
      steps.used++
    }
    const decline = () => { declined = true; store.keep(item, 'declined') }
    const { workspace, logs } = folders(side)
    let arm
    try { arm = await run(item, side, { workspace, logs, stopped, admit, decline }) }
    catch (error) { arm = { error: error.message } }
    finally { rmSync(workspace, { force: true, recursive: true }) }
    arms[side] = { ...arm, finished: arm.finished === true && admitted && !declined, declined }
    if (arms[side].finished) continue
    // Whether the provider declined is unknown unless the arm says it answered.
    const unknown = admitted && !declined && arm.answered !== true
    if (unknown) store.keep(item, 'pending')
    if (unknown || declined) open = false
    const why = declined ? 'the other version was declined' : 'the other version did not finish'
    for (const other of SIDES) arms[other] ??= notStarted(why)
    break
  }
  if (open) store.release(item)
  return arms
}

/**
 * Runs every planned item and returns {results, steps, signal}. `prepare({work, stopped})` runs once, and only when there
 * is something to replay. `run(item, side, {workspace, logs, stopped, admit, decline})` replays one version: it calls
 * `admit()` right before the step is sent and `decline()` as soon as a decline is read. It returns `finished`, `answered`
 * (the provider's answer is known not to be a decline) and `endRun` (why nothing more can be sent, such as a usage limit).
 */
export async function runReplayPairs(plan, run, prepare = () => {}) {
  const { out, state, items, options } = plan
  return withLock(state, () => withStopSignals(async stopped => {
    const store = holdStore(state), steps = { used: 0, max: options.maxSteps }, results = []
    makeFolder(out)
    const work = join(out, 'work')
    makeFolder(work)
    try {
      if (items.some(item => !item.skip && !store.reason(item))) await prepare({ work, stopped })
      let started = 0, ended = null
      for (const [index, item] of items.entries()) {
        const skip = item.skip ?? store.reason(item) ?? (stopped() ? 'stopped' : ended)
        const folders = side => {
          const logs = join(out, `${index + 1}-${side}`)
          makeFolder(logs)
          return { logs, workspace: join(work, 'arm') }
        }
        // The version that goes first alternates, so time of day favours neither.
        const order = started % 2 ? [...SIDES].reverse() : SIDES
        const arms = skip ? Object.fromEntries(SIDES.map(side => [side, notStarted(skip)]))
          : await replayItem(item, order, { store, steps, stopped, run, folders })
        if (!skip) started++
        ended ??= SIDES.map(side => arms[side].endRun).find(Boolean) ?? null
        results.push({ hunt: item.hunt, finding: item.findingId, skip, first: skip ? null : order[0], old: arms.old, new: arms.new })
        writeFileSync(join(out, 'pairs.json'), JSON.stringify(results, null, 2), { mode: 0o600 })
      }
      return { results, steps: steps.used }
    } finally { rmSync(work, { force: true, recursive: true }) }
  }))
}
