// Fixed historical interventions only; imported artifacts never execute a replay.
import { createHash } from 'node:crypto'
import { CASE, replay } from './replay.mjs'
import { createTrial, validateTrial } from './records.mjs'

const SCENARIOS = ['before', 'reference', 'partial']
const FIELDS = ['schemaVersion', 'kind', 'mode', 'scenario', 'repetitions', 'caseIds', 'trials', 'digest']
const PROVENANCE = ['startingRevision', 'referenceRevision', 'beforeDigest', 'afterDigest', 'oracleDigest', 'runnerDigest']
const repetitionsValid = value => Number.isSafeInteger(value) && value >= 1 && value <= 10
const trialId = (scenario, index) => `${scenario}-${CASE.id}-${index}`
const object = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))
function invalid(message) {
  throw Object.assign(new Error(`Invalid suite: ${message}`), { code: 'INVALID_SUITE' })
}
export const artifactDigest = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex')
export const sealArtifact = payload => ({ ...payload, digest: artifactDigest(payload) })

export function validateSuite(artifact) {
  if (!object(artifact) || Reflect.ownKeys(artifact).length !== FIELDS.length ||
      !FIELDS.every(field => Object.hasOwn(artifact, field))) invalid('unsupported artifact fields')
  const { digest, ...payload } = artifact
  if (typeof digest !== 'string' || digest.length !== 64 || !/^[a-f0-9]+$/.test(digest) ||
      artifactDigest(payload) !== digest) invalid('digest mismatch')
  if (artifact.schemaVersion !== 1 || artifact.kind !== 'eval-suite' ||
      artifact.mode !== 'historical-mock-replay') invalid('unsupported artifact')
  if (!SCENARIOS.includes(artifact.scenario) || !repetitionsValid(artifact.repetitions)) invalid('invalid schedule')
  if (!Array.isArray(artifact.caseIds) || artifact.caseIds.length !== 1 ||
      artifact.caseIds[0] !== CASE.id) invalid('unknown case schedule')
  if (!Array.isArray(artifact.trials) || artifact.trials.length !== artifact.repetitions) invalid('incomplete schedule')
  const ids = new Set(), indices = new Set()
  for (const trial of artifact.trials) {
    if (validateTrial(trial).length) invalid('invalid trial record')
    if (trial.caseId !== CASE.id || trial.strategy !== artifact.scenario ||
        trial.trialIndex > artifact.repetitions || trial.trialId !== trialId(artifact.scenario, trial.trialIndex) ||
        trial.falseCompletion || ids.has(trial.trialId) || indices.has(trial.trialIndex)) invalid('inconsistent trial schedule')
    for (const [field, revision] of [['startingRevision', CASE.before], ['referenceRevision', CASE.repair]]) {
      if (trial.provenance[field] !== null && trial.provenance[field] !== revision) invalid('inconsistent historical revision')
    }
    ids.add(trial.trialId)
    indices.add(trial.trialIndex)
  }
  return artifact
}

export function runSuite(options) {
  if (!object(options) || Reflect.ownKeys(options).length !== 2 ||
      !Object.hasOwn(options, 'scenario') || !Object.hasOwn(options, 'repetitions') ||
      !SCENARIOS.includes(options.scenario) || !repetitionsValid(options.repetitions)) invalid('expected scenario and repetitions (1..10)')
  const { scenario, repetitions } = options
  const trials = []
  for (let trialIndex = 1; trialIndex <= repetitions; trialIndex++) {
    let result
    try { result = replay({ scenario }) } catch {
      // An unexpected local I/O/cleanup failure must not drop a scheduled trial.
      result = { outcome: 'environment_error', accepted: false, checks: [],
        durationMs: null, tokens: null, costUsd: null,
        startingRevision: CASE.before, referenceRevision: CASE.repair }
    }
    trials.push(createTrial({ schemaVersion: 1, mode: 'historical-mock-replay',
      trialId: trialId(scenario, trialIndex), caseId: CASE.id, strategy: scenario, trialIndex,
      outcome: result.outcome, accepted: result.accepted, falseCompletion: false,
      checks: result.checks, durationMs: result.durationMs, tokens: result.tokens, costUsd: result.costUsd,
      provenance: Object.fromEntries(PROVENANCE.map(field => [field, result[field] ?? null])) }))
  }
  return validateSuite(sealArtifact({ schemaVersion: 1, kind: 'eval-suite',
    mode: 'historical-mock-replay', scenario, repetitions, caseIds: [CASE.id], trials }))
}
