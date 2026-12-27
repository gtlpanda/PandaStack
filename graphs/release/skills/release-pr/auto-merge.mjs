// auto-merge.mjs - the auto-merge verb (automerge-switch S2a). Under autoMerge "all" in the base's
// .pandastack/merge-policy.json, a PR an agent opened merges with no person: once its required checks pass, pinned to
// the head that was judged, at most once per head, and recorded in policy-merges.jsonl.
//   node auto-merge.mjs run --repo DIR --pr N
// stdout is one JSON line: { status, pr, ... }. status and exit code:
//   merged, pending (judge it again later; nothing is handed to GitHub)            0
//   person (reasons), needs-hunt (only the hunt rule failed), behind (update it)   2
//   not-merged, escalate (the merge may or may not have happened), unreadable      3
//   bad usage                                                                       1
// One round: read the PR's base and head; fetch the base when origin/<base> is not its tip on GitHub (liveBaseTip),
// and the PR head when the clone lacks it; collect every fact (merge-facts) and judge them (evaluateAll). It never
// arms GitHub's auto-merge and never passes --admin. Its own module, not a release-native verb: cp-08 limits the git
// and gh calls release-native makes.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildEnv } from '../../../build/skills/build-app/driver/proc.mjs'
import { safeGit } from '../../../hunt/skills/bughunt/git-env.mjs'
import { liveBaseTip } from '../../../hunt/skills/bughunt/gate.mjs'
import { collectFacts, defaultGh, localBaseOid } from './merge-facts.mjs'
import { evaluateAll } from './merge-policy.mjs'
import { appendRecord, mergeBody, MERGED_BY, pandastackDir } from './merge-record.mjs'

const CODES = { merged: 0, pending: 0, person: 2, 'needs-hunt': 2, behind: 2, 'not-merged': 3, escalate: 3, unreadable: 3 }
const OID = /^[0-9a-f]{40}$/
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/
const MARKER_FRESH_MS = 5 * 60_000
const UNKNOWN = 'the merge may or may not have happened: read the pull request before anything else'
const READBACK = 'state,url,mergeCommit,mergedAt,headRefOid,baseRefName'

// git fetch of origin's base branch into origin/<base>, and of the PR's head when withHead, with the person's own git
// config (a private remote authenticates; safeGit's empty config does not) and the repo's hooks off. Returns whether
// git exited 0.
export function fetchFor(repo, base, pr, withHead) {
  const env = buildEnv()
  for (const k of Object.keys(env)) if (k.startsWith('GIT_') && !k.startsWith('GIT_SSH') && k !== 'GIT_ASKPASS') delete env[k]
  const refs = [`+refs/heads/${base}:refs/remotes/origin/${base}`, ...(withHead ? [`refs/pull/${pr}/head`] : [])]
  const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'fetch', '--no-tags', '--quiet', 'origin', ...refs],
    { env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 120_000 })
  return !r.error && r.status === 0
}

const json = (r) => { if (!r.ok) return null; try { const v = JSON.parse(r.stdout); return v !== null && typeof v === 'object' ? v : null } catch { return null } }
const isBranch = b => typeof b === 'string' && BRANCH.test(b) && !b.includes('..') && !b.endsWith('/') && !b.endsWith('.lock')
const hasCommit = (repo, sha) => safeGit(repo, ['cat-file', '-e', `${sha}^{commit}`]).ok

// One round of the verb for PR pr in the checkout at repo. gh(args) returns { ok, status, stdout, error }; fetch is
// fetchFor's shape. Returns { status, pr, ..., code }.
export function autoMerge({ repo, pr, gh = defaultGh(repo), fetch = fetchFor, now = Date.now }) {
  const done = (status, more = {}) => ({ status, pr, ...more, code: CODES[status] })
  const viewed = gh(['pr', 'view', String(pr), '--json', 'baseRefName,headRefOid'])
  const first = json(viewed)
  if (first === null || !isBranch(first.baseRefName) || typeof first.headRefOid !== 'string' || !OID.test(first.headRefOid)) {
    return done('unreadable', { error: viewed.ok ? 'gh pr view gave no usable base branch and head commit' : `gh pr view failed: ${viewed.error}` })
  }
  const { baseRefName: base, headRefOid: firstHead } = first
  let markers
  try { markers = join(pandastackDir(repo), 'automerge', String(pr)) } catch (e) { return done('unreadable', { error: `the marker directory: ${e.message}` }) }
  const marker = join(markers, `${firstHead}.json`)
  if (existsSync(marker)) return rerun({ gh, pr, marker, head: firstHead, done, now })

  // Fetch only what is stale or missing. The facts below decide; a fetch that failed shows up there.
  const tip = liveBaseTip(gh, '{owner}/{repo}', base)
  let local
  try { local = localBaseOid(repo, base) } catch (e) { return done('unreadable', { error: e.message }) }
  const needHead = !hasCommit(repo, firstHead)
  if ((tip !== null && tip !== local) || needHead) fetch(repo, base, pr, needHead)

  let facts, policyResult, url
  try { ({ facts, policyResult, prUrl: url } = collectFacts({ repo, pr, gh })) } catch (e) { return done('unreadable', { error: e.message }) }
  const verdict = evaluateAll(facts, policyResult)
  const about = { url, head: facts.pr.headRefOid, base: facts.pr.baseRefName }
  if (verdict.action === 'person') {
    const onlyHunt = verdict.reasons.every(r => r.rule === 'hunt')
    return done(onlyHunt ? 'needs-hunt' : 'person', { ...about, reasons: verdict.reasons })
  }
  if (verdict.action === 'update') return done('behind', { ...about, reasons: [{ rule: 'state', message: 'the branch is behind its base: update it, then run this again' }] })
  if (verdict.action === 'pending') return done('pending', { ...about, disposition: verdict.disposition, openFindings: verdict.openFindings })

  // The last look, by url: the PR merged must be the PR judged.
  const { head } = about
  const look = json(gh(['pr', 'view', url, '--json', 'url,state,headRefOid,baseRefName']))
  if (look === null) return done('unreadable', { ...about, error: 'the last look at the pull request failed' })
  if (look.url !== url || look.state !== 'OPEN' || look.headRefOid !== head || look.baseRefName !== base) {
    return done('person', { ...about, reasons: [{ rule: 'binding', message: 'the PR changed while it was judged: run this again' }] })
  }
  const headMarker = join(markers, `${head}.json`)
  if (!claim(headMarker, { at: new Date(now()).toISOString(), url, pr, head, base, method: verdict.method })) return done('pending', about)
  const merge = gh(['pr', 'merge', url, '--match-head-commit', head, `--${verdict.method}`, '--body', mergeBody(head, MERGED_BY.automerge)])
  // gh exits 0 without merging when it finds the PR already merged (gh 2.89.0 prints this warning): not ours.
  const own = merge.ok && !/was already merged/.test(merge.error || '')
  const back = json(gh(['pr', 'view', url, '--json', READBACK]))
  const mergeSha = back?.mergeCommit?.oid
  if (back !== null && back.state === 'MERGED' && back.url === url && back.headRefOid === head && typeof mergeSha === 'string' && OID.test(mergeSha)) {
    const recorded = own && appendRecord(repo, { v: 1, mode: 'all', url, pr, base: back.baseRefName, judgedBase: base, baseOid: facts.pr.baseRefOid, head, mergeSha,
      method: verdict.method, disposition: verdict.disposition, openFindings: verdict.openFindings, checkedAt: new Date(now()).toISOString(),
      mergedAt: typeof back.mergedAt === 'string' ? back.mergedAt : null, factsSha256: createHash('sha256').update(JSON.stringify(facts)).digest('hex'), mergedBy: MERGED_BY.automerge })
    if (back.baseRefName !== base) {
      return done('escalate', { ...about, mergeSha, recorded, reason: `the merge landed on ${back.baseRefName}, not ${base}, the base judged: a person must act on ${back.baseRefName} now` })
    }
    return done('merged', { ...about, mergeSha, recorded, disposition: verdict.disposition, openFindings: verdict.openFindings })
  }
  if (back !== null && back.state === 'OPEN' && back.headRefOid === head && !merge.ok) {
    try { unlinkSync(headMarker) } catch { return done('escalate', { ...about, reason: `gh pr merge failed and ${headMarker} could not be removed` }) }
    return done('not-merged', { ...about, error: merge.error })
  }
  return done('escalate', { ...about, reason: back === null ? `the pull request could not be read back; ${UNKNOWN}` : `gh merge then read back ${back.state} at ${back.headRefOid}; ${UNKNOWN}` })
}

// Claims the per-head marker with O_EXCL: false when it exists (another run claimed this head).
function claim(file, record) {
  let fd
  try {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
    fd = openSync(file, 'wx', 0o600)
    writeSync(fd, `${JSON.stringify(record)}\n`)
    return true
  } catch { return false } finally { if (fd !== undefined) closeSync(fd) }
}

// A marker exists for this head: never a second merge. GitHub says what happened, read by the url the marker holds.
function rerun({ gh, pr, marker, head, done, now }) {
  let url = null
  try { url = JSON.parse(readFileSync(marker, 'utf8')).url } catch { url = null }
  if (typeof url !== 'string' || !url.startsWith('https://')) return done('escalate', { head, reason: `${marker} cannot be read; ${UNKNOWN}` })
  const back = json(gh(['pr', 'view', url, '--json', READBACK]))
  const mergeSha = back?.mergeCommit?.oid
  if (back?.state === 'MERGED' && back.url === url && back.headRefOid === head && typeof mergeSha === 'string' && OID.test(mergeSha)) return done('merged', { url, head, mergeSha, recorded: false })
  if (back?.state === 'OPEN' && back.url === url && back.headRefOid === head) {
    let age
    try { age = now() - statSync(marker).mtimeMs } catch { age = Infinity }
    if (age < MARKER_FRESH_MS) return done('pending', { url, head })
    return done('person', { url, head, reasons: [{ rule: 'marker', message: `an earlier attempt at ${url} left ${marker} and did not merge: check the PR, then delete that file` }] })
  }
  return done('escalate', { url, head, reason: `a merge of this head was attempted (${marker}); ${UNKNOWN}` })
}

const USAGE = 'usage: auto-merge.mjs run --repo <absolute checkout> --pr <number>'

// The CLI. io: { out, err } writers, and gh or fetch to stand in for the real ones. Returns the exit code.
export function main(argv, io = {}) {
  const out = io.out ?? (s => process.stdout.write(s)), err = io.err ?? (s => process.stderr.write(s))
  const [verb, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    if (!['--repo', '--pr'].includes(rest[i]) || rest[i + 1] === undefined || Object.hasOwn(opts, rest[i])) { opts.bad = true; break }
    opts[rest[i]] = rest[i + 1]
  }
  const repo = opts['--repo'], pr = opts['--pr']
  if (verb !== 'run' || opts.bad || typeof repo !== 'string' || !isAbsolute(repo) || typeof pr !== 'string' || !/^[1-9]\d{0,8}$/.test(pr)) {
    err(`${USAGE}\n`)
    return 1
  }
  const { code, ...result } = autoMerge({ repo, pr: Number(pr), gh: io.gh ?? defaultGh(repo), fetch: io.fetch ?? fetchFor })
  out(`${JSON.stringify(result)}\n`)
  return code
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2))
