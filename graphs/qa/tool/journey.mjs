// Validate and identify reviewed browser journeys from committed enrollment files.
import { basename } from 'node:path'
import { canonical, json, sha } from '../../../core/skills/native-runtime/boundary.mjs'
import { safeGit } from '../../hunt/skills/bughunt/git-env.mjs'
import { validate } from '../../site-qa/optional/site-qa/plan.mjs'

const testIdPattern = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*\.v[1-9][0-9]*$/
const revisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const enrollmentKeys = ['testId', 'fixtureId', 'journey', 'report']
const readEnrollmentKeys = [...enrollmentKeys, 'revision', 'path', 'digest', 'enrollmentDigest']
const valueActions = ['fill', 'text', 'value', 'press', 'select']
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export const isEnrollmentTestId = value => typeof value === 'string' && testIdPattern.test(value)
export const isEnrollmentRevision = value => typeof value === 'string' && revisionPattern.test(value)
export const isEnrollmentFixtureId = value => typeof value === 'string' && value.length > 0
export const isEnrollmentReport = isObject
export const isEnrollmentPath = (path, testId) => typeof path === 'string' && !path.startsWith('-') &&
  !/[\\\0]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..') &&
  (testId === undefined || basename(path) === testId + '.json')
export const hasOnlyReadEnrollmentFields = value => isObject(value) &&
  Object.keys(value).every(key => readEnrollmentKeys.includes(key))

function requireKeys(value, field, allowed) {
  if (!isObject(value)) throw new Error(`${field} must be an object`)
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unknown ${field} key: ${key}`)
  }
}

export function parseEnrollment(text) {
  if (typeof text !== 'string') throw new Error('enrollment must be JSON text')
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('enrollment must be valid JSON')
  }
  try {
    // Only a check: the classifier copies the enrollment with these limits, so refuse here what it could not carry.
    json(data)
  } catch {
    throw new Error('enrollment is too deep, too large or holds an unsupported value (such as a number out of range)')
  }
  requireKeys(data, 'enrollment', enrollmentKeys)
  const { testId, fixtureId, journey, report } = data
  if (!isEnrollmentTestId(testId)) throw new Error('Invalid testId')
  if (!isEnrollmentFixtureId(fixtureId)) throw new Error('Invalid fixtureId')
  if (report !== undefined && !isEnrollmentReport(report)) throw new Error('report must be an object')
  planOf(journey, 'http://127.0.0.1:1')
  return { testId, fixtureId, journey, report: report ?? null }
}

export function planOf(journey, origin) {
  requireKeys(journey, 'journey', ['name', 'path', 'steps'])
  // URL parsing strips tabs and newlines and treats backslashes as slashes in the authority.
  const path = typeof journey.path === 'string' ? journey.path.replace(/[\t\n\r]/g, '') : ''
  if (!/^\/(?![/\\])/.test(path)) throw new Error('journey.path must be origin-relative')
  if (!Array.isArray(journey.steps)) throw new Error('journey.steps must be an array')
  for (const step of journey.steps) {
    const keys = ['action']
    if (step?.action !== 'reload') keys.push('selector')
    if (valueActions.includes(step?.action)) keys.push('value')
    requireKeys(step, 'journey.steps', keys)
  }
  const plan = { environment: 'disposable', origin, journeys: [journey] }
  validate(plan)
  return plan
}

export function journeyDigest(journey) {
  return sha(canonical(journey))
}

function git(repo, args, field, options) {
  const result = safeGit(repo, args, options)
  if (!result.ok) throw new Error(`Cannot read enrollment ${field}`)
  return result.stdout
}

export function readEnrollmentAt(repo, revision, path) {
  if (!isEnrollmentRevision(revision)) throw new Error('Invalid revision')
  if (!isEnrollmentPath(path)) throw new Error('Invalid enrollment path')
  // Equality also rules out hex refnames, abbreviations in SHA-256 repos and peeled tags.
  const commit = git(repo, ['rev-parse', '--verify', revision + '^{commit}'], 'revision').trim()
  if (commit !== revision) throw new Error('revision must be a full commit ID')
  const entry = git(repo, ['ls-tree', '-z', revision, '--', path], 'path')
  const header = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)
  if (!header || entry.slice(header[0].length) !== path + '\0') throw new Error('path must name a regular file')
  const blob = header[1]
  const size = Number(git(repo, ['cat-file', '-s', blob], 'size'))
  if (size > 64 * 1024) throw new Error('enrollment size exceeds 64 KiB')
  const bytes = git(repo, ['cat-file', 'blob', blob], 'path', { raw: true })
  const data = parseEnrollment(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  if (!isEnrollmentPath(path, data.testId)) throw new Error('testId must match the enrollment file name')
  return { ...data, revision, path, digest: journeyDigest(data.journey), enrollmentDigest: sha(bytes) }
}
