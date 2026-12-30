// Run one arm at a time with private working copies and a durable admission hold.
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { gitRead, replayHold, replayHolds } from './hunt-replay-plan.mjs'

const mkdir = path => mkdirSync(path, { mode: 0o700 })

export function copyRevision({ root, revision }, dir, { base, packages = false } = {}) {
  mkdir(dir)
  const git = (...args) => gitRead(dir, args)
  const format = gitRead(root, ['rev-parse', '--show-object-format'])
  git('init', '-q', '--template=', `--object-format=${format}`)
  git('-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-write-fetch-head',
    '--depth=1', '--', root, revision, ...(base && base !== revision ? [base] : []))
  git('checkout', '--quiet', '--detach', revision)
  if (!packages) return
  const tracked = git('ls-files', '-z').split('\0')
  const directories = new Set(['.', ...tracked.filter(path => path.endsWith('/package.json')).map(dirname)])
  for (const pkg of directories) {
    const from = join(root, pkg, 'node_modules'), to = join(dir, pkg, 'node_modules')
    if (existsSync(from) && !existsSync(to) && realpathSync(dirname(to)) === dirname(to)) symlinkSync(from, to)
  }
  mkdirSync(join(dir, '.git', 'info'), { recursive: true })
  appendFileSync(join(dir, '.git', 'info', 'exclude'), 'node_modules\n')
}

const notStarted = reason => ({ finished: false, declined: false, skipped: reason })

export async function runReplayPairs(plan, run, prepare = () => {}) {
  const { out, state, items, options } = plan
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const lock = join(state, 'lock')
  mkdir(lock)
  let signal = null, work, dispatches = 0
  const onInt = () => { signal ??= 'SIGINT' }
  const onTerm = () => { signal ??= 'SIGTERM' }
  process.on('SIGINT', onInt)
  process.on('SIGTERM', onTerm)
  try {
    const directory = join(state, 'holds')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    mkdir(out)
    work = join(out, 'work')
    mkdir(work)
    const stopped = () => signal !== null
    const results = []
    const holds = replayHolds(state)
    if (items.some(item => !item.skip && !replayHold(item, holds))) await prepare({ work, stopped })
    let attemptedPairs = 0
    for (const [i, item] of items.entries()) {
      const { branchKey, headKey } = item
      const skip = item.skip ?? replayHold(item, holds) ?? (stopped() ? 'stopped' : null)
      const row = { hunt: item.hunt, finding: item.findingId, skip, old: notStarted(skip), new: notStarted(skip) }
      results.push(row)
      if (skip) continue
      const receipt = join(directory, branchKey + '.json')
      const record = status => ({ branchKey, headKey, status })
      const workspace = join(work, 'arm')
      let pending = false
      for (const side of (attemptedPairs++ % 2 ? ['new', 'old'] : ['old', 'new'])) {
        if (stopped()) { row[side] = notStarted('stopped'); break }
        const logs = join(out, `${i + 1}-${side}`)
        mkdir(logs)
        let admitted = false
        const admit = () => {
          if (admitted || stopped() || dispatches >= options.maxSteps) throw new Error('Replay dispatch is not permitted')
          if (!pending) {
            writeFileSync(receipt, JSON.stringify(record('pending')), { flag: 'wx', mode: 0o600, flush: true })
            pending = true
          }
          admitted = true
          dispatches++
        }
        try {
          row[side] = await run(item, side, { work, workspace, logs, stopped, admit })
        } catch (error) { row[side] = { ...notStarted(null), error: error.message } }
        finally { rmSync(workspace, { force: true, recursive: true }) }
        const other = side === 'old' ? 'new' : 'old'
        if (row[side].declined) {
          const hold = record('declined')
          writeFileSync(receipt + '.tmp', JSON.stringify(hold), { mode: 0o600, flush: true })
          renameSync(receipt + '.tmp', receipt)
          holds.push(hold)
          pending = false
          if (!row[other].finished) row[other] = notStarted('declined in paired arm')
          break
        }
        if (!admitted || !row[side].finished) {
          if (pending) holds.push(record('pending'))
          pending = false
          if (!row[other].finished) row[other] = notStarted('unknown terminal status in paired arm')
          break
        }
      }
      if (pending && !stopped()) rmSync(receipt)
    }
    await setImmediate()
    if (signal) process.exitCode = signal === 'SIGINT' ? 130 : 143
    return results
  } finally {
    try { if (work) rmSync(work, { force: true, recursive: true }) }
    finally { rmSync(lock, { recursive: true }); process.off('SIGINT', onInt); process.off('SIGTERM', onTerm) }
  }
}
