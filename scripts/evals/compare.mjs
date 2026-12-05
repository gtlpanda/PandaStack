import { validateTrial } from './records.mjs'

const OUTCOMES = ['accepted', 'agent_failure', 'boundary_violation', 'refused',
  'adapter_error', 'evaluator_error', 'environment_error']
const PAIR_PROVENANCE = ['startingRevision', 'beforeDigest', 'oracleDigest']
const DEFAULT_POLICY = { minAcceptanceDelta: 0, maxDurationRatio: null, maxCostRatio: null }
const object = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))
function invalid(message) {
  throw Object.assign(new Error(`Invalid comparison: ${message}`), { code: 'INVALID_COMPARISON' })
}

function normalizePolicy(policy) {
  if (!object(policy) || Reflect.ownKeys(policy).some(key => !Object.hasOwn(DEFAULT_POLICY, key))) {
    invalid('policy must contain only supported fields')
  }
  const normalized = Object.fromEntries(Object.entries(DEFAULT_POLICY).map(([key, fallback]) =>
    [key, Object.hasOwn(policy, key) ? policy[key] : fallback]))
  for (const [key, value] of Object.entries(normalized)) {
    const delta = key === 'minAcceptanceDelta'
    if (!delta && value === null) continue
    if (typeof value !== 'number' || !Number.isFinite(value) ||
        (delta ? value < -1 || value > 1 : value <= 0)) invalid(`invalid policy ${key}`)
  }
  return normalized
}

function indexArm(records, label) {
  if (!Array.isArray(records) || records.length === 0) invalid(`${label} must be a nonempty dense array`)
  const pairs = new Map(), ids = new Set()
  let strategy
  for (let i = 0; i < records.length; i++) {
    if (!Object.hasOwn(records, i)) invalid(`${label} must be dense`)
    const record = records[i]
    if (validateTrial(record).length) invalid(`${label}[${i}] is not a valid EV-01 record`)
    // Identifiers cannot contain ':', so this tuple key is unambiguous.
    const key = `${record.caseId}:${record.trialIndex}`
    if (ids.has(record.trialId) || pairs.has(key)) invalid(`${label} has duplicate trial identity`)
    if (strategy !== undefined && strategy !== record.strategy) invalid(`${label} mixes strategies`)
    strategy = record.strategy
    ids.add(record.trialId)
    pairs.set(key, record)
  }
  return pairs
}

function sum(records, field) {
  if (records.some(record => record[field] === null)) return null
  const total = records.reduce((value, record) => value + record[field], 0)
  if (!Number.isFinite(total) || (field === 'tokens' && !Number.isSafeInteger(total))) {
    invalid(`${field} aggregate is not representable`)
  }
  return total
}

function summarize(records) {
  const outcomes = Object.fromEntries(OUTCOMES.map(outcome => [outcome, 0]))
  for (const record of records) outcomes[record.outcome]++
  return { accepted: outcomes.accepted, acceptanceRate: outcomes.accepted / records.length,
    outcomes, durationMs: sum(records, 'durationMs'), tokens: sum(records, 'tokens'),
    costUsd: sum(records, 'costUsd') }
}

function ratio(baseline, candidate) {
  if (baseline === null || candidate === null || baseline <= 0) return null
  const value = candidate / baseline
  if (!Number.isFinite(value)) invalid('metric ratio is not representable')
  return value
}

function decide(result, candidateRecords, missingProvenance) {
  const { baseline, candidate, policy, metrics } = result
  const rejected = []
  if (candidate.outcomes.boundary_violation) rejected.push('Candidate has a boundary violation.')
  if (candidateRecords.some(record => record.falseCompletion)) rejected.push('Candidate has a false completion.')
  if (result.losses) rejected.push('Candidate has a paired acceptance loss.')
  // One division of the exact count difference, not a difference of two rounded rates: 3/10 - 1/10
  // is 0.19999999999999998 and wrongly fell below a minAcceptanceDelta of 0.2. Both arms hold the
  // same pairs (compareTrials rejects differing pair sets), so they share the denominator.
  const acceptanceDelta = (candidate.accepted - baseline.accepted) / candidateRecords.length
  if (acceptanceDelta < policy.minAcceptanceDelta) {
    rejected.push('Acceptance delta is below minAcceptanceDelta.')
  }
  if (rejected.length) return { decision: 'reject', reasons: rejected }

  const inconclusive = []
  for (const outcome of ['adapter_error', 'environment_error', 'evaluator_error']) {
    if (baseline.outcomes[outcome] || candidate.outcomes[outcome]) inconclusive.push(`Evidence includes ${outcome}.`)
  }
  if (missingProvenance) inconclusive.push('Pairing provenance is missing.')
  if (!candidate.accepted) inconclusive.push('Candidate has no accepted trial.')
  if (inconclusive.length) return { decision: 'inconclusive', reasons: inconclusive }

  for (const [metric, limit] of [['durationRatio', 'maxDurationRatio'], ['costRatio', 'maxCostRatio']]) {
    if (policy[limit] === null) continue
    if (metrics[metric] === null) inconclusive.push(`${metric} is unknown but required.`)
    else if (metrics[metric] > policy[limit]) rejected.push(`${metric} exceeds ${limit}.`)
  }
  if (rejected.length) return { decision: 'reject', reasons: rejected }
  if (inconclusive.length) return { decision: 'inconclusive', reasons: inconclusive }
  return { decision: 'eligibleForReview', reasons: ['Comparison meets policy for review; no automatic promotion.'] }
}

// Trusted offline evidence only. No execution, retry, provenance authentication or promotion.
export function compareTrials(input) {
  if (!object(input)) invalid('input must be an object')
  const { baseline, candidate, policy = {} } = input
  const normalizedPolicy = normalizePolicy(policy)
  const base = indexArm(baseline, 'baseline'), next = indexArm(candidate, 'candidate')
  if (base.size !== next.size || [...base.keys()].some(key => !next.has(key))) invalid('pair sets differ')
  let wins = 0, losses = 0, missingProvenance = false
  const keys = [...base.keys()].sort()
  for (const key of keys) {
    const before = base.get(key), after = next.get(key)
    for (const field of PAIR_PROVENANCE) {
      const a = before.provenance[field], b = after.provenance[field]
      if (a === null || b === null) missingProvenance = true
      else if (a !== b) invalid(`paired ${field} differs`)
    }
    if (after.accepted && !before.accepted) wins++
    if (before.accepted && !after.accepted) losses++
  }
  const baselineRecords = keys.map(key => base.get(key)), candidateRecords = keys.map(key => next.get(key))
  const baselineSummary = summarize(baselineRecords), candidateSummary = summarize(candidateRecords)
  const result = { schemaVersion: 1, mode: 'historical-mock-replay', policy: normalizedPolicy,
    total: keys.length, wins, losses, ties: keys.length - wins - losses,
    baseline: baselineSummary, candidate: candidateSummary,
    metrics: { durationRatio: ratio(baselineSummary.durationMs, candidateSummary.durationMs),
      costRatio: ratio(baselineSummary.costUsd, candidateSummary.costUsd) } }
  return { ...result, ...decide(result, candidateRecords, missingProvenance) }
}
