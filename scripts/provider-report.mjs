import { lstatSync, readdirSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { LENSES, PROVIDERS, ledgerProblems } from '../core/skills/findings/findings.mjs'
import { readCodexResult } from '../core/skills/native-runtime/codex-result.mjs'
import { schemaProblems } from '../graphs/hunt/skills/bughunt/native-runner.mjs'
import {
  inspectRefusalInventoryAtCommon, nativeArtifactPath, nativeCommonDirectory, readNativeArtifact,
} from '../graphs/hunt/skills/bughunt/native-status.mjs'

const outcomes = ['completed', 'declined', 'ended', 'unknown']
const leafId = /^([0-9]{3,})-(impact-mapper|hunter|skeptic|advisor|reproducer|repairer|fix-verifier)$/
const runPath = /^bughunt\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/native\/(hunt-[0-9]+)$/
const archive = 'bughunt/incidents'
const MiB = 1024 ** 2
const decoder = new TextDecoder('utf-8', { fatal: true })

function readJson(common, path, limit = MiB) {
  try { return JSON.parse(decoder.decode(readNativeArtifact(common, path, limit))) }
  catch { return null }
}

function entries(common, path) {
  try { return readdirSync(nativeArtifactPath(common, path), { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

function leafStep(id, label, result) {
  const role = leafId.exec(id)?.[2]
  if (role !== 'hunter') return role ?? 'step'
  const lens = typeof label === 'string' && label.startsWith('hunt: ')
    ? label.slice(6)
    : typeof result?.lens_token === 'string' && /^[a-z]+-[a-z0-9]{4}$/.test(result.lens_token)
      ? result.lens_token.split('-')[0] : null
  return LENSES.includes(lens) ? lens : 'hunter'
}

// Historical incident archives predate the current receipt inventory.
function archivedIdentity(record, common) {
  const { run, leaf, protocol, target } = record ?? {}
  const directory = run?.directory
  const runMatch = typeof directory === 'string' && runPath.exec(directory)
  const leafMatch = typeof leaf?.id === 'string' && leafId.exec(leaf.id)
  if (!runMatch || runMatch[1] !== run.id
      || record.version !== 1 || record.kind !== 'provider_refusal' || record.retryable !== false
      || record.repository !== common || record.statusPath !== directory + '/status.json'
      || !leafMatch || leafMatch[2] !== leaf.role
      || typeof leaf.label !== 'string' || !leaf.label
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target?.head)
      || !Number.isFinite(Date.parse(record.observedAt))
      || protocol?.path !== directory + '/' + leaf.id + '.jsonl'
      || !['error', 'turn.failed'].includes(protocol.event)
      || !/^[a-f0-9]{64}$/.test(protocol.sha256) || !Number.isSafeInteger(protocol.bytes) || protocol.bytes < 0
      || !Number.isSafeInteger(protocol.line) || protocol.line < 1) return null
  return directory
}

function collectRefusals(common, count) {
  const byRun = new Map()
  function record(refusal) {
    const directory = archivedIdentity(refusal, common)
    if (!directory) return count('unknown', 'refusal', 'unknown')
    const { id, label } = refusal.leaf
    if (!byRun.has(directory)) byRun.set(directory, new Set())
    const seen = byRun.get(directory)
    if (!seen.has(id)) count('codex', leafStep(id, label), 'declined')
    seen.add(id)
  }

  for (const entry of inspectRefusalInventoryAtCommon(common)) record(entry.refusal)
  try {
    for (const { name } of entries(common, archive)) {
      if (name.endsWith('.json')) record(readJson(common, archive + '/' + name, 65536))
    }
  } catch { count('unknown', 'refusal', 'unknown') }
  return byRun
}

function inspectNative(common, directory, declined, count) {
  const names = new Set(entries(common, directory).map(entry => entry.name))
  const status = readJson(common, directory + '/status.json')
  const leaves = new Map()
  if (status?.version === 1 && status.state === 'blocked'
      && status.run?.id === runPath.exec(directory)[1] && Array.isArray(status.leaves)) {
    for (const row of status.leaves) {
      const identity = typeof row?.id === 'string' && leafId.exec(row.id)
      if (identity && identity[2] === row.role) leaves.set(row.id, row)
      else if (row?.role !== 'runner') count('codex', 'step', 'unknown')
    }
  } else if (names.has('status.json')) count('codex', 'status', 'unknown')

  for (const name of names) {
    const id = name.replace(/\.jsonl(?:\.stderr)?$/, '')
    if (id !== name && leafId.test(id) && !leaves.has(id)) leaves.set(id, null)
  }
  const indexed = new Set([...leaves.keys(), ...declined].map(id => id.split('-')[0]))
  const schemas = [...names].map(name => /^([0-9]{3,})\.schema\.json$/.exec(name)?.[1]).filter(Boolean)
  for (const index of schemas) {
    if (!indexed.has(index)) count('codex', 'step', 'unknown')
  }
  if (!indexed.size && !schemas.length) {
    count('codex', 'run', 'unknown')
  }

  for (const [id, row] of leaves) {
    if (declined.has(id)) continue
    const index = id.split('-')[0]
    const result = readJson(common, directory + '/' + index + '.result.json')
    const step = leafStep(id, row?.label, result)
    let outcome = 'unknown'
    try {
      const path = nativeArtifactPath(common, directory + '/' + id + '.jsonl')
      const stats = lstatSync(path)
      const protocol = stats.isFile() && stats.size <= 16 * MiB ? readCodexResult(path) : null
      if (!protocol?.providerRefusal && protocol?.is_error === true) outcome = 'ended'
      if (protocol?.subtype === 'success' && (!row || row.state === 'completed')) {
        const schema = readJson(common, directory + '/' + index + '.schema.json')
        if (result && schema?.type === 'object' && schema.required?.length && !schemaProblems(result, schema).length) {
          outcome = 'completed'
        }
      }
    } catch { /* An unreadable or incomplete step stays unknown. */ }
    count('codex', step, outcome)
  }
}

function inspectLedger(common, directory, count) {
  const ledger = readJson(common, directory + '/ledger.json', 16 * MiB)
  if (ledgerProblems(ledger).length || !ledger.runs.length) return count('unknown', 'ledger', 'unknown')

  // Coverage is a snapshot of the latest run. Prior run summaries have no per-step results.
  const latest = ledger.runs.at(-1)
  const stable = latest?.head && latest.head === ledger.target?.head
    && latest.status === 'done' && ledger.status === 'done'
  const lenses = ledger.coverage.map(entry => entry.lens)
  if (!lenses.length || lenses.some(lens => !LENSES.includes(lens)) || new Set(lenses).size !== lenses.length) {
    return count('unknown', 'ledger', 'unknown')
  }
  for (const entry of ledger.coverage) {
    if (entry.assignedTo) continue
    const provider = entry.provider ?? ledger.fill?.provider ?? 'unknown'
    const completed = stable && ['partial', 'covered'].includes(entry.status)
    count(provider, entry.lens, completed ? 'completed' : 'unknown')
  }
}

function buildReport(common) {
  const rows = new Map()
  const count = (provider, step, outcome) => {
    if (!PROVIDERS.includes(provider)) provider = 'unknown'
    const key = provider + '/' + step
    if (!rows.has(key)) rows.set(key, { provider, step, completed: 0, declined: 0, ended: 0, unknown: 0 })
    rows.get(key)[outcome]++
  }
  const refusals = collectRefusals(common, count)

  for (const group of entries(common, 'bughunt')) {
    if (!group.isDirectory() || group.name === 'incidents') continue
    const directory = 'bughunt/' + group.name
    try {
      const runs = entries(common, directory + '/native').filter(entry =>
        runPath.test(directory + '/native/' + entry.name))
      // Native steps already describe the results merged into the parent ledger.
      if (!runs.length) inspectLedger(common, directory, count)
      for (const run of runs) {
        const path = directory + '/native/' + run.name
        try { inspectNative(common, path, refusals.get(path) ?? new Set(), count) }
        catch { count('codex', 'run', 'unknown') }
      }
      for (const fill of entries(common, directory + '/fills')) {
        if (fill.isDirectory()) inspectLedger(common, directory + '/fills/' + fill.name, count)
      }
    } catch { count('unknown', 'ledger', 'unknown') }
  }

  return [...rows.keys()].sort().map(key => rows.get(key))
}

export function providerReportMain(args) {
  let repo = '.', json = false
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (seen.has(flag) || (flag !== '--json' && flag !== '--repo')) return usage()
    seen.add(flag)
    if (flag === '--json') json = true
    else {
      repo = args[++i]
      if (!repo || repo.startsWith('--')) return usage()
    }
  }

  try {
    const rows = buildReport(nativeCommonDirectory(repo))
    const fields = ['provider', 'step', ...outcomes]
    const output = json ? JSON.stringify(rows, null, 2)
      : [fields.join('\t'), ...rows.map(row => fields.map(field => row[field]).join('\t'))].join('\n')
    writeSync(1, output + '\n')
    return 0
  } catch (error) {
    if (error.code === 'EPIPE') return 0
    console.error('pandastack provider-report: could not read the repository hunt store')
    return 1
  }
}

function usage() {
  console.error('Usage: pandastack provider-report [--repo PATH] [--json]')
  return 1
}
