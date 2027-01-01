// Read retained hunt records and report step outcomes by provider.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { LENSES, PROVIDERS, REPRODUCE, ledgerProblems } from '../core/skills/findings/findings.mjs'
import { isDeclineMessage } from '../core/skills/native-runtime/codex-result.mjs'
import { schemaProblems } from '../graphs/hunt/skills/bughunt/native-runner.mjs'
import { processGone } from '../graphs/hunt/skills/bughunt/open-hunts.mjs'
import { nativeArtifactPath, nativeCommonDirectory, readNativeArtifact } from '../graphs/hunt/skills/bughunt/native-status.mjs'

const outcomes = ['completed', 'declined', 'ended', 'unknown']
const leafId = /^([0-9]{3,})-(impact-mapper|hunter|skeptic|advisor|reproducer|repairer|fix-verifier)$/
const nativePath = /^bughunt\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/native\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)$/
const nativeName = /^(hunt|[0-9]{8}T[0-9]{6}Z)-([0-9]+)$/
const lensTokens = {
  logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9',
  security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8',
}
// Folders beside the hunts that hold no hunt. An older version kept its refusal receipts in incidents; they are not read.
const metadata = new Set(['incidents', 'fill-attempts'])
// The step a saved run's `declined` label names, by the label's first words (bughunt-flow.js).
const labelSteps = [[/^impact map$/, 'impact-mapper'], [/^skeptic: /, 'skeptic'], [/^referee: /, 'advisor'], [/^reproduce: /, 'reproducer'],
  [/^repair: /, 'repairer'], [/^verify fix: /, 'fix-verifier']]
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const MiB = 1024 ** 2
const protocolLimit = 16 * MiB
const lockLimit = 24 * 60 * 60_000
const decoder = new TextDecoder('utf-8', { fatal: true })
const ledgerFilename = /^ledger(?:-[a-zA-Z0-9_-]+)?\.json$/

function readJson(common, path, limit = MiB, { absent = false } = {}) {
  try {
    const bytes = readNativeArtifact(common, path, limit, { absent })
    return bytes === null ? undefined : JSON.parse(decoder.decode(bytes))
  }
  catch { return null }
}

function entries(common, path) {
  try { return readdirSync(nativeArtifactPath(common, path), { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

function leafStep(id, label, assigned) {
  const role = leafId.exec(id)?.[2]
  if (role !== 'hunter') return role ?? 'step'
  const lens = typeof label === 'string' && label.startsWith('hunt: ') ? label.slice(6) : null
  return LENSES.includes(lens) ? lens : assigned ?? 'hunter'
}

function hunterSlot(id) {
  return Number(leafId.exec(id)?.[1]) - 2
}

function nativeAssignments(result, leaves) {
  const routed = result?.routing?.lenses
  const first = firstAssignments(result, leaves, routed)
  if (!first.length) return first
  return [...first, ...followUps(result).map(entry => entry.lens)]
}

// The follow-ups of a run in the order they started: after every first hunter, security first.
function followUps(result) {
  const all = result.history.filter(entry => entry?.node === 'follow-up' && LENSES.includes(entry.lens))
  return [...all.filter(entry => entry.lens === 'security'), ...all.filter(entry => entry.lens !== 'security')]
}

// The lens of each hunter in the first batch.
function firstAssignments(result, leaves, lenses) {
  if (!Array.isArray(lenses) || lenses.some(lens => !LENSES.includes(lens)) || new Set(lenses).size !== lenses.length) return []
  if (lenses.indexOf('security') <= 0) return lenses

  // The original native runner registered hunters in routing order. Newer
  // runs lead with security. Saved host decisions can rule out one ordering;
  // an output token by itself cannot establish the assignment.
  const securityFirst = ['security', ...lenses.filter(lens => lens !== 'security')]
  const decisions = new Map(result.history.filter(entry => entry?.node === 'hunt' && LENSES.includes(entry.lens))
    .map(entry => [entry.lens, entry]))
  const possible = [lenses, securityFirst].filter(order => leaves.every(({ id, row, output }) => {
    if (!id.endsWith('-hunter')) return true
    const lens = order[hunterSlot(id)]
    const named = leafStep(id, row?.label)
    if (named !== 'hunter') return named === lens
    const host = decisions.get(lens)
    if (!host || typeof output?.lens_token !== 'string') return true
    const tokenMatches = output.lens_token === lensTokens[lens]
    if (host.discarded === 'lens token') return !tokenMatches
    return !Number.isSafeInteger(host.kept) || tokenMatches
  }))
  return lenses.map((_, index) => {
    const lens = possible[0]?.[index]
    return possible.every(order => order[index] === lens) ? lens : undefined
  })
}

const lensOf = label => LENSES.find(name => label === 'hunt: ' + name)
const listedStep = label => lensOf(label) ?? labelSteps.find(([pattern]) => pattern.test(label))?.[1] ?? 'step'
// A hunt can send its reproducer to a named endpoint (native-cli.mjs --reproduce-on): that is no step of Codex's.
const onEndpoint = (run, step) => step === 'reproducer' && /^[a-z][a-z0-9-]{0,31}$/.test(run?.endpoint ?? '') ? `reproducer on endpoint ${run.endpoint}` : step
const listedDeclines = run => Array.isArray(run?.declined) ? run.declined.filter(label => typeof label === 'string') : []
const declinedLenses = run => Array.isArray(run?.declined) ? LENSES.filter(lens => run.declined.some(label => lensOf(label) === lens)) : []

// Counts the steps a saved run lists as declined, and returns the lenses among them. Only the native Codex runner records a
// decline, so a run that names no provider ran there. Anything but a list of text counts one unknown step.
function countDeclined(run, count) {
  if (run?.declined === undefined) return new Set()
  const provider = run.fill?.provider ?? 'codex', lenses = new Set()
  if (!Array.isArray(run.declined)) count(provider, 'step', 'unknown')
  else for (const label of run.declined) {
    if (typeof label !== 'string') { count(provider, 'step', 'unknown'); continue }
    const lens = lensOf(label)
    if (lens) lenses.add(lens)
    count(provider, onEndpoint(run, listedStep(label)), 'declined')
  }
  return lenses
}

// How many of these bytes are finished lines. A whole event without its line break counts as one.
function finishedLength(bytes) {
  const lastLine = bytes.lastIndexOf(10) + 1
  try { JSON.parse(decoder.decode(bytes.subarray(lastLine))) } catch { return lastLine }
  return bytes.length
}

// Read at most the log limit and one sentinel byte on the same descriptor.
// A changing or oversized snapshot never supplies a terminal event. Only while its hunt may still run (`open`) can a log get
// longer, or end in a line that is not finished: its step is writing it, and the finished lines count.
function readProtocol(common, path, eventRead, damaged, open) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const fd = openSync(nativeArtifactPath(common, path), flags)
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) {
      damaged?.()
      return 'unknown'
    }
    if (before.size > protocolLimit) return 'truncated'
    const bytes = Buffer.allocUnsafe(before.size + 1)
    let used = 0, n
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null))) used += n
    const after = fstatSync(fd)
    if (used > protocolLimit || after.size > protocolLimit) return 'truncated'
    const grew = open && after.size > before.size
    if (!grew && (used !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)) {
      damaged?.()
      return 'unknown'
    }

    const text = decoder.decode(bytes.subarray(0, open ? finishedLength(bytes.subarray(0, used)) : used))
    let terminal = 'unknown'
    for (let start = 0, end; start < text.length; start = end + 1) {
      end = text.indexOf('\n', start)
      if (end < 0) end = text.length
      const line = text.slice(start, end)
      let event
      try { event = JSON.parse(line) } catch {
        if (line.trim()) damaged?.()
        continue
      }
      if (event === null || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') damaged?.()
      else eventRead?.(event)
      if (terminal === 'declined') continue
      if (event?.type === 'turn.completed') terminal = 'success'
      if (event?.type === 'error' || event?.type === 'turn.failed') {
        const message = event.type === 'error' ? event.message : event.error?.message
        if (isDeclineMessage(message)) {
          terminal = 'declined'
          if (!eventRead) break
          continue
        }
        terminal = 'failed'
      }
    }
    return grew ? 'unknown' : terminal
  } finally { closeSync(fd) }
}

function readStepProtocol(common, path, observer, issue, open) {
  return readProtocol(common, path, observer?.protocol && (event => observer.protocol({ path, event })),
    observer && (() => issue(path, 'damaged protocol')), open)
}

function readStatus(common, directory) {
  try {
    const bytes = readNativeArtifact(common, directory + '/status.json', MiB, { absent: true })
    return bytes === null ? { present: false } : { present: true, data: JSON.parse(decoder.decode(bytes)) }
  } catch { return { present: true } }
}

function inspectNative(common, { path: directory, status: snapshot, data: runResult, run, state }, count, issue, observer) {
  const names = new Set(entries(common, directory).map(entry => entry.name))
  if (observer && runResult !== undefined && names.has('result.json') && !isGraphResult(runResult)) {
    issue(directory + '/result.json')
  }
  const status = snapshot.data
  const leaves = new Map()
  if (status?.version === 1 && status.state === 'blocked'
      && status.run?.id === basename(directory) && Array.isArray(status.leaves)) {
    for (const row of status.leaves) {
      const identity = typeof row?.id === 'string' && leafId.exec(row.id)
      if (identity && identity[2] === row.role) leaves.set(row.id, row)
      else if (row?.role !== 'runner') count('codex', 'step', 'unknown')
    }
  } else if (snapshot.present) {
    count('codex', 'status', 'unknown')
    issue(directory + '/status.json')
  }

  for (const name of names) {
    const id = name.replace(/\.jsonl(?:\.stderr)?$/, '')
    if (id !== name && leafId.test(id) && !leaves.has(id)) leaves.set(id, null)
  }
  const indexed = new Set([...leaves.keys()].map(id => id.split('-')[0]))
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
    // A hunt that has just started has no step yet.
    if (state === 'ended') issue(directory)
  }

  const graph = isGraphResult(runResult) ? runResult : null
  const hostSucceeded = graph?.status === 'done'
  const mapperAccepted = graph?.history.some(entry => entry?.node === 'impact'
    && Number.isSafeInteger(entry.callers) && Number.isSafeInteger(entry.protections) && !entry.error)
  const observed = [...leaves].map(([id, row]) => {
    const index = id.split('-')[0]
    return { id, index, row, output: readJson(common, directory + '/' + index + '.result.json') }
  })
  const assignments = nativeAssignments(graph, observed)
  // A hunt that still runs, or was killed, has saved only the name of its endpoint.
  const started = readJson(common, directory + '/endpoint.json', undefined, { absent: true })
  for (const leaf of observed) {
    leaf.step = onEndpoint([graph, run, started].find(source => source?.endpoint), leafStep(leaf.id, leaf.row?.label, assignments[hunterSlot(leaf.id)]))
    leaf.logfile = directory + '/' + leaf.id + '.jsonl'
    try { leaf.protocol = readStepProtocol(common, leaf.logfile, observer, issue, state !== 'ended') }
    catch { // It stays unknown.
      if (observer && !['pending', 'active'].includes(leaf.row?.state)) issue(leaf.logfile, 'unreadable protocol')
    }
  }
  // A log says that a hunter was declined, not which lens it had: the run's own list does, also when it was killed or limited.
  const saved = graph?.declined ? graph : run
  const lenses = declinedLenses(saved)
  const refused = observed.filter(leaf => leaf.protocol === 'declined' && leaf.id.endsWith('-hunter'))
  const unnamed = lenses.filter(lens => !refused.some(leaf => leaf.step === lens))
  for (const leaf of refused) if (!lenses.includes(leaf.step)) leaf.step = unnamed.shift() ?? leaf.step

  // The declines on that list that no log shows: the log is gone, damaged or too long to read.
  const unlogged = listedDeclines(saved).map(label => onEndpoint(saved, listedStep(label)))
  const settle = step => {
    const at = unlogged.findIndex(listed => listed === step || (step === 'hunter' && LENSES.includes(listed)))
    return at === -1 ? null : unlogged.splice(at, 1)[0]
  }
  for (const leaf of observed) if (leaf.protocol === 'declined') settle(leaf.step)

  // A hunt can finish although the host took no answer from a follow-up, so its log alone does not say it completed.
  const refusedAnswer = id =>
    followUps(graph ?? { history: [] })[hunterSlot(id) - (graph?.routing?.lenses?.length ?? 0)]?.answered === false
  for (const { id, index, row, output, step, logfile, protocol } of observed) {
    let outcome = row?.state === 'failed' || refusedAnswer(id) ? 'ended' : 'unknown', saved = false
    try {
      if (protocol === 'truncated') issue(logfile, 'truncated')
      if (protocol === 'declined') outcome = 'declined'
      if (protocol === 'failed') outcome = 'ended'
      // The protocol event alone does not prove that the worker exited zero.
      const hostAccepted = row ? row.state === 'completed' : (hostSucceeded && !refusedAnswer(id)) || (id === '001-impact-mapper' && mapperAccepted)
      const tokenAccepted = !id.endsWith('-hunter') || (lensTokens[step] && output?.lens_token === lensTokens[step])
      if (protocol === 'success' && tokenAccepted) {
        const schema = readJson(common, directory + '/' + index + '.schema.json')
        saved = Boolean(output && schema?.type === 'object' && schema.required?.length && !schemaProblems(output, schema).length)
        if (saved && hostAccepted) outcome = 'completed'
        if (!saved && hostAccepted && observer) issue(directory + '/' + index + '.result.json', 'invalid step result or schema')
      }
    } catch { /* An unreadable or incomplete step stays unknown. */ }
    const alternate = !names.has(id + '.jsonl') && (snapshot.present ? directory + '/status.json'
      : names.has(id + '.jsonl.stderr') ? logfile + '.stderr' : undefined)
    // Only a step without a readable end can be the one that a listed decline is about.
    const listed = ['success', 'declined', 'failed'].includes(protocol) ? null : settle(step)
    count('codex', listed ?? step, listed ? 'declined' : outcome, logfile, alternate || undefined, saved ? { saved } : undefined)
  }
  for (const step of unlogged) {
    const path = saved === graph ? directory + '/result.json' : directory
    count('codex', step, 'declined', path, undefined, observed.length ? undefined : { othersUnknown: true })
    if (observer) issue(path, 'declined step without its log')
  }
}

function isGraphResult(result) {
  return typeof result?.head === 'string' && objectId.test(result.head)
    && ['done', 'escalate'].includes(result.status)
    && Array.isArray(result.coverage) && Array.isArray(result.findings) && Array.isArray(result.history)
}

function inspectLedger(record, count, ledgerDeclines, issue, observeRun) {
  const { path, provider, kind, data } = record
  const notify = usable => {
    if (!observeRun) return
    const providers = new Set(Array.isArray(data?.coverage)
      ? data.coverage.map(entry => entry?.provider).filter(value => PROVIDERS.includes(value)) : [])
    observeRun({ ...record, provider: provider === 'unknown' && providers.size === 1 ? [...providers][0] : provider,
      usable: usable || Boolean(record.graph) || (kind === 'workflow-result' && isGraphResult(data)) })
  }
  const invalid = () => {
    count(provider, 'ledger', 'unknown')
    issue(path)
    notify(false)
  }
  const declined = kind === 'workflow-result' ? new Set() : ledgerDeclines(lastRun(data), path)
  let stable
  if (kind === 'workflow-result') {
    if (!isGraphResult(data)) return invalid()
    stable = data.status === 'done'
  } else {
    if (ledgerProblems(data).length || !data.runs.length) return invalid()
    const latest = data.runs.at(-1)
    stable = latest?.head && latest.head === data.target?.head && latest.status === 'done' && data.status === 'done'
    // A failed ledger save can carry coverage from an earlier completed head.
    if (!stable) return invalid()
  }
  const lenses = data.coverage.map(entry => entry?.lens)
  // A fill that only wrote tests hunts no lens.
  if (!lenses.length && data.fill?.lenses?.length === 1 && data.fill.lenses[0] === REPRODUCE) return notify(true)
  if (!lenses.length || lenses.some(lens => !LENSES.includes(lens)) || new Set(lenses).size !== lenses.length) {
    return invalid()
  }
  notify(true)
  for (const entry of data.coverage) {
    if (entry.assignedTo || entry.declinedBy || declined.has(entry.lens)) continue
    const attributed = entry.provider ?? provider
    if (!PROVIDERS.includes(attributed)) issue(path)
    const completed = PROVIDERS.includes(attributed) && stable && ['partial', 'covered'].includes(entry.status)
    count(attributed, entry.lens, completed ? 'completed' : 'unknown')
  }
}

const unknownRun = path => ({ path, kind: 'unknown', provider: 'unknown' })

function listRecords(common, path, problems) {
  try { return entries(common, path) }
  catch {
    problems.push(unknownRun(path))
    return null
  }
}

// Whether the hunt that made a run folder still runs: 'running', 'ended', or 'unclear'. A hunt holds native.lock until it
// has saved its result, so without the lock it ended. A killed hunt leaves the lock, and its process is gone.
function huntState(common, state, started) {
  try { if (!entries(common, state).some(entry => entry.name === 'native.lock')) return 'ended' } catch { return 'unclear' }
  const owner = readJson(common, state + '/native.lock/owner.json')
  const locked = typeof owner?.at === 'string' ? Date.parse(owner.at) : NaN
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !Number.isFinite(locked)) return 'unclear'
  if (started < locked) return 'ended' // The lock belongs to a later hunt.
  if (processGone(owner.pid)) return 'ended'
  // Hunts have a time limit, so the process that has the number of an old lock is most likely another one.
  return Date.now() - locked > lockLimit ? 'unclear' : 'running'
}

function nativeRecord(common, directory, entry) {
  const path = directory + '/' + entry.name
  if (!entry.isDirectory() || !nativePath.test(path)) return unknownRun(path)
  const name = nativeName.exec(entry.name)
  const status = readStatus(common, path)
  // Read before the result: a hunt that ends in between has saved it by then.
  const state = huntState(common, dirname(directory), name ? Number(name[2]) : NaN)
  const data = readJson(common, path + '/result.json', 16 * MiB, { absent: true })
  if (!name && !isGraphResult(data) && status.data?.run?.id !== entry.name) return unknownRun(path)
  const kind = !name ? 'native-legacy' : name[1] === 'hunt' ? 'native-standalone' : 'native-autobuild'
  return { path, kind, provider: 'codex', time: name ? Number(name[2]) : NaN, status, data,
    // A result that cannot be read may be one that is being written. A folder without a time is from an old, ended run.
    state: data == null && name ? state : 'ended' }
}

function lastRun(data) {
  return Array.isArray(data?.runs) ? data.runs.at(-1) : null
}

function runKey(run) {
  if (typeof run?.head !== 'string' || !objectId.test(run.head) ||
      typeof run.at !== 'string' || !Number.isFinite(Date.parse(run.at))) return null
  return JSON.stringify([run.head, run.at])
}

function nativeMirror(run, native) {
  if (typeof run?.head !== 'string') return null
  const headOf = record => record.data?.head ?? record.status.data?.run?.head
  const startedWith = record => {
    if (typeof run.startedAt === 'string' && run.startedAt === record.data?.startedAt) return true
    // Native ledgers record their elapsed time rounded to the nearest second;
    // the native directory stores when that attempt started.
    const end = typeof run.at === 'string' ? Date.parse(run.at) : NaN
    return Number.isSafeInteger(run.duration_s) && Math.abs(end - run.duration_s * 1000 - record.time) < 1500
  }
  // A hunt that was killed wrote no head beside its logs: then its start time alone says which run it was.
  const mirror = native.find(record => headOf(record) === run.head && startedWith(record))
    ?? native.find(record => headOf(record) === undefined && startedWith(record))
  // Of several records of one run, the one that lists the most declined steps names them.
  if (mirror && listedDeclines(run).length > listedDeclines(mirror.run).length) mirror.run = run
  return mirror
}

function addLedgerRecords(common, directory, filenames, workflow, native) {
  const records = []
  const represented = new Set()
  const summaries = new Map()
  const ledgerFiles = filenames.filter(name => ledgerFilename.test(name))
  // Claim a duplicated snapshot in the current ledger before archived copies.
  ledgerFiles.sort((a, b) => Number(b === 'ledger.json') - Number(a === 'ledger.json') || a.localeCompare(b))
  let current = null, refreshed
  for (const name of ledgerFiles) {
    const path = directory + '/' + name
    let data = readJson(common, path, 16 * MiB, { absent: true })
    if (data === undefined) {
      // A ledger may move to an archive between listing and reading its old name.
      if (refreshed === undefined) {
        try {
          refreshed = new Set(entries(common, directory).map(entry => entry.name).filter(file => ledgerFilename.test(file)))
          for (const file of refreshed) if (!ledgerFiles.includes(file)) ledgerFiles.push(file)
          if (refreshed.has(name)) data = readJson(common, path, 16 * MiB)
        } catch { refreshed = null }
      }
      if (data === undefined && refreshed && !refreshed.has(name)) continue
      data ??= null
    }
    const run = lastRun(data)
    const key = runKey(run)
    const provider = workflow ? 'claude' : 'unknown'
    const currentLedger = name === 'ledger.json'
    const explicitClaude = Array.isArray(data?.coverage) && data.coverage.some(entry => entry?.provider === 'claude')
    let mirror = !explicitClaude && nativeMirror(run, native)
    // Old native ledgers do not have per-leaf outcomes or enough identity
    // fields to join. A current ledger with native artifacts and no evidence
    // of a separate Claude workflow is their summary, not a second run.
    if (!mirror && currentLedger && native.length && !explicitClaude &&
        (!workflow || (!run?.at && !data?.coverage?.length))) mirror = native.at(-1)
    if (mirror && data === null) mirror.unreadableLedger = path
    const record = { path, kind: 'ledger', provider, data }
    if ((!key || !represented.has(key)) && !mirror) records.push(record)
    if (key) represented.add(key)
    if (currentLedger) current = mirror || record

    if (Array.isArray(data?.runs)) data.runs.slice(0, -1).forEach((previous, index) => {
      const previousPath = path + '#runs[' + index + ']'
      const previousKey = runKey(previous) ?? previousPath
      if (!summaries.has(previousKey) && !nativeMirror(previous, native)) {
        summaries.set(previousKey, { record: { ...unknownRun(previousPath), previous }, previous })
      }
    })
  }

  // Keep a distinct Claude graph result, even when the current ledger has
  // since moved to another head. A matching snapshot supersedes the raw copy.
  if (workflow && filenames.includes('result.json')) {
    const path = directory + '/result.json'
    const data = readJson(common, path, 16 * MiB)
    if (isGraphResult(data)) {
      const matches = run => run?.head === data.head &&
        (!run.startedAt || !data.startedAt || run.startedAt === data.startedAt)
      const saved = records.find(record => matches(lastRun(record.data)))
      if (saved) saved.graph = { path, data }
      else {
        const record = { path, kind: 'workflow-result', provider: 'claude', data }
        records.push(record)
        current ??= record
        const prior = [...summaries].filter(([key, summary]) => !represented.has(key) && matches(summary.previous))
        if (prior.length === 1) represented.add(prior[0][0])
      }
    } else records.push(unknownRun(path))
  }
  for (const [key, summary] of summaries) {
    if (!represented.has(key)) records.push(summary.record)
  }
  return { records, current }
}

function* runRecords(common) {
  for (const group of entries(common, 'bughunt')) {
    if (metadata.has(group.name) && group.isDirectory()) continue
    const directory = 'bughunt/' + group.name
    if (!group.isDirectory()) {
      yield unknownRun(directory)
      continue
    }
    const problems = []
    const children = listRecords(common, directory, problems)
    const filenames = (children ?? []).map(entry => entry.name)
    const workflow = children?.some(entry => entry.name === 'run.js' && entry.isFile())
      && children.some(entry => entry.name === 'input.json' && entry.isFile())
    const nativeChildren = listRecords(common, directory + '/native', problems)
    const native = []
    for (const entry of nativeChildren ?? []) {
      const record = nativeRecord(common, directory + '/native', entry)
      if (record.kind === 'unknown') problems.push(record)
      else native.push(record)
    }
    native.sort((a, b) => (a.time || 0) - (b.time || 0) || a.path.localeCompare(b.path))
    const fillChildren = listRecords(common, directory + '/fills', problems)
    const { records, current } = addLedgerRecords(common, directory, filenames, workflow, native)
    const retained = [...native, ...records]
    if (children && !retained.length && !problems.length && !fillChildren?.length) {
      const path = directory + '/ledger.json'
      retained.push({ path, kind: 'ledger', provider: workflow ? 'claude' : 'unknown', data: null })
    }
    if (retained.length > 1) {
      const selected = current ?? native.at(-1)
      for (const record of retained) record.position = record === selected ? 'current' : 'superseded'
    }
    yield* problems
    yield* retained

    for (const fill of fillChildren ?? []) {
      const path = directory + '/fills/' + fill.name
      if (!fill.isDirectory()) {
        yield unknownRun(path)
        continue
      }
      const ledger = path + '/ledger.json'
      const data = readJson(common, ledger, 16 * MiB)
      yield { path: ledger, kind: 'fill', provider: data?.fill?.provider ?? 'unknown', data }
    }
  }
}

// The latest saved intake of the branch that a native run directory belongs to, or null. A later run overwrites it.
export const readIntake = (common, directory) => readJson(common, dirname(dirname(directory)) + '/intake.json', 16 * MiB)
// What the run in this native directory saved when it ended, or null.
export const readRunResult = (common, directory) => readJson(common, directory + '/result.json', 16 * MiB, { absent: true })

export function scanHuntRecords(common, observer) {
  const rows = new Map()
  // `more` is for the observer. othersUnknown: the hunt's other steps left no record, so this step is no part of a known
  // total. saved: the step has its own valid result, whether or not the host has accepted it yet.
  const count = (provider, step, outcome, path, alternate, more) => {
    if (!PROVIDERS.includes(provider)) provider = 'unknown'
    const key = provider + '/' + step
    if (!rows.has(key)) rows.set(key, { provider, step, completed: 0, declined: 0, ended: 0, unknown: 0 })
    rows.get(key)[outcome]++
    if (path) observer?.step?.({ provider, step, outcome, path, ...(alternate && { alternate }), ...more })
  }
  const diagnostics = new Set()
  const issue = (path, reason = 'unknown') => {
    const key = reason + ' ' + JSON.stringify(path)
    if (!diagnostics.has(key)) observer?.issue?.({ path, reason })
    diagnostics.add(key)
  }
  const ledgerDeclines = (run, path) => countDeclined(run, (provider, step, outcome) => {
    count(provider, step, outcome, path, undefined, { othersUnknown: true })
    if (observer) issue(path, 'listed in the ledger, no step records')
  })
  for (const record of runRecords(common)) {
    if (record.position) issue(record.path, record.position)
    if (record.kind === 'unknown') {
      ledgerDeclines(record.previous, record.path)
      count(record.provider, 'run', 'unknown')
      issue(record.path)
    } else if (record.kind.startsWith('native-')) {
      try {
        if (observer && record.unreadableLedger) issue(record.unreadableLedger)
        inspectNative(common, record, count, issue, observer)
        observer?.run?.({ ...record, usable: isGraphResult(record.data) })
      }
      catch {
        count(record.provider, 'run', 'unknown')
        issue(record.path)
      }
    } else inspectLedger(record, count, ledgerDeclines, issue, observer?.run)
  }

  return { rows: [...rows.keys()].sort().map(key => rows.get(key)), diagnostics: [...diagnostics].sort() }
}

// What one write took. A pipe that does not block is full until its reader catches up.
function writeSome(bytes, sent) {
  for (;;) {
    try { return writeSync(1, bytes, sent, bytes.length - sent) }
    catch (error) {
      if (error.code !== 'EAGAIN') throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

// Writes a report to standard output and returns the exit code. A file that takes only part of it is an error, which
// console.log does not notice. A reader that has seen enough, such as head, is none.
export function writeReport(command, text) {
  try {
    const bytes = Buffer.from(text + '\n')
    let sent = 0
    while (sent < bytes.length) {
      const written = writeSome(bytes, sent)
      if (written <= 0) throw Error('report output made no progress')
      sent += written
    }
    return 0
  } catch (error) {
    if (error.code === 'EPIPE') return 0
    console.error(`pandastack ${command}: could not write the report output`)
    return 1
  }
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

  let report
  try { report = scanHuntRecords(nativeCommonDirectory(repo)) }
  catch {
    console.error('pandastack provider-report: could not read the repository hunt store')
    return 1
  }
  const { rows, diagnostics } = report
  for (const line of diagnostics) console.error(line)
  const fields = ['provider', 'step', ...outcomes]
  return writeReport('provider-report', json ? JSON.stringify(rows, null, 2)
    : [fields.join('\t'), ...rows.map(row => fields.map(field => row[field]).join('\t'))].join('\n'))
}

function usage() {
  console.error('Usage: pandastack provider-report [--repo PATH] [--json]')
  return 1
}
