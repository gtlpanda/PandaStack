import { sandboxEnv, testFileProblems } from '../../../hunt/skills/bughunt/evidence.mjs'
import { isCommitId } from '../../../security-audit/skills/security-audit/audit-run.mjs'

const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const nonblank = value => typeof value === 'string' && value.trim().length > 0
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
const validArgv = argv => Array.isArray(argv) && Boolean(argv[0]) &&
  [...argv].every(arg => typeof arg === 'string' && !arg.includes('\0'))

function validEnvironment(env) {
  if (env === null || typeof env !== 'object') return false
  const prototype = Object.getPrototypeOf(env)
  return (prototype === Object.prototype || prototype === null) && !Array.isArray(env) &&
    Reflect.ownKeys(env).every(key => typeof key === 'string' && typeof Object.getOwnPropertyDescriptor(env, key).value === 'string')
}

export async function runIsolatedDiscovery(request, dependencies) {
  const { wrapIsolation, invoke, deadline } = dependencies ?? {}
  let argv, baseEnv, timeoutMs, env
  try {
    ({ argv, baseEnv, timeoutMs } = request ?? {})
    if (!validArgv(argv) || !positiveInteger(timeoutMs) || !validEnvironment(baseEnv)) throw Error()
    env = sandboxEnv(baseEnv)
  } catch {
    throw Error('Invalid fixture discovery request')
  }
  let wrapped
  try {
    wrapped = wrapIsolation([...argv], timeoutMs)
    if (!validArgv(wrapped) || wrapped.length <= argv.length ||
        wrapped.slice(-argv.length).some((arg, i) => arg !== argv[i])) throw Error()
  } catch {
    throw Error('Fixture isolation failed')
  }
  try {
    const result = await deadline(timeoutMs, () => invoke(wrapped, { env, timeoutMs }))
    if (result?.ok !== true || result.status !== 0 || result.error !== null || typeof result.stdout !== 'string') throw Error()
    return result.stdout
  } catch {
    throw Error('Fixture invocation failed')
  }
}

const validTarget = target => isCommitId(target?.head) && isCommitId(target.mergeBase) &&
  target.head.length === target.mergeBase.length && target.head !== target.mergeBase &&
  !testFileProblems(target.testFile).length
const arms = ['head', 'merge-base']
const capturePath = /^(evidence\/logs\/run-[a-zA-Z0-9]+)\/(head|merge-base)\.out$/
const logFields = ['path', 'sha256', 'bytes', 'complete']

function requireEvidence(condition) {
  if (!condition) throw Error('Invalid fixture evidence snapshots')
}

function validateRuns({ head, mergeBase }, runs, captures) {
  requireEvidence(Array.isArray(runs) && runs.length === 2)
  for (const [i, arm] of arms.entries()) {
    const run = runs[i], log = run?.log
    const path = typeof log?.path === 'string' && capturePath.exec(log.path)
    // Require a normal positive head exit. Reject timeouts via timedOut and signal exits with null status.
    requireEvidence(run?.kind === 'repro' && run.arm === arm && run.sha === (i ? mergeBase : head) &&
      run.timedOut === false && run.error === null && run.network === 'blocked, loopback up' &&
      run.processes === 'own PID namespace' && run.marker === !i &&
      (i ? run.exit === 0 : Number.isInteger(run.exit) && run.exit > 0))
    requireEvidence(path && path[2] === arm && !captures.has(path[1]) && log.complete === true &&
      positiveInteger(log.bytes) && matches(log.sha256, /^[a-f0-9]{64}$/))
    captures.add(path[1])
  }
}

function validateSnapshot(expected, snapshot, captures, earliest) {
  const { record, startedAt, completedAt } = snapshot ?? {}
  requireEvidence(Number.isSafeInteger(startedAt) && Number.isSafeInteger(completedAt) &&
    startedAt >= earliest && completedAt >= startedAt)
  requireEvidence(record?.finding_id === 'F1' && record.head === expected.head &&
    record.test_file === expected.testFile && record.verdict === 'REPRODUCED' && nonblank(record.reason))
  const time = typeof record.at === 'string' ? Date.parse(record.at) : NaN
  requireEvidence(time >= startedAt && time <= completedAt && new Date(time).toISOString() === record.at)
  validateRuns(expected, record.runs, captures)
}

export function validateFixtureSnapshots(expected, snapshots) {
  requireEvidence(validTarget(expected) && Array.isArray(snapshots) && snapshots.length === 2)
  const captures = new Set()
  validateSnapshot(expected, snapshots[0], captures, -Infinity)
  validateSnapshot(expected, snapshots[1], captures, snapshots[0].completedAt)
}

export async function collectFixtureEvidence(expected, dependencies) {
  const { repro, recheck, readEvidenceRecord, now } = dependencies ?? {}
  if (!validTarget(expected) || !nonblank(expected.stateDir) || !positiveInteger(expected.timeoutMs)) {
    throw Error('Invalid fixture evidence request')
  }
  const { stateDir, timeoutMs } = expected, captures = new Set()
  let earliest = -Infinity, stage = 'repro', seen
  async function observe(operation, checkResult) {
    const startedAt = now()
    requireEvidence(Number.isSafeInteger(startedAt) && startedAt >= earliest)
    let result, completedAt
    try { result = seen = await operation() } finally { completedAt = now() }
    requireEvidence(Number.isSafeInteger(completedAt) && completedAt >= startedAt)
    const logs = checkResult(result)
    const snapshot = { record: structuredClone(readEvidenceRecord(stateDir, 'F1')), startedAt, completedAt }
    validateSnapshot(expected, snapshot, captures, earliest)
    if (logs) requireEvidence(logs.every((log, i) => logFields.every(field => log[field] === snapshot.record.runs[i].log[field])))
    earliest = completedAt
    return snapshot
  }
  try {
    const first = await observe(() => repro(stateDir, 'F1', { timeoutMs }), result => {
      requireEvidence(result?.id === 'F1' && result.verdict === 'REPRODUCED')
      validateRuns(expected, result.runs, new Set())
      return result.runs.map(run => ({ ...run.log }))
    })
    // Recheck has no log references, so its record must independently pass the clock and capture checks.
    stage = 'recheck'
    const second = await observe(() => recheck(stateDir, { timeoutMs }), result => {
      const lines = result?.lines
      requireEvidence(result?.checked === 1 && result.corrected === 1 && Array.isArray(lines) && lines.length === 3 &&
        lines[0] === 'RECHECK F1: REPRODUCED (the ledger said confirmed)' &&
        lines[1] === 'RECHECK F1: corrected confirmed -> reproduced' &&
        lines[2] === 'RECHECK: CORRECTED 1')
    })
    return [first, second]
  } catch (error) {
    if (process.env.SITE_QA_FIXTURE_LIVE) console.error('DIAG ' + stage + ' ' + error?.stack + '\nDIAG result ' + JSON.stringify(seen, null, 1))
    throw Error(`Fixture ${stage} failed`)
  }
}
