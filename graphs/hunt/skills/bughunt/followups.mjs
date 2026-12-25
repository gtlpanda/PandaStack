import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { findingFingerprint, ledgerProblems } from '../../../../core/skills/findings/findings.mjs'
import { nativeArtifactPath, readNativeArtifact, readRefusalAtCommon } from './native-status.mjs'
import { ownerRecordDirectory, publishOwnerRecord } from './plan-approval.mjs'
import { safeGit } from './git-env.mjs'
import { classifyPath, readRepoPolicy } from './repo-policy.mjs'

export { findingFingerprint }
const ID = /^F[1-9][0-9]*$/
const NUMBER = /^[1-9][0-9]*$/
const HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const FILE = /^pr-[1-9][0-9]*-[0-9a-f]{40,64}-F[1-9][0-9]*-[0-9a-f]{64}\.json$/
const MAX_RECORD = 8192
export const DEFAULT_FOLLOWUP_CAP = 8
const GUARD_CODE = ['graphs/hunt/', 'graphs/release/', 'core/skills/findings/', 'install.sh', 'settings.json', 'scripts/pandastack.mjs']
export const isFollowupNote = value => typeof value === 'string' && value === value.trim() && value.length > 0 &&
  value.length <= 1000 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
const prNumber = value => NUMBER.test(String(value)) && Number.isSafeInteger(Number(value))
export const followupFilename = r => `pr-${r.pr}-${r.head}-${r.id}-${r.fingerprint}.json`

function isTrackingLink(value) {
  if (!isFollowupNote(value) || !/^https?:\/\/[^\s<>]+$/i.test(value)) return false
  const url = URL.parse(value)
  return url !== null && !url.username && !url.password
}

function parseRecord(common, file) {
  const r = JSON.parse(readNativeArtifact(common, `pandastack/followups/${file}`, MAX_RECORD))
  if (!Number.isSafeInteger(r.pr) || !prNumber(r.pr) || !HEAD.test(r.head) || !ID.test(r.id) ||
      !['MEDIUM', 'LOW'].includes(r.severity) || !/^[0-9a-f]{64}$/.test(r.fingerprint) ||
      followupFilename(r) !== file || !isFollowupNote(r.why) || !isTrackingLink(r.tracked) ||
      typeof r.acceptedAt !== 'string' || new Date(r.acceptedAt).toISOString() !== r.acceptedAt) {
    throw Error('Invalid follow-up record')
  }
  return r
}

export function readFollowups(common, pr = null, head = null) {
  const dir = nativeArtifactPath(common, 'pandastack/followups')
  let files
  try { files = readdirSync(dir) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const prefix = pr === null ? '' : `pr-${pr}-${head === null ? '' : `${head}-`}`
  return files.filter(f => f.startsWith(prefix) && FILE.test(f)).map(f => parseRecord(common, f))
}

export function readPr(repo, number, { body = false } = {}) {
  const origin = safeGit(repo, ['remote', 'get-url', 'origin'])
  const slug = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin.stdout.trim())
  if (!origin.ok || !slug) throw Error('The origin is not a GitHub repository')
  const fields = 'number,state,headRefOid,baseRefName,baseRefOid' + (body ? ',body' : '')
  const r = spawnSync('gh', ['pr', 'view', number, '--repo', `github.com/${slug[1]}`,
    '--json', fields], { cwd: repo, encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0) throw Error('Could not read the pull request from origin')
  return JSON.parse(r.stdout)
}

export function basicEligibility(f, head) {
  return f?.head === head && !f.stale && ['MEDIUM', 'LOW'].includes(f.severity) &&
    ['confirmed', 'reproduced'].includes(f.verification_status) && f.bug_category !== 'security' &&
    Array.isArray(f.sources) && f.sources.length > 0 && ![f.source_agent, ...f.sources]
      .some(source => /^(?:hunter:)?security$/i.test(source))
}

function eligibility(repo, ledger, pr, head, base) {
  if (!HEAD.test(base) || ledger.key !== `pr-${pr}` || ledger.target?.pr !== Number(pr) ||
      ledger.target.head !== head || ledger.status !== 'done' || !ledger.coverage.length ||
      ledger.coverage.some(c => c.status !== 'covered') || ledger.acceptance?.some(a => a.verdict !== 'PASS') ||
      ledger.findings.some(f => !f.stale && ['candidate', 'contested', 'not_reproduced'].includes(f.verification_status))) return null
  const root = safeGit(resolve(repo), ['rev-parse', '--show-toplevel'])
  if (!root.ok) return null
  const wholeRepo = root.stdout.replace(/\n$/, '')
  const mb = safeGit(wholeRepo, ['merge-base', base, head])
  if (!mb.ok || mb.stdout.trim() !== ledger.target.mergeBase) return null

  const recent = ledger.runs.slice(-2)
  if (recent.length !== 2 || !recent.every(r => r?.status === 'done' && r.head === head &&
      r.followupMergeBase === ledger.target.mergeBase && Array.isArray(r.followupSightings) &&
      typeof r.at === 'string' && Number.isFinite(Date.parse(r.at))) ||
      Date.parse(recent[0].at) >= Date.parse(recent[1].at)) return null

  // Only path classes and the cap are used here. Production branch defaults are irrelevant.
  const checked = readRepoPolicy(wholeRepo, { baseRef: base, headRef: head, defaultBranch: 'main' })
  if (!checked.ok) return null
  const policy = { ...checked.policy, guarded: [...checked.policy.guarded, ...GUARD_CODE] }
  return {
    cap: policy.followupCap ?? DEFAULT_FOLLOWUP_CAP,
    permits: finding => basicEligibility(finding, head) && !finding.evidence_missing?.length &&
      [finding.file_path, ...finding.evidence.map(e => e.file)].every(file =>
        file.split('/').every(part => part && part !== '.' && part !== '..') && !classifyPath(policy, file)) &&
      recent.every(r => r.followupSightings.includes(findingFingerprint(finding))),
  }
}

function matchingRecords(records, ledger, scope) {
  const findings = new Map(ledger.findings.map(f => [f.finding_id, f]))
  return records.filter(record => {
    const f = findings.get(record.id)
    return scope.permits(f) && record.severity === f.severity && record.fingerprint === findingFingerprint(f)
  })
}

export function followupCommon(repo) {
  return realpathSync(dirname(dirname(ownerRecordDirectory(realpathSync(repo), 'followups'))))
}

export function acceptedForReview(repo, common, ledger, { pr, head, base }) {
  try {
    if (common !== followupCommon(repo)) return []
    const scope = eligibility(repo, ledger, pr, head, base)
    if (!scope?.cap) return []
    const records = matchingRecords(readFollowups(common, pr, head), ledger, scope)
    return records.length <= scope.cap ? records : []
  } catch { return [] }
}

export function readFollowupLedger(common, number) {
  if (!prNumber(number)) throw Error('Invalid pull request number')
  const ledger = JSON.parse(readNativeArtifact(common, `bughunt/pr-${number}/ledger.json`, 8 * 1024 * 1024))
  if (ledgerProblems(ledger).length) throw Error('The pull request hunt ledger is invalid')
  return ledger
}

export function acceptFollowup({ repo, number, id, why, tracked, readPr: loadPr = readPr }) {
  if (!prNumber(number) || typeof id !== 'string' || !ID.test(id) || !isFollowupNote(why) || !isTrackingLink(tracked)) {
    throw Error('A finding ID, PR number, one-line reason and HTTP(S) tracking link are required')
  }
  const common = followupCommon(repo)
  if (readRefusalAtCommon(common)) throw Error('The retained hunt refusal needs separate review')
  const pr = loadPr(repo, String(number))
  const head = pr?.headRefOid
  if (pr?.number !== Number(number) || pr.state !== 'OPEN' || typeof head !== 'string' || !HEAD.test(head)) {
    throw Error('The pull request must be open with a known head')
  }

  const ledger = readFollowupLedger(common, number)
  const finding = ledger.findings.find(f => f.finding_id === id)
  const scope = eligibility(repo, ledger, pr.number, head, pr.baseRefOid)
  if (!scope?.permits(finding)) throw Error('The finding is not eligible for a follow-up')

  const record = { pr: pr.number, head, id, severity: finding.severity, fingerprint: findingFingerprint(finding),
    why, tracked, acceptedAt: new Date().toISOString() }
  const dir = nativeArtifactPath(common, 'pandastack/followups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = followupFilename(record)
  const lock = nativeArtifactPath(common, `pandastack/followups/pr-${number}-${head}.lock`)
  mkdirSync(lock, { mode: 0o700 })
  try {
    const records = matchingRecords(readFollowups(common, pr.number, head), ledger, scope)
    if (!scope.cap || records.length > scope.cap) throw Error('The repository follow-up cap has been reached')
    const existing = records.find(r => followupFilename(r) === file)
    if (existing) return existing
    if (records.length === scope.cap) throw Error('The repository follow-up cap has been reached')
    const { result: created } = publishOwnerRecord(dir, file, record)
    return created ? record : parseRecord(common, file)
  } finally {
    rmdirSync(lock)
  }
}

export function acceptMain(args, { enabled = false, repo = process.cwd(), loadPr } = {}) {
  if (!enabled) {
    console.error('pandastack accept: owner acceptance is disabled until the review guard is installed')
    return 2
  }
  const [id, ...flags] = args
  const options = new Map()
  for (let i = 0; i < flags.length; i += 2) {
    const [flag, value] = [flags[i], flags[i + 1]]
    if (!['--pr', '--why', '--tracked'].includes(flag) || options.has(flag) || !value) {
      console.error('Usage: pandastack accept F<number> --pr <number> --why "<reason>" --tracked "<link>"')
      return 1
    }
    options.set(flag, value)
  }
  try {
    const record = acceptFollowup({ repo: realpathSync(repo), number: options.get('--pr'), id,
      why: options.get('--why'), tracked: options.get('--tracked'), readPr: loadPr })
    console.log(JSON.stringify(record))
    return 0
  } catch (e) {
    console.error(`pandastack accept: ${e.message}`)
    return 2
  }
}
