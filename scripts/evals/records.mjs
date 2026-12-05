// Offline evidence shape only: these records do not authenticate provenance.
const FIELDS = ['schemaVersion', 'mode', 'trialId', 'caseId', 'strategy', 'trialIndex',
  'outcome', 'accepted', 'falseCompletion', 'checks', 'durationMs', 'tokens', 'costUsd', 'provenance']
const PROVENANCE = { startingRevision: 40, referenceRevision: 40,
  beforeDigest: 64, afterDigest: 64, oracleDigest: 64, runnerDigest: 64 }
const OUTCOMES = ['accepted', 'agent_failure', 'boundary_violation', 'refused',
  'adapter_error', 'evaluator_error', 'environment_error']
const identifier = value => typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(value)?.[0] === value
const measurement = value => value === null ||
  (typeof value === 'number' && Number.isFinite(value) && value >= 0)
const object = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))

function exactFields(value, fields, path, errors) {
  if (!object(value)) {
    errors.push(`${path} must be an object`)
    return false
  }
  if (Reflect.ownKeys(value).length !== fields.length ||
      !fields.every(field => Object.hasOwn(value, field))) {
    errors.push(`${path} must contain exactly its required fields`)
  }
  return true
}

export function validateTrial(record) {
  const errors = []
  if (!exactFields(record, FIELDS, 'trial', errors)) return errors
  if (record.schemaVersion !== 1) errors.push('schemaVersion must be 1')
  if (record.mode !== 'historical-mock-replay') errors.push('mode must be historical-mock-replay')
  for (const field of ['trialId', 'caseId', 'strategy']) {
    if (!identifier(record[field])) errors.push(`${field} must be a valid identifier`)
  }
  if (!Number.isSafeInteger(record.trialIndex) || record.trialIndex < 1 || record.trialIndex > 10) {
    errors.push('trialIndex must be an integer from 1 to 10')
  }
  if (!OUTCOMES.includes(record.outcome)) errors.push('outcome must be a supported outcome')
  const accepted = record.outcome === 'accepted'
  if (record.accepted !== accepted) errors.push('accepted must agree with outcome')
  if (typeof record.falseCompletion !== 'boolean' || (accepted && record.falseCompletion)) {
    errors.push('falseCompletion must be boolean and false for accepted trials')
  }
  if (!Array.isArray(record.checks)) {
    errors.push('checks must be a dense array')
  } else {
    const ids = new Set()
    if (accepted && record.checks.length === 0) errors.push('accepted trials require checks')
    for (let i = 0; i < record.checks.length; i++) {
      if (!Object.hasOwn(record.checks, i)) {
        errors.push('checks must be a dense array')
        continue
      }
      const check = record.checks[i], path = `checks[${i}]`
      if (!exactFields(check, ['id', 'passed'], path, errors)) continue
      if (!identifier(check.id)) errors.push(`${path}.id must be a valid identifier`)
      if (ids.has(check.id)) errors.push(`${path}.id must be unique`)
      ids.add(check.id)
      if (typeof check.passed !== 'boolean' || (accepted && !check.passed)) {
        errors.push(`${path}.passed must be boolean and true for accepted trials`)
      }
    }
  }
  for (const field of ['durationMs', 'costUsd']) {
    if (!measurement(record[field])) errors.push(`${field} must be null or finite and nonnegative`)
  }
  if (record.tokens !== null && (!Number.isSafeInteger(record.tokens) || record.tokens < 0)) {
    errors.push('tokens must be null or a nonnegative safe integer')
  }
  if (exactFields(record.provenance, Object.keys(PROVENANCE), 'provenance', errors)) {
    for (const [field, length] of Object.entries(PROVENANCE)) {
      const value = record.provenance[field]
      if (value === null && !accepted) continue
      if (typeof value !== 'string' || value.length !== length || !/^[a-f0-9]+$/.test(value)) {
        errors.push(`provenance.${field} must be lowercase ${length}-hex${accepted ? '' : ' or null'}`)
      }
    }
  }
  return errors
}

export function createTrial(record) {
  const errors = validateTrial(record)
  if (errors.length) throw Object.assign(new Error(`Invalid trial: ${errors.join('; ')}`), { code: 'INVALID_TRIAL' })
  // Copy only the validated schema; never serialize caller-controlled extras.
  return Object.fromEntries(FIELDS.map(field => [field,
    field === 'checks' ? record.checks.map(({ id, passed }) => ({ id, passed })) :
      field === 'provenance' ? Object.fromEntries(Object.keys(PROVENANCE).map(key => [key, record.provenance[key]])) :
        record[field]]))
}
