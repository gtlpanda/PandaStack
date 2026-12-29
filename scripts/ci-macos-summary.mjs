// Summarize captured macOS CI suite output and reject incomplete reports.
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const suites = { validation: 'Validation', workflow: 'Workflow', autobuild: 'Autobuild' }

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
  log = log.replaceAll('\r\n', '\n')
  const record = reason => {
    const label = reason.trim() || 'No reason supplied by the test'
    reasons.set(label, (reasons.get(label) ?? 0) + 1)
  }
  for (const line of log.split('\n')) {
    if (id === 'validation') {
      if (line.startsWith('ok    ')) counts.passed++
      if (line.startsWith('FAIL  ')) counts.failed++
    }
    if (id === 'workflow') {
      const skip = workflowSkip(line)
      if (skip !== null) record(skip)
      const nativeSkip = line.match(/^\s*﹣ .*? \([\d.]+ms\)(?: # (.*))?$/u)
      if (nativeSkip) record(nativeSkip[1] === 'SKIP' ? '' : nativeSkip[1] ?? '')
    }
    if (id === 'autobuild') {
      const skip = line.match(/^\s*ok \d+ - .*? # SKIP(?: (.*))?$/)
      if (skip) record(skip[1] ?? '')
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
  for (const [, passed, failed, cancelled, skipped, todo] of footers) {
    counts.passed += Number(passed)
    counts.failed += Number(failed) + Number(cancelled)
    counts.skipped += Number(skipped)
    counts.todo += Number(todo)
  }

  const complete = {
    validation: /^VALIDATE: (PASS|FAIL)$/m.test(log),
    workflow: workflow !== null,
    autobuild: footers.length === 1
  }[id]
  return { complete, counts, reasons }
}

export function summarize(results) {
  const rows = ['| Suite | Run | Passed | Failed | Skipped | Outcome |', '| --- | ---: | ---: | ---: | ---: | --- |']
  const total = { passed: 0, failed: 0, skipped: 0, todo: 0 }
  const reasons = new Map()
  const issues = []
  const reasonNotes = []
  const row = (label, { passed, failed, skipped }, outcome) =>
    `| ${label} | ${passed + failed} | ${passed} | ${failed} | ${skipped} | ${outcome} |`

  for (const { id, outcome, log, readError } of results) {
    const label = suites[id]
    const report = outcome === 'skipped' || readError ? null : suiteReport(id, log)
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

if (import.meta.main) main()
