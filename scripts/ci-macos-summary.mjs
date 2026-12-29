// Summarize captured macOS CI suite output and reject incomplete reports.
import { appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const suites = { validation: 'Validation', workflow: 'Workflow', autobuild: 'Autobuild' }
const failureLimit = 50

function workflowSkip(line) {
  const prefix = '  skip '
  if (!line.startsWith(prefix)) return null
  if (!line.endsWith(')')) return line
  const first = line.indexOf(' (', prefix.length)
  if (first === -1) return line
  if (first === line.lastIndexOf(' (')) return line.slice(first + 2, -1)
  let depth = 0
  let start = -1
  for (let index = prefix.length; index < line.length; index++) {
    if (line[index] === '(') {
      if (depth === 0 && line[index - 1] === ' ') start = index + 1
      depth++
    }
    if (line[index] === ')' && --depth < 0) return line
  }
  return depth === 0 && start !== -1 ? line.slice(start, -1) : line
}

function suiteReport(id, log) {
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0 }
  const reasons = new Map()
  const failures = []
  const nativeFailures = new Set()
  let failureCount = 0
  let workflowFallbacks = 0
  const recordFailure = name => {
    failureCount++
    if (failures.length < failureLimit) failures.push(name)
  }
  log = log.replaceAll('\r\n', '\n')
  const record = reason => {
    const label = reason.trim() || 'No reason supplied by the test'
    reasons.set(label, (reasons.get(label) ?? 0) + 1)
  }
  for (const line of log.split('\n')) {
    if (id === 'validation') {
      if (line.startsWith('ok    ')) counts.passed++
      if (line.startsWith('FAIL  ')) {
        counts.failed++
        recordFailure(line.slice(6).trim())
      }
    }
    if (id === 'workflow') {
      const skip = workflowSkip(line)
      if (skip !== null) record(skip)
      const nativeSkip = line.match(/^\s*﹣ .*? \([\d.]+ms\)(?: # (.*))?$/u)
      if (nativeSkip) record(nativeSkip[1] === 'SKIP' ? '' : nativeSkip[1] ?? '')
      // The pool can append its diagnostic to a child's unterminated output.
      const appended = line.match(/  FAIL ((?:tests|graphs)\/.+?\.test\.mjs .+)$/)?.[1] ?? ''
      const exited = / (?:exited \S+ after its tests passed|reported no test counts \(exit \S+\))$/.test(appended)
      const timedOut = / still running after \d+ ms \(PANDASTACK_TEST_FILE_TIMEOUT_MS\); killed$/.test(appended)
      let failure = line.startsWith('  FAIL ') ? line.slice(7) : null
      if (exited || timedOut) failure = appended
      if (failure !== null) {
        recordFailure(failure)
        if (/ exited \S+ after its tests passed$/.test(failure)) workflowFallbacks++
      }
      const nativeFailure = line.match(/^\s*✖ (.+?) \([\d.]+ms\)$/u)
      if (nativeFailure && !nativeFailures.has(line.trim())) {
        // The spec reporter repeats failed tests with the same duration before its stack traces.
        nativeFailures.add(line.trim())
        recordFailure(nativeFailure[1])
      }
    }
    if (id === 'autobuild') {
      const skip = line.match(/^\s*ok \d+ - .*? # SKIP(?: (.*))?$/)
      if (skip) record(skip[1] ?? '')
      const failure = line.match(/^\s*not ok \d+ - (.+)$/)
      if (failure && !/ # (?:TODO|SKIP)(?: |$)/.test(failure[1])) recordFailure(failure[1])
    }
  }

  const workflow = log.match(/^TEST-WORKFLOW: (\d+) passed, (\d+) failed(?:, (\d+) skipped)?(?: \(.*\))?$/m)
  if (id === 'workflow' && workflow) {
    counts.passed += Number(workflow[1])
    counts.failed += Number(workflow[2])
    counts.skipped += Number(workflow[3] ?? 0)
  }

  // Workflow files using node:test print separate spec totals. Autobuild prints TAP.
  const native = id === 'workflow'
    ? /^ℹ tests \d+\nℹ suites \d+\nℹ pass (\d+)\nℹ fail (\d+)\nℹ cancelled (\d+)\nℹ skipped (\d+)\nℹ todo (\d+)$/gm
    : /^# tests \d+\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)$/gm
  const footers = id === 'validation' ? [] : [...log.matchAll(native)]
  let nativeFailedFooters = 0
  for (const [, passed, failed, cancelled, skipped, todo] of footers) {
    if (Number(failed) + Number(cancelled) > 0) nativeFailedFooters++
    counts.passed += Number(passed)
    counts.failed += Number(failed) + Number(cancelled)
    counts.skipped += Number(skipped)
    counts.todo += Number(todo)
  }

  if (id === 'workflow' && workflow) {
    // An independent silent crash after a mixed file can leave the displayed count one low.
    counts.failed -= Math.min(workflowFallbacks, nativeFailedFooters, Number(workflow[2]))
  }

  const complete = {
    validation: /^VALIDATE: (PASS|FAIL)$/m.test(log),
    workflow: workflow !== null,
    autobuild: footers.length === 1
  }[id]
  return { complete, counts, reasons, failures, failureCount }
}

export function summarize(results) {
  const rows = ['| Suite | Run | Passed | Failed | Skipped | Outcome |', '| --- | ---: | ---: | ---: | ---: | --- |']
  const total = { passed: 0, failed: 0, skipped: 0, todo: 0 }
  const reasons = new Map()
  const issues = []
  const reasonNotes = []
  const failures = []
  let failureCount = 0
  const row = (label, { passed, failed, skipped }, outcome) =>
    `| ${label} | ${passed + failed} | ${passed} | ${failed} | ${skipped} | ${outcome} |`

  for (const { id, outcome, log, readError } of results) {
    const label = suites[id]
    const report = outcome === 'skipped' || readError ? null : suiteReport(id, log)
    if (report) {
      failureCount += report.failureCount
      for (const name of report.failures.slice(0, failureLimit - failures.length)) failures.push({ label, name })
    }
    if (!report?.complete) {
      const status = readError ? `${outcome} (log unavailable)` : outcome
      rows.push(`| ${label} | — | — | — | — | ${status} |`)
      if (readError) issues.push(`${label}: could not read suite log (${readError})`)
      else if (outcome !== 'skipped') issues.push(`${label}: missing suite totals`)
      continue
    }
    const { counts, reasons: skips } = report
    rows.push(row(label, counts, outcome))
    for (const key of Object.keys(total)) total[key] += counts[key]
    let reported = 0
    for (const [reason, count] of skips) {
      reasons.set(reason, (reasons.get(reason) ?? 0) + count)
      reported += count
    }
    if (reported !== counts.skipped) reasonNotes.push(`${label}: ${counts.skipped} skips and ${reported} reasons in the log`)
    if (outcome === 'success' && counts.failed) issues.push(`${label}: success with failures`)
    if (outcome === 'success' && !counts.passed && !counts.failed) issues.push(`${label}: no checks ran`)
  }

  rows.push(row('All suites', total, ''))
  const escape = value => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])
    .replace(/[\\`_*\[\]]/g, '\\$&')
  const reasonsText = [...reasons].sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `- ${count} × ${escape(reason)}`)
  const lines = ['## macOS checks', '', ...rows, '', '### Skip reasons', '', ...(reasonsText.length ? reasonsText : ['None.'])]
  if (failures.length) {
    lines.push('', '### Failures', '', ...failures.map(({ label, name }) => `- **${label}** ${escape(name)}`))
    if (failureCount > failures.length) lines.push(`- and ${failureCount - failures.length} more`)
  }
  if (total.todo) lines.push('', `${total.todo} marked TODO by the Node runner.`)
  if (reasonNotes.length) lines.push('', '### Skip reporting notes', '', ...reasonNotes.map(note => `- ${note}`))
  if (issues.length) lines.push('', '### Reporting issues', '', ...issues.map(issue => `- ${issue}`))
  return { text: lines.join('\n') + '\n', ok: issues.length === 0 && results.every(({ outcome }) => outcome === 'success') }
}

function main() {
  const [directory, destination, ...outcomes] = process.argv.slice(2)
  const results = Object.keys(suites).map((id, index) => {
    const outcome = outcomes[index] || 'skipped'
    if (outcome === 'skipped') return { id, outcome }
    try { return { id, outcome, log: readFileSync(join(directory, `mac-${id}.log`), 'utf8') } }
    catch (error) { return { id, outcome, readError: error.code ?? 'IO_ERROR' } }
  })
  const { text, ok } = summarize(results)
  process.stdout.write(text)
  try { appendFileSync(destination, text) } catch (error) {
    console.error(`Could not publish macOS step summary (${error.code ?? 'IO_ERROR'})`)
    process.exitCode = 1
    return
  }
  process.exitCode = ok ? 0 : 1
}

function legacyMain() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}

if (import.meta.main ?? (process.argv[1] && legacyMain())) main()
