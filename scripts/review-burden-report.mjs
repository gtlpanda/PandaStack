import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { ratio, sum } from './evals/metrics.mjs'

// Ask for the library only, then load it: a static import would run the writer first.
globalThis[Symbol.for('pandastack.review-burden.library-only')] = true
const { readReviewJournal, ReviewError, runReviewCli } = await import('./review-burden.mjs')

const invalid = () => { throw new ReviewError('INVALID_INPUT') }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}(?![\s\S])/.test(value)
const measurement = value => Number.isFinite(value) && value >= 0
const factFields = {
  outcome: identifier,
  durationMs: measurement,
  costUsd: measurement,
  independentlyVerified: value => typeof value === 'boolean',
  plannedApprovals: value => Number.isSafeInteger(value) && value >= 0,
}
const unknown = Object.fromEntries(Object.keys(factFields).map(field => [field, null]))
const identity = ({ taskId, attemptId }) => taskId + ':' + attemptId

function rejectRepeatedKeys(json) {
  const objectKeys = []
  // JSON.parse has validated syntax. Match whole strings so punctuation inside them is skipped.
  for (const [token, name, colon] of json.matchAll(/[{}]|("(?:[^"\\]|\\.)*")[\t\n\r ]*(:)?/gs)) {
    if (token === '{') objectKeys.push(new Set())
    else if (token === '}') objectKeys.pop()
    else if (colon) {
      const keys = objectKeys.at(-1)
      const key = JSON.parse(name)
      if (keys.has(key)) invalid()
      keys.add(key)
    }
  }
}

function readRunFacts() {
  const stdin = readFileSync(0, 'utf8')
  let input
  try { input = JSON.parse(stdin) } catch { invalid() }
  rejectRepeatedKeys(stdin)
  if (!object(input) || Object.keys(input).length !== 1 || !Array.isArray(input.attempts)) invalid()
  const facts = new Map()
  for (const row of input.attempts) {
    if (!object(row)) invalid()
    const { taskId, attemptId, runId, ...fields } = row
    if (![taskId, attemptId, runId].every(identifier)) invalid()
    const record = { taskId, attemptId, runId, ...unknown }
    for (const [field, value] of Object.entries(fields)) {
      if (!Object.hasOwn(factFields, field) || (value !== null && !factFields[field](value))) invalid()
      record[field] = value === 0 ? 0 : value
    }
    const key = identity(record), prior = facts.get(key)
    if (prior && !isDeepStrictEqual(prior, record)) invalid()
    facts.set(key, record)
  }
  return facts
}

function summarizeReview(tasks) {
  const times = tasks.map(task => task.activeReviewMs).filter(ms => ms !== null).sort((a, b) => a - b)
  const middle = Math.floor(times.length / 2)
  const median = times.length === 0 ? null : times.length % 2
    ? times[middle] : (times[middle - 1] + times[middle]) / 2
  return {
    observedCorrections: tasks.reduce((total, task) => total + task.observedCorrections, 0),
    medianActiveReviewMinutes: median === null ? null : median / 60_000,
    timedTasks: times.length,
    tasks: tasks.length,
  }
}

function summarizeTask(task) {
  const { attempts } = task
  return {
    ...task,
    observedCorrections: attempts.reduce((total, attempt) => total + (attempt.observedCorrections ?? 0), 0),
    activeReviewMs: attempts.some(attempt => attempt.missing.length)
      ? null : attempts.reduce((total, attempt) => total + attempt.observedActiveReviewMs, 0),
  }
}

function groupBy(rows, field) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[field]
    if (key === null) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return groups
}

function summarizeRun(attempts) {
  const tasks = Array.from(groupBy(attempts, 'taskId').values(), rows => summarizeTask({ attempts: rows }))
  const review = summarizeReview(tasks)
  const missing = Object.fromEntries(['runId', ...Object.keys(factFields)].map(field =>
    [field, attempts.filter(row => row[field] === null).length]))
  for (const field of ['journal', 'timer', 'stop', 'close']) {
    missing[field] = attempts.filter(row => row.missing.includes(field)).length
  }
  if (missing.journal === attempts.length) review.observedCorrections = null
  const outcomes = Object.fromEntries(Array.from(groupBy(attempts, 'outcome'), ([key, rows]) => [key, rows.length]))
  const knownTotal = (field, integer) => {
    const rows = attempts.filter(row => row[field] !== null)
    return rows.length ? sum(rows, field, invalid, integer) : null
  }
  const verifiedCompletions = new Set(attempts.filter(row => row.independentlyVerified)
    .map(row => row.taskId)).size
  const observedCostUsd = knownTotal('costUsd')
  const totalCostUsd = missing.costUsd ? null : observedCostUsd
  return {
    ...review, attempts: attempts.length, outcomes,
    durationMs: attempts.length ? sum(attempts, 'durationMs', invalid) : null,
    observedCostUsd,
    verifiedCompletions,
    costPerVerifiedCompletionUsd: ratio(missing.independentlyVerified ? null : verifiedCompletions,
      totalCostUsd, invalid),
    observedPlannedApprovals: knownTotal('plannedApprovals', true),
    missing,
  }
}

function runReport(journal, facts) {
  const joined = new Map()
  for (const [key, row] of facts) {
    joined.set(key, { ...row, observedCorrections: null, observedActiveReviewMs: null, missing: ['journal'] })
  }
  for (const { taskId, workflow, attempts } of journal.tasks) {
    for (const attempt of attempts) {
      const key = identity({ taskId, attemptId: attempt.attemptId })
      const runFacts = facts.get(key) ?? { taskId, runId: null, ...unknown }
      joined.set(key, { ...runFacts, ...attempt, workflow })
    }
  }
  const attempts = [...joined.values()]
  const runs = Array.from(groupBy(attempts, 'runId'), ([runId, rows]) => ({ runId, ...summarizeRun(rows) }))
  return { schemaVersion: 1, journalPresent: journal.journalPresent, attempts, runs, acrossRuns: summarizeRun(attempts) }
}

function main(args) {
  if (args.length === 1 && args[0] === '--runs') {
    const facts = readRunFacts()
    return JSON.stringify(runReport(readReviewJournal(), facts))
  }
  if (args.length) invalid()
  const journal = readReviewJournal()
  const tasks = journal.tasks.map(summarizeTask)
  return JSON.stringify({ schemaVersion: 1, journalPresent: journal.journalPresent,
    tasks, review: summarizeReview(tasks) })
}

runReviewCli(main)
