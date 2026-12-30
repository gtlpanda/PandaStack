// Classify a captured browser journey against the QA host's independent observation request.
import { fields, json, nonempty, record, sha } from '../../../core/skills/native-runtime/boundary.mjs'
import { summarize } from '../../site-qa/optional/site-qa/plan.mjs'
import {
  hasOnlyReadEnrollmentFields, isEnrollmentFixtureId, isEnrollmentPath, isEnrollmentReport,
  isEnrollmentRevision, isEnrollmentTestId, journeyDigest, planOf
} from './journey.mjs'

const invocation = /^qa-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const millis = value => Number.isSafeInteger(value) && value >= 0
const strings = value => Array.isArray(value) && value.every(nonempty)
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key))

const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }]
const rowKeys = ['name', 'viewport', 'status', 'completedSteps', 'signals', 'discovered', 'exercised', 'at']

function requestOf(expected) {
  const { enrollment, invocationId, resetId, startedAtMs, budgetMs, expiresAtMs } = fields(expected)
  const reviewed = json(enrollment)
  if (!hasOnlyReadEnrollmentFields(reviewed)) return null
  const { testId, fixtureId, revision, path, report, digest: enrolledDigest, enrollmentDigest, journey } = reviewed
  if (!isEnrollmentTestId(testId) || !isEnrollmentFixtureId(fixtureId) || !isEnrollmentRevision(revision) ||
      !isEnrollmentPath(path, testId) || (report !== null && !isEnrollmentReport(report)) ||
      !digest(enrollmentDigest) || typeof invocationId !== 'string' || !invocation.test(invocationId) ||
      !nonempty(resetId) || !millis(startedAtMs) || !millis(expiresAtMs) || expiresAtMs <= startedAtMs) return null
  planOf(journey, 'http://127.0.0.1:1')
  const checkedDigest = journeyDigest(journey)
  if (checkedDigest !== enrolledDigest) return null
  return {
    binding: { testId, fixtureId, revision, journeyDigest: checkedDigest, enrollmentDigest,
      invocationId, resetId, startedAtMs, budgetMs, expiresAtMs },
    name: journey.name, steps: journey.steps.length, assertion: journey.steps.at(-1).action
  }
}

function bindingProblem(expected, actual) {
  if (!exact(actual, Object.keys(expected))) return 'invalid-artifact'
  if (actual.revision !== expected.revision) return 'stale'
  if (actual.invocationId !== expected.invocationId) return 'wrong-invocation'
  if (actual.resetId !== expected.resetId) return 'wrong-reset'
  if (['testId', 'fixtureId', 'journeyDigest', 'enrollmentDigest'].some(key => actual[key] !== expected[key])) {
    return 'changed-journey'
  }
  if (actual.budgetMs !== expected.budgetMs) return 'budget'
  if (actual.startedAtMs !== expected.startedAtMs || actual.expiresAtMs !== expected.expiresAtMs) return 'invalid-time'
  return null
}

function rowProblem(rows, { name, steps, assertion }) {
  if (!Array.isArray(rows) || rows.length !== viewports.length || !viewports.every(({ width, height }) =>
    rows.some(row => exact(row?.viewport, ['width', 'height']) &&
      row.viewport.width === width && row.viewport.height === height))) return 'invalid-viewports'

  for (const row of rows) {
    if (Object.keys(row).some(key => !rowKeys.includes(key)) || row.name !== name ||
        !Array.isArray(row.signals) || row.signals.length || !strings(row.discovered) || !strings(row.exercised)) {
      return 'incomplete-run'
    }
    const passed = row.status === 'passed' && row.completedSteps === steps && !Object.hasOwn(row, 'at')
    const mismatch = row.status === 'mismatch' && row.completedSteps === steps - 1 &&
      ['text', 'value'].includes(assertion) && row.at === assertion
    if (!passed && !mismatch) return 'incomplete-run'

    if (!row.discovered.length || summarize([row]).untested.length) return 'missed-control'
  }
  return rows[0].status === rows[1].status ? null : 'mixed-outcomes'
}

// The host supplies the digest from its capture boundary and a clock independent of the captured bytes.
export function classifyObservation(expected, capture, nowMs) {
  let binding = null
  let artifact = null
  const result = (reason, status = 'inconclusive') => ({ schemaVersion: 1, status, reason, binding, artifact })

  let request
  try {
    request = requestOf(expected)
  } catch {
    return result('invalid-expected')
  }
  if (!request) return result('invalid-expected')
  const { startedAtMs, expiresAtMs, budgetMs } = request.binding
  if (!millis(budgetMs) || budgetMs === 0) return result('budget')
  binding = request.binding

  if (capture == null) return result('missing-artifact')
  let payload, sha256
  try {
    const supplied = fields(capture)
    sha256 = supplied.sha256
    if (!Buffer.isBuffer(supplied.bytes) || !digest(sha256)) return result('invalid-artifact')
    const bytes = Buffer.from(supplied.bytes)
    if (sha(bytes) !== sha256) return result('altered-artifact')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    payload = JSON.parse(text)
    // A round trip rejects duplicate keys and ambiguous representations.
    if (JSON.stringify(payload) !== text || !exact(payload, ['schemaVersion', 'binding', 'completedAtMs', 'rows']) ||
        payload.schemaVersion !== 1) return result('invalid-artifact')
  } catch {
    return result('invalid-artifact')
  }

  const mismatch = bindingProblem(binding, payload.binding)
  if (mismatch) return result(mismatch)
  const { completedAtMs, rows } = payload
  if (!millis(nowMs) || !millis(completedAtMs) || completedAtMs < startedAtMs || completedAtMs > nowMs) {
    return result('invalid-time')
  }
  if (nowMs >= expiresAtMs) return result('expired-artifact')
  if (completedAtMs - startedAtMs >= budgetMs) return result('budget')

  artifact = { sha256, completedAtMs }
  const problem = rowProblem(rows, request)
  return problem ? result(problem) : result(null, rows[0].status === 'passed' ? 'passed' : 'failed')
}
