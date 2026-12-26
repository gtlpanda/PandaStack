// Ask for the library only, then load it: a static import would run the writer first.
globalThis[Symbol.for('pandastack.review-burden.library-only')] = true
const { readReviewJournal, ReviewError, runReviewCli } = await import('./review-burden.mjs')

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
    observedCorrections: attempts.reduce((total, attempt) => total + attempt.observedCorrections, 0),
    activeReviewMs: attempts.some(attempt => attempt.missing.length)
      ? null : attempts.reduce((total, attempt) => total + attempt.observedActiveReviewMs, 0),
  }
}

function main(args) {
  if (args.length) throw new ReviewError('INVALID_INPUT')
  const journal = readReviewJournal()
  const tasks = journal.tasks.map(summarizeTask)
  return JSON.stringify({ schemaVersion: 1, journalPresent: journal.journalPresent,
    tasks, review: summarizeReview(tasks) })
}

runReviewCli(main)
