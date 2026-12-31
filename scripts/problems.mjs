// Rank repeated problems in retained hunt and papercut records.
import { basename, dirname, join, resolve } from 'node:path'
import { AGENTS, printable, readReports, scrub, summarize } from '../core/skills/papercut/papercut.mjs'
import { nativeCommonDirectory } from '../graphs/hunt/skills/bughunt/native-status.mjs'
import { commandContext, commandFacts, saysNewFile } from './problem-commands.mjs'
import { readIntake, readRunResult, scanHuntRecords, writeReport } from './provider-report.mjs'

const usage = 'Usage: pandastack problems [--repo PATH]... [--json]'
const help = 'Reads saved hunt records and local papercuts. An rg or grep exit 1 is a normal search result.\n' +
  'Git exit 1 can also be a result for grep, show-ref, diff with --quiet or --exit-code, and merge-base --is-ancestor.\n' +
  'For diff --no-index it is a difference or a path that could not be opened, so it counts as unknown under "Record gaps".\n' +
  'A failed command that cannot be read with certainty gets no name. One line under "Record gaps" counts these.'
const ROUTINE_READ_SHARE = 0.9
const groups = [
  ['Work lost', ['step-outcome', 'reproduction-error']],
  ['Reported by agents', ['papercut']],
  ['Detours', ['harness-read']],
  ['Failed commands', ['command-failure']],
]
const totalUnit = {
  'step-outcome': 'steps', 'reproduction-error': 'reproductions', papercut: 'reports',
  'harness-read': 'steps with commands', 'command-failure': 'commands with known outcomes',
}
const safe = value => printable(scrub(String(value)
  .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
  .replace(/\p{Cf}/gu, '').replace(/[\u2028\u2029]/g, '?')))
const exampleLine = value => safe(value.split(/\r\n?|\n|[\u0085\u2028\u2029]/u)[0]).slice(0, 160)
const example = path => ({ path: safe(path) })
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0
const reproVerdicts = new Set(['REPRODUCED', 'PREEXISTING', 'NOT_REPRODUCED', 'ERROR'])

function tally() {
  const totals = new Map(), problems = new Map()
  return {
    count(kind, provider, step, known, path, hits, othersUnknown = false) {
      const scope = JSON.stringify([kind, provider, step])
      const total = totals.get(scope) ?? { total: 0, unknown: 0 }
      if (known) total.total++
      else total.unknown++
      if (othersUnknown) total.partial = true
      totals.set(scope, total)
      for (const { name, subject = name } of hits) {
        const key = JSON.stringify([scope, subject])
        const row = problems.get(key) ?? { kind, name, subject, provider, step, count: 0, example: example(path) }
        row.count++
        problems.set(key, row)
      }
    },
    rows() {
      return [...problems.values()].map(row => {
        const { total, unknown, partial } = totals.get(JSON.stringify([row.kind, row.provider, row.step]))
        return { ...row, total: partial ? null : total, unknown }
      })
    },
  }
}

function reproductionRows(record, unassigned) {
  if (!record.usable) return []
  const data = record.graph?.data ?? record.data
  if (record.graph || record.kind === 'workflow-result' || record.kind.startsWith('native-')) {
    const runs = data.history.filter(entry => entry?.node === 'run' && entry.kind === 'repro')
    // A run that ended without a verdict is not in the history. Only its finding says that a test was written.
    const lost = data.findings.filter(finding => finding?.head === data.head && finding.stale !== true &&
      finding.reproduction_artifact?.written === true && finding.reproduction_artifact.verdict == null &&
      !runs.some(run => run.finding === finding.finding_id))
    return [...runs, ...lost.map(() => ({ verdict: null }))].map(entry => entry.verdict)
  }
  // A ledger with one run can attribute its findings. A later snapshot can carry them forward.
  const attempts = data.findings.filter(finding => finding.head === data.target.head && finding.stale !== true)
    .map(finding => finding.reproduction_artifact).filter(artifact => artifact?.written === true || artifact?.verdict != null)
  if (attempts.length && data.runs.length !== 1) {
    unassigned()
    return []
  }
  return attempts.map(artifact => artifact.verdict)
}

function huntProblems(common, tally, badExits, diagnostic) {
  const steps = [], commands = new Map(), contexts = new Map(), unfinished = new Set()
  const note = (path, message, extra) => diagnostic(join(common, path), message, extra)
  const contextOf = directory => {
    if (!contexts.has(directory)) {
      contexts.set(directory, commandContext(common, directory, readIntake(common, directory), readRunResult(common, directory)?.mergeBase))
    }
    return contexts.get(directory)
  }
  scanHuntRecords(common, {
    step: row => steps.push(row),
    run: row => {
      const native = row.kind.startsWith('native-')
      if (native && row.state !== 'ended') {
        unfinished.add(row.path)
        note(row.path, row.state === 'running' ? 'hunt still running, open steps not counted'
          : 'hunt may still be running, open steps not counted')
      }
      if (row.provider === 'claude') note(row.path, 'no step records', { provider: row.provider })
      const path = native ? row.path + '/result.json' : row.graph?.path ?? row.path
      for (const verdict of reproductionRows(row, () => note(path, 'reproduction run unknown'))) {
        const hits = verdict === 'ERROR' ? [{ name: 'Reproduction ended ERROR' }] : []
        const known = reproVerdicts.has(verdict)
        tally.count('reproduction-error', row.provider, 'reproduction', known, join(common, path), hits)
        if (!known) note(path, 'unknown reproduction verdict')
      }
    },
    issue: ({ path, reason }) => {
      if (reason === 'superseded' || reason === 'current') return
      note(path, reason === 'unknown' ? 'unreadable or unclassified record' : reason)
    },
    protocol: ({ path, event }) => {
      if (!['item.started', 'item.completed'].includes(event.type) || event.item?.type !== 'command_execution') return
      const item = event.item
      if (typeof item.id !== 'string' || !item.id) return note(path, 'command identity missing')
      if (!commands.has(path)) commands.set(path, new Map())
      const leaf = commands.get(path)
      if (event.type === 'item.started' && leaf.has(item.id)) return
      // Keep only the facts: the command text of a long history does not fit in memory.
      const exit = event.type === 'item.completed' ? item.exit_code : null
      const output = typeof item.aggregated_output === 'string' ? item.aggregated_output.length > 0 : null
      const context = contextOf(dirname(path)), newFile = saysNewFile(item.aggregated_output, context.mergeBase)
      leaf.set(item.id, { exit, ...commandFacts({ command: item.command, exit, output, newFile }, context) })
    },
  })
  for (const { provider, step, outcome, path, alternate, othersUnknown, saved } of steps) {
    const location = join(common, path)
    // While its hunt runs, a step can recover from any other end, such as an error event it logs when it reconnects.
    const open = unfinished.has(dirname(path)) && outcome !== 'declined'
    const known = !open || saved === true
    const hits = open || outcome === 'completed' ? [] : [{ name: 'Step ' + outcome }]
    tally.count('step-outcome', provider, step, known, alternate ? join(common, alternate) : location, hits, othersUnknown)
    const leaf = commands.get(path)
    if (!leaf?.size) continue
    const files = new Set()
    let hasUnknown = false
    for (const { tool, exit, failed, unread, files: reads } of leaf.values()) {
      if (failed || unread) badExits.total++
      if (unread) {
        badExits.unread++
        badExits.path ??= location
      }
      hasUnknown ||= failed === null && !unread
      for (const read of reads) files.add(read)
      const failure = failed ? [{ name: safe(tool) + ' exited ' + exit }] : []
      tally.count('command-failure', provider, step, failed !== null, location, failure)
    }
    if (hasUnknown) note(path, 'command outcome unknown', { provider, step })
    tally.count('harness-read', provider, step, true, location, [...files].map(subject => ({
      subject: safe(subject), name: "Reads PandaStack's " + safe(basename(subject)),
    })))
  }
}

function papercuts(diagnostic) {
  try {
    const { reports, skipped, path, lineNumbers } = readReports({ readOnly: true })
    if (skipped) diagnostic(path, 'unreadable papercut records', { count: skipped, total: reports.length + skipped })
    const groups = summarize(reports)
    const totals = new Map(), locations = new Map(reports.map((report, i) => [report, lineNumbers[i]]))
    for (const group of groups) {
      const { tool } = group
      totals.set(tool, (totals.get(tool) ?? 0) + group.count)
    }
    return groups.map(group => {
      const providers = [...new Set(group.agents.map(value => AGENTS.includes(value) ? value : 'unknown'))]
      if (!providers.length) providers.push('unknown')
      return {
        kind: 'papercut', name: 'Papercut', step: safe(group.tool), subject: safe(group.signature),
        provider: providers.join(', '), providers, count: group.count, total: totals.get(group.tool),
        unknown: skipped ? null : 0,
        example: { ...example(path), line: locations.get(group.latest), text: exampleLine(group.latest.actual) },
      }
    })
  } catch {
    diagnostic('papercuts.jsonl', 'could not read the papercut store')
    return []
  }
}

function textReport({ ranked, tooFewToTell, diagnostics, routineReads }) {
  const line = row => {
    const { path, line, text } = row.example
    const locator = line ? path + ':' + line : path
    const unknown = row.unknown === null ? ' (unreadable reports, tool unknown)'
      : row.unknown ? ' (' + row.unknown + ' more unknown)' : ''
    return `${row.name} in ${row.count} of ${row.total ?? 'unknown'} ${totalUnit[row.kind]}${unknown}` +
      ` — ${row.provider} / ${row.step}` +
      `\n  ${locator}${text ? '  ' + text : ''}`
  }
  const sections = groups.flatMap(([title, kinds]) => {
    const rows = ranked.filter(row => kinds.includes(row.kind))
    return rows.length ? ['', title, ...rows.map(line)] : []
  })
  const gaps = diagnostics.map(gap => {
    const provider = gap.provider ? gap.provider + ' / ' : ''
    const count = gap.count ? ' (' + gap.count + '/' + gap.total + ')' : ''
    return `  ${provider}${gap.message}${count} — ${gap.path}`
  })
  const threshold = ROUTINE_READ_SHARE * 100
  const routine = `${routineReads} routine file-read group${routineReads === 1 ? '' : 's'} omitted ` +
    `at ${threshold}% or more of a role's steps with commands`
  return ['Repeated problems', ...sections, '', routine, '', 'Too few to tell', ...tooFewToTell.map(line),
    ...(gaps.length ? ['', 'Record gaps', ...gaps] : [])].join('\n')
}

export function problemsMain(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage + '\n' + help)
    return 0
  }
  const repos = []
  let json = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true
    else if (args[i] === '--repo' && args[i + 1] && !args[i + 1].startsWith('--')) repos.push(args[++i])
    else {
      console.error(usage)
      return 1
    }
  }
  const counts = tally(), diagnostics = new Map(), seen = new Set()
  // Over every hunt: the commands that failed, and those among them that have no name to rank.
  const badExits = { total: 0, unread: 0, path: null }
  const diagnostic = (path, message, data) => {
    const entry = { path: safe(path), message, total: null, ...data }
    diagnostics.set(JSON.stringify(entry), entry)
  }
  for (const repo of repos.length ? repos : ['.']) {
    try {
      const common = nativeCommonDirectory(repo)
      if (seen.has(common)) continue
      seen.add(common)
      huntProblems(common, counts, badExits, diagnostic)
    } catch { diagnostic(resolve(repo), 'could not read the hunt store') }
  }
  if (badExits.unread) diagnostic(badExits.path, 'command could not be read', { count: badExits.unread, total: badExits.total })
  const rows = [...counts.rows(), ...papercuts(diagnostic)]
  const byName = (a, b) => order(a.name, b.name) || order(a.provider, b.provider) || order(a.step, b.step) ||
    order(a.subject, b.subject)
  const byCount = (a, b) => b.count - a.count || b.count / b.total - a.count / a.total || byName(a, b)
  const repeated = rows.filter(r => r.count >= 3)
  const routine = row => row.kind === 'harness-read' && row.count / row.total >= ROUTINE_READ_SHARE
  const ranked = groups.flatMap(([, kinds]) => repeated.filter(r => kinds.includes(r.kind) && !routine(r)).sort(byCount))
  const report = {
    ranked,
    routineReads: repeated.length - ranked.length,
    tooFewToTell: rows.filter(r => r.count < 3).sort(byName),
    diagnostics: [...diagnostics.values()].sort((a, b) => order(a.path, b.path) || order(a.message, b.message)),
  }
  return writeReport('problems', json ? JSON.stringify(report, null, 2) : textReport(report))
}
