import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { LENSES, PROVIDERS, ledgerProblems } from '../core/skills/findings/findings.mjs'
import { schemaProblems } from '../graphs/hunt/skills/bughunt/native-runner.mjs'
import {
  inspectRefusalInventoryAtCommon, nativeArtifactPath, nativeCommonDirectory, readNativeArtifact,
} from '../graphs/hunt/skills/bughunt/native-status.mjs'

const outcomes = ['completed', 'declined', 'ended', 'unknown']
const leafId = /^([0-9]{3,})-(impact-mapper|hunter|skeptic|advisor|reproducer|repairer|fix-verifier)$/
const runPath = /^bughunt\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/native\/((hunt|[0-9]{8}T[0-9]{6}Z)-[0-9]+)$/
const archive = 'bughunt/incidents'
const metadata = new Set(['incidents', 'fill-attempts'])
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const MiB = 1024 ** 2
const protocolLimit = 16 * MiB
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
      || !objectId.test(target?.head)
      || !Number.isFinite(Date.parse(record.observedAt))
      || protocol?.path !== directory + '/' + leaf.id + '.jsonl'
      || !['error', 'turn.failed'].includes(protocol.event)
      || !/^[a-f0-9]{64}$/.test(protocol.sha256) || !Number.isSafeInteger(protocol.bytes) || protocol.bytes < 0
      || !Number.isSafeInteger(protocol.line) || protocol.line < 1) return null
  return directory
}

function collectRefusals(common, count, issue) {
  const byRun = new Map()
  function record(refusal, file) {
    const directory = archivedIdentity(refusal, common)
    if (!directory) {
      count('unknown', 'refusal', 'unknown')
      return issue(file)
    }
    const { id, label } = refusal.leaf
    if (!byRun.has(directory)) byRun.set(directory, new Set())
    const seen = byRun.get(directory)
    if (!seen.has(id)) count('codex', leafStep(id, label), 'declined')
    seen.add(id)
  }

  for (const entry of inspectRefusalInventoryAtCommon(common)) {
    record(entry.refusal, entry.name ?? 'native-hunt-refusal.json')
  }
  try {
    for (const { name } of entries(common, archive)) {
      const path = archive + '/' + name
      if (name.endsWith('.json')) record(readJson(common, path, 65536), path)
    }
  } catch {
    count('unknown', 'refusal', 'unknown')
    issue(archive)
  }
  return byRun
}

// Read at most the log limit and one sentinel byte on the same descriptor.
// A changing or oversized snapshot never supplies a terminal event.
function readProtocol(common, path) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const fd = openSync(nativeArtifactPath(common, path), flags)
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) return 'unknown'
    if (before.size > protocolLimit) return 'truncated'
    const bytes = Buffer.allocUnsafe(before.size + 1)
    let used = 0, n
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null))) used += n
    const after = fstatSync(fd)
    if (used > protocolLimit || after.size > protocolLimit) return 'truncated'
    if (used !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return 'unknown'

    const text = decoder.decode(bytes.subarray(0, used))
    let terminal = 'unknown'
    for (let start = 0, end; start < text.length; start = end + 1) {
      end = text.indexOf('\n', start)
      if (end < 0) end = text.length
      let event
      try { event = JSON.parse(text.slice(start, end)) } catch { continue }
      if (event?.type === 'turn.completed') terminal = 'success'
      if (event?.type === 'error' || event?.type === 'turn.failed') {
        const message = event.type === 'error' ? event.message : event.error?.message
        if (typeof message === 'string' && message.startsWith('This content was flagged for possible cybersecurity risk.')) {
          return 'declined'
        }
        terminal = 'failed'
      }
    }
    return terminal
  } finally { closeSync(fd) }
}

function inspectNative(common, { path: directory, status }, declined, count, issue) {
  const names = new Set(entries(common, directory).map(entry => entry.name))
  const leaves = new Map()
  if (status?.version === 1 && status.state === 'blocked'
      && status.run?.id === runPath.exec(directory)[1] && Array.isArray(status.leaves)) {
    for (const row of status.leaves) {
      const identity = typeof row?.id === 'string' && leafId.exec(row.id)
      if (identity && identity[2] === row.role) leaves.set(row.id, row)
      else if (row?.role !== 'runner') count('codex', 'step', 'unknown')
    }
  } else if (names.has('status.json')) {
    count('codex', 'status', 'unknown')
    issue(directory + '/status.json')
  }

  for (const name of names) {
    const id = name.replace(/\.jsonl(?:\.stderr)?$/, '')
    if (id !== name && leafId.test(id) && !leaves.has(id)) leaves.set(id, null)
  }
  const indexed = new Set([...leaves.keys(), ...declined].map(id => id.split('-')[0]))
  const unassigned = new Map()
  for (const name of names) {
    const index = /^([0-9]{3,})\.(?:schema|result)\.json$/.exec(name)?.[1]
    if (index && !indexed.has(index)) unassigned.set(index, name)
  }
  for (const name of unassigned.values()) {
    count('codex', 'step', 'unknown')
    issue(directory + '/' + name)
  }
  if (!indexed.size && !unassigned.size) {
    count('codex', 'run', 'unknown')
    issue(directory)
  }

  const runResult = readJson(common, directory + '/result.json', 16 * MiB)
  const hostSucceeded = isGraphResult(runResult) && runResult.status === 'done'

  for (const [id, row] of leaves) {
    if (declined.has(id)) continue
    const index = id.split('-')[0]
    const result = readJson(common, directory + '/' + index + '.result.json')
    const step = leafStep(id, row?.label, result)
    let outcome = 'unknown'
    try {
      const logfile = directory + '/' + id + '.jsonl'
      const protocol = readProtocol(common, logfile)
      if (protocol === 'truncated') issue(logfile, 'truncated')
      if (protocol === 'declined' && row?.state === 'blocked') outcome = 'declined'
      if (row?.state !== 'blocked' &&
          (protocol === 'failed' || (protocol === 'success' && row?.state === 'failed'))) outcome = 'ended'
      // The protocol event alone does not prove that the worker exited zero.
      const hostAccepted = row ? row.state === 'completed' : hostSucceeded
      if (protocol === 'success' && hostAccepted) {
        const schema = readJson(common, directory + '/' + index + '.schema.json')
        if (result && schema?.type === 'object' && schema.required?.length && !schemaProblems(result, schema).length) {
          outcome = 'completed'
        }
      }
    } catch { /* An unreadable or incomplete step stays unknown. */ }
    count('codex', step, outcome)
  }
}

function isGraphResult(result) {
  return typeof result?.head === 'string' && objectId.test(result.head)
    && ['done', 'escalate'].includes(result.status)
    && Array.isArray(result.coverage) && Array.isArray(result.findings) && Array.isArray(result.history)
}

function inspectLedger({ path, provider, kind, data }, count, issue) {
  const invalid = () => {
    count(provider, 'ledger', 'unknown')
    issue(path)
  }
  let stable
  if (kind === 'workflow-result') {
    if (!isGraphResult(data)) return invalid()
    stable = data.status === 'done'
  } else {
    if (ledgerProblems(data).length || !data.runs.length) return invalid()
    const latest = data.runs.at(-1)
    stable = latest?.head && latest.head === data.target?.head && latest.status === 'done' && data.status === 'done'
  }

  const lenses = data.coverage.map(entry => entry?.lens)
  if (!lenses.length || lenses.some(lens => !LENSES.includes(lens)) || new Set(lenses).size !== lenses.length) {
    return invalid()
  }
  for (const entry of data.coverage) {
    if (entry.assignedTo) continue
    const attributed = entry.provider ?? provider
    if (!PROVIDERS.includes(attributed)) issue(path)
    const completed = PROVIDERS.includes(attributed) && stable && ['partial', 'covered'].includes(entry.status)
    count(attributed, entry.lens, completed ? 'completed' : 'unknown')
  }
}

function* runRecords(common) {
  for (const group of entries(common, 'bughunt')) {
    if (metadata.has(group.name) && group.isDirectory()) continue
    const directory = 'bughunt/' + group.name
    if (!group.isDirectory()) {
      yield { path: directory, kind: 'unknown', provider: 'unknown' }
      continue
    }
    try {
      const names = new Set(entries(common, directory).filter(entry => entry.isFile()).map(entry => entry.name))
      const workflow = names.has('run.js') && names.has('input.json')
      const native = entries(common, directory + '/native')
      let hasNative = false
      for (const entry of native) {
        const path = directory + '/native/' + entry.name
        const match = entry.isDirectory() && runPath.exec(path)
        if (match) {
          hasNative = true
          const kind = match[2] === 'hunt' ? 'native-standalone' : 'native-autobuild'
          yield { path, kind, provider: 'codex' }
        } else yield { path, kind: 'unknown', provider: 'unknown' }
      }

      // A mixed state directory retains Claude's graph result separately from
      // the parent ledger, which may have been overwritten by a native run.
      if (workflow && hasNative) {
        const path = directory + '/result.json'
        yield { path, kind: 'workflow-result', provider: 'claude', data: readJson(common, path, 16 * MiB) }
      } else if (!hasNative && (!native.length || workflow || names.has('ledger.json'))) {
        const path = directory + '/ledger.json'
        yield { path, kind: 'ledger', provider: workflow ? 'claude' : 'unknown', data: readJson(common, path, 16 * MiB) }
      }

      for (const fill of entries(common, directory + '/fills')) {
        const path = directory + '/fills/' + fill.name
        if (!fill.isDirectory()) {
          yield { path, kind: 'unknown', provider: 'unknown' }
          continue
        }
        const ledger = path + '/ledger.json'
        const data = readJson(common, ledger, 16 * MiB)
        yield { path: ledger, kind: 'fill', provider: data?.fill?.provider ?? 'unknown', data }
      }
    } catch {
      yield { path: directory, kind: 'unknown', provider: 'unknown' }
    }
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
  const diagnostics = new Set()
  const issue = (path, reason = 'unknown') => diagnostics.add(reason + ' ' + JSON.stringify(path))
  // Status is published after its receipt. Observe status first so a newly
  // published blocked leaf can be paired with the receipt from the later scan.
  const records = [...runRecords(common)]
  for (const record of records) {
    if (record.kind.startsWith('native-')) record.status = readJson(common, record.path + '/status.json')
  }
  const refusals = collectRefusals(common, count, issue)
  for (const record of records) {
    if (record.kind === 'unknown') {
      count(record.provider, 'run', 'unknown')
      issue(record.path)
    } else if (record.kind.startsWith('native-')) {
      try { inspectNative(common, record, refusals.get(record.path) ?? new Set(), count, issue) }
      catch {
        count(record.provider, 'run', 'unknown')
        issue(record.path)
      }
    } else inspectLedger(record, count, issue)
  }

  return { rows: [...rows.keys()].sort().map(key => rows.get(key)), diagnostics: [...diagnostics].sort() }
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
    const { rows, diagnostics } = buildReport(nativeCommonDirectory(repo))
    for (const line of diagnostics) console.error(line)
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
