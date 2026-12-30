// Run a planned replay one version at a time. A step is admitted only after its hold is saved, and a decline ends its
// item for both versions, now and in every later replay.
import { chmodSync, cpSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { SIDES, replayHold, replayHolds } from './hunt-replay-plan.mjs'

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
const makeFolder = (path, recursive = false) => mkdirSync(path, { recursive, mode: 0o700 })
const notStarted = skipped => ({ finished: false, declined: false, unwritten: null, skipped })
const OTHER = { declined: 'the other version was declined', unwritten: 'the other version wrote no test' }

// A step may leave folders without write permission, whose files cannot be removed before it is given back. Links are not
// followed: they lead to the shared packages.
function makeRemovable(folder) {
  chmodSync(folder, 0o700)
  for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) makeRemovable(join(folder, entry.name))
}
function removeFolder(folder) {
  try { rmSync(folder, { force: true, recursive: true }) }
  catch {
    makeRemovable(folder)
    rmSync(folder, { force: true, recursive: true })
  }
}

// One replay at a time per user: two could start the two versions of one item blind of each other. The lock is also the
// replay's private folder: the host runs the copied versions and reads the hunt's files there, so no step may write in it.
async function withLock(state, fn) {
  makeFolder(state, true)
  const lock = join(state, 'lock')
  try { makeFolder(lock) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`Another replay is running, or one was killed. If none is running, remove ${lock} (its logs are in ${join(lock, 'out')})`)
  }
  try { return await fn(lock) } finally { removeFolder(lock) }
}

// A step may be able to write in --out, so nothing is put there before the last one has ended.
function publish(logs, out, state) {
  try {
    makeFolder(out)
    cpSync(logs, out, { recursive: true, verbatimSymlinks: true })
  } catch (error) {
    const kept = join(state, `out-${Date.now()}`)
    renameSync(logs, kept)
    throw new Error(`Cannot write ${out}: ${error.message}. The logs are in ${kept}`)
  }
}

// A signal that arrives during synchronous work, such as a clone, reaches its handler only when the event loop looks for
// it. Twice, because the first turn may already be past that point.
export async function letSignalsIn() {
  await setImmediate()
  await setImmediate()
}

// The one owner of a stop: its handlers are there before the first file is made and until the last one is gone.
async function withStopSignals(fn) {
  let received = null
  const handlers = STOP_SIGNALS.map(signal => [signal, () => { received ??= signal }])
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try { return await fn(() => received) }
  finally { for (const [signal, handler] of handlers) process.off(signal, handler) }
}

// One file per branch and commit, which are its name, so a damaged one still says what it holds. `pending` is written
// before a step is sent, so a killed replay leaves its item held.
function holdStore(state) {
  makeFolder(join(state, 'holds'), true)
  const holds = replayHolds(state)
  const file = ({ branchKey, target }) => join(state, 'holds', `${branchKey}-${target.head}.json`)
  // Whole or not at all: a hold that could not be saved leaves nothing, because its step is not sent.
  const row = (item, status) => ({ branchKey: item.branchKey, head: item.target.head, status, file: file(item) })
  const save = (item, status) => {
    const path = file(item)
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(row(item, status)), { mode: 0o600, flush: true })
      renameSync(`${path}.tmp`, path)
    } catch (error) { rmSync(`${path}.tmp`, { force: true }); throw error }
  }
  return {
    reason: item => replayHold(item, holds),
    open: item => save(item, 'pending'),
    // Held in this replay even if it cannot be saved. The file then still says `pending`.
    keep(item, status) {
      holds.push(row(item, status))
      save(item, status)
    },
    release: item => rmSync(file(item)),
  }
}

// Runs one item in `order`. The second version starts only after the first one's answer is known, is not a decline and
// comes with a test.
async function replayItem(item, order, { store, steps, stopped, run, folders }) {
  const arms = {}
  let open = false
  for (const side of order) {
    await letSignalsIn()
    if (stopped()) { arms[side] = notStarted('stopped'); continue }
    let admitted = false, held = null, unwritten = null
    const admit = () => {
      if (admitted || held || stopped() || steps.used >= steps.max) throw new Error('Replay dispatch is not permitted')
      if (!open) store.open(item)
      open = admitted = true
      steps.used++
    }
    const retract = () => { admitted = false; steps.used-- }
    const hold = status => { held = status; store.keep(item, status) }
    const decline = () => hold('declined')
    const leaveOut = reason => { unwritten = reason; hold('unwritten') }
    const { workspace, logs } = folders(side)
    let arm
    try { arm = await run(item, side, { workspace, logs, stopped, admit, retract, decline, leaveOut }) }
    catch (error) { arm = { error: error.message } }
    // The answer stands without a clean-up, but the next step needs an empty folder.
    try { removeFolder(workspace) }
    catch (error) { arm = { ...arm, endRun: `a private copy cannot be removed: ${error.message}` } }
    await letSignalsIn()
    if (!admitted && stopped()) { arms[side] = notStarted('stopped'); continue }
    arms[side] = { ...arm, finished: arm.finished === true && admitted && !held, declined: held === 'declined', unwritten }
    if (arms[side].finished) continue
    // Whether the provider declined is unknown unless the arm says it answered.
    const unknown = admitted && !held && arm.answered !== true
    if (unknown) store.keep(item, 'pending')
    if (unknown || held) open = false
    const why = OTHER[held] ?? 'the other version did not finish'
    for (const other of SIDES) arms[other] ??= notStarted(why)
    break
  }
  if (open) store.release(item)
  return arms
}

/**
 * Runs every planned item and returns {results, steps, signal}. `prepare({work, stopped})` runs once, and only when there
 * is something to replay. `run(item, side, {workspace, logs, stopped, admit, retract, decline, leaveOut})` replays one version: it
 * calls `letSignalsIn()` and `admit()` right before the step is sent, `retract()` if it is then not sent, and as soon as the
 * answer is read `decline()` for a decline or `leaveOut(reason)` for one without a test. It returns `finished`, `answered`
 * (the provider's answer is known not to be a decline) and `endRun` (why nothing more can be sent, such as a usage limit).
 * `summary({results, steps, signal})` is what result.json holds. A stop before the first step leaves no --out behind.
 * An error it throws has `stepsSent`.
 */
export async function runReplayPairs(plan, run, prepare = () => {}, summary = outcome => outcome) {
  const { out, state, items, options } = plan
  const steps = { used: 0, max: options.maxSteps }
  const replay = stoppedBy => withLock(state, async folder => {
    const stopped = () => stoppedBy() !== null
    const store = holdStore(state), results = []
    // --out must be a folder that can be made, checked before anything is sent.
    makeFolder(out)
    rmdirSync(out)
    const work = join(folder, 'work'), saved = join(folder, 'out')
    makeFolder(work)
    makeFolder(saved)
    const write = (name, value) => writeFileSync(join(saved, name), JSON.stringify(value, null, 2), { mode: 0o600 })
    try {
      if (items.some(item => !item.skip && !store.reason(item))) {
        try { await prepare({ work, stopped }) }
        catch (error) {
          // Ctrl-C also ends the git process of a copy, which then looks like a failed copy.
          await letSignalsIn()
          if (!stopped()) throw error
        }
      }
      let started = 0, ended = null
      for (const [index, item] of items.entries()) {
        const skip = item.skip ?? store.reason(item) ?? (stopped() ? 'stopped' : ended)
        const folders = side => {
          const logs = join(saved, `${index + 1}-${side}`)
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
        write('pairs.json', results)
      }
      // The last look at the signals: a later one has nothing left to stop, so the record, --out and exit code agree.
      await letSignalsIn()
      const outcome = { results, steps: steps.used, signal: stoppedBy() }
      write('result.json', summary(outcome))
      return outcome
    } finally { if (steps.used || (results.length && !stopped())) publish(saved, out, state) }
  })
  try { return await withStopSignals(replay) }
  catch (error) { throw Object.assign(error, { stepsSent: steps.used }) }
}
