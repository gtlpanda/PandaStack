// auto-merge.mjs - the auto-merge verb (automerge-switch S2a). Under autoMerge "all" in the base's
// .pandastack/merge-policy.json, a PR an agent opened merges with no person: once its required checks pass, pinned to
// the head that was judged, at most once per head, and recorded in policy-merges.jsonl.
//   node auto-merge.mjs run --repo DIR --pr N [--wait MINUTES]   one PR; with --wait (0-120), a round every 30 s
//                                                                 while it is pending or was just updated
//   node auto-merge.mjs sweep --repo DIR                           one round for every open PR, a line each
// stdout is one JSON line per PR: { status, pr, ... }. status and exit code (sweep: 3 if any round is 3, else 0):
//   merged, pending (judge it again later; nothing is handed to GitHub),
//   updated (the branch was behind: GitHub merged the base into it, so it has a new head)   0
//   person (reasons), needs-hunt (only the hunt rule failed, and a new hunt can pass it)    2
//   not-merged, escalate (the merge may or may not have happened), unreadable      3
//   bad usage                                                                       1
// One round: read the PR's base and head; fetch the base when origin/<base> is not its tip on GitHub (liveBaseTip),
// and the PR head when the clone lacks it; collect every fact (merge-facts) and judge them (evaluateAll). It never
// arms GitHub's auto-merge or passes --admin. Its own module, not a release-native verb: cp-08 limits release-native's git and gh.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildEnv } from '../../../build/skills/build-app/driver/proc.mjs'
import { safeGit } from '../../../hunt/skills/bughunt/git-env.mjs'
import { liveBaseTip, prLocation } from '../../../hunt/skills/bughunt/gate.mjs'
import { notBoundToAgent, writeOnce } from '../../../hunt/skills/bughunt/opened-record.mjs'
import { collectFacts, defaultGh, localBaseOid } from './merge-facts.mjs'
import { evaluateAll } from './merge-policy.mjs'
import { appendRecord, CLAIMED_BY, mergeBody, mergeClaimFile, MERGED_BY, pandastackDir, releaseAttempt } from './merge-record.mjs'

const CODES = { merged: 0, pending: 0, updated: 0, person: 2, 'needs-hunt': 2, 'not-merged': 3, escalate: 3, unreadable: 3 }
const OID = /^[0-9a-f]{40}$/
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/
const MARKER_FRESH_MS = 5 * 60_000, POLL_MS = 30_000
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

// The PR one round acts on: { url, pr, head, base } from the first read, plus the url's host, owner and repo. Every
// later read (the facts, the last look, a marker, the read-back) must show the same key before anything is written.
// host is the url's authority (a port included): every gh api call about the PR names it (S2a hunt r2 F2, F9).
function keyOf(view, pr) {
  const loc = prLocation(view?.url, pr)
  if (loc === null || loc.number !== pr || !isBranch(view.baseRefName) || typeof view.headRefOid !== 'string' || !OID.test(view.headRefOid)) return null
  return { url: view.url, pr, head: view.headRefOid, base: view.baseRefName, host: loc.authority, owner: loc.owner, name: loc.name }
}
const KEY = ['url', 'pr', 'head', 'base'], sameKey = (a, b) => KEY.every(k => a?.[k] === b?.[k])
const decide = (repo, pr, gh) => { const r = collectFacts({ repo, pr, gh }); return { ...r, verdict: evaluateAll(r.facts, r.policyResult) } } // one decision; a merge runs it twice
const keyRecord = key => Object.fromEntries(KEY.map(k => [k, key[k]]))
const judgedAgain = what => `${what} while it was made: judged again next round`
const changed = { rule: 'binding', message: 'the PR changed while it was judged: run this again' }

// One round for PR pr in the checkout at repo: { status, pr, ..., code }. gh(args) gives { ok, status, stdout, error }.
export function autoMerge({ repo, pr, gh = defaultGh(repo), fetch = fetchFor, now = Date.now }) {
  const done = (status, more = {}) => ({ status, pr, ...more, code: CODES[status] })
  const viewed = gh(['pr', 'view', String(pr), '--json', 'url,baseRefName,headRefOid,headRefName,id'])
  const key = keyOf(json(viewed), pr)
  const { headRefName: branch, id: nodeId } = json(viewed) ?? {}
  if (key === null) return done('unreadable', { error: viewed.ok ? `gh pr view gave no url of PR ${pr}, base branch and head commit` : `gh pr view failed: ${viewed.error}` })
  const about = { url: key.url, head: key.head, base: key.base }
  const notDecided = e => (e?.code === 'PR_CHANGED' ? done('person', { ...about, reasons: [changed] }) : done('unreadable', { ...about, error: e.message }))
  // Update markers live under the PR's repository; the merge marker is the head's one merge claim (S2a hunt r4 F7).
  let markers, mergeMarker
  try {
    const own = pandastackDir(repo)
    markers = join(own, 'automerge', key.host, key.owner, key.name, String(pr))
    mergeMarker = mergeClaimFile(own, pr, key.head)
  } catch (e) { return done('unreadable', { ...about, error: `the marker directory: ${e.message}` }) }
  if (existsSync(mergeMarker)) return rerun({ gh, key, about, marker: mergeMarker, done, now })

  // Fetch only what is stale or missing. The facts below decide; a fetch that failed shows up there.
  const tip = liveBaseTip(gh, `${key.owner}/${key.name}`, key.base, key.host)
  let local
  try { local = localBaseOid(repo, key.base) } catch (e) { return done('unreadable', { ...about, error: e.message }) }
  const needHead = !hasCommit(repo, key.head)
  if ((tip !== null && tip !== local) || needHead) fetch(repo, key.base, pr, needHead)

  let facts, policyResult, prUrl, verdict
  try { ({ facts, policyResult, prUrl, verdict } = decide(repo, pr, gh)) } catch (e) { return notDecided(e) }
  const checkedAt = new Date(now()).toISOString() // when the policy judged: the record keeps this, never a later time (S2a hunt r2 F11)
  // The base moved on GitHub after this round read its tip, and that is all a person would be asked about: the same facts
  // at the base they were judged on pass every rule. The next round fetches the new tip and judges again.
  const baseMoved = verdict.action === 'person' && tip !== null && facts.pr.baseRefOid !== tip
    && evaluateAll({ ...facts, pr: { ...facts.pr, baseRefOid: facts.localBaseOid } }, policyResult).action !== 'person'
  if (verdict.action === 'person' && !baseMoved) {
    // Not for a PR the hunt records hold (facts.hunt.held): another hunt cannot release it, a person decides.
    const huntHelps = verdict.reasons.every(r => r.rule === 'hunt') && !Object.hasOwn(facts.hunt, 'held')
    return done(huntHelps ? 'needs-hunt' : 'person', { ...about, reasons: verdict.reasons })
  }
  // The verdict is about the PR the facts read: it must be the key's, at its head and base (S2a hunt r1 F1). A head that
  // moved after the facts were read is already a person (the rules' headRule).
  if (!sameKey({ url: prUrl, pr, head: facts.pr.headRefOid, base: facts.pr.baseRefName }, key)) return done('person', { ...about, reasons: [changed] })
  // Only a PR an agent opened merges by itself, never one a person opened: the gate's record bound to this PR's number
  // and node id when the agent's own gh pr create made it (S2a hunt r3 F1, F2). The verb never writes one.
  const notOpened = typeof branch !== 'string' || branch === '' || typeof nodeId !== 'string' || nodeId === '' ? `gh gave no head branch or node id of PR ${pr}`
    : notBoundToAgent(repo, { authority: key.host, owner: key.owner, name: key.name, pr, nodeId, branch })
  if (notOpened !== null) return done('person', { ...about, reasons: [{ rule: 'opened', message: notOpened }] })
  // /release-pr's merge attempt of this PR, from any worktree, unresolved: never a second merge request (S2a hunt r3 F3).
  const attempt = releaseAttempt(repo, pr)
  if (attempt !== null) return done('person', { ...about, reasons: [{ rule: 'release', message: attempt }] })
  if (baseMoved) return done('pending', { ...about, next: judgedAgain(`the base ${key.base} moved`) })
  if (verdict.action === 'pending') return done('pending', { ...about, disposition: verdict.disposition, openFindings: verdict.openFindings })

  // The decision, run again before any write (S2a hunt r9 F1): another PR is a person, any other change waits a round.
  let again
  try { again = decide(repo, pr, gh) } catch (e) { return notDecided(e) }
  if (!sameKey({ url: again.prUrl, pr, head: again.facts.pr.headRefOid, base: again.facts.pr.baseRefName }, key)) return done('person', { ...about, reasons: [changed] })
  const tipMoved = again.facts.pr.baseRefOid !== facts.pr.baseRefOid // fetched and judged again next round, never a person
  if (tipMoved || (again.verdict.action !== 'person' && JSON.stringify(again.verdict) !== JSON.stringify(verdict))) return done('pending', { ...about, next: judgedAgain(tipMoved ? `the base ${key.base} moved` : 'the decision changed') })
  if (again.verdict.action === 'person') return done('person', { ...about, reasons: again.verdict.reasons })
  if (verdict.action === 'update') return updateBranch({ gh, key, about, file: join(markers, `${key.head}.update.json`), done, now })

  const claimed = claim(mergeMarker, { ...keyRecord(key), at: new Date(now()).toISOString(), method: verdict.method, by: CLAIMED_BY.automerge })
  if (claimed === 'exists') return done('pending', about)
  if (claimed !== 'claimed') return done('unreadable', { ...about, error: claimed })
  const merge = gh(['pr', 'merge', key.url, '--match-head-commit', key.head, `--${verdict.method}`, '--body', mergeBody(key.head, MERGED_BY.automerge)])
  // gh exits 0 without merging when it finds the PR already merged (gh 2.89.0 prints this warning): not ours.
  const own = merge.ok && !/was already merged/.test(merge.error || '')
  const back = readBack(gh, key)
  if (back.merged) {
    const recorded = own && appendRecord(repo, { v: 1, mode: 'all', url: key.url, pr, base: back.base, judgedBase: key.base, baseOid: facts.pr.baseRefOid, head: key.head, mergeSha: back.mergeSha,
      method: verdict.method, disposition: verdict.disposition, openFindings: verdict.openFindings, checkedAt,
      mergedAt: back.mergedAt, factsSha256: createHash('sha256').update(JSON.stringify(facts)).digest('hex'), mergedBy: MERGED_BY.automerge })
    if (back.base !== key.base) return done('escalate', { ...about, mergeSha: back.mergeSha, recorded, reason: landedElsewhere(back.base, key.base) })
    return done('merged', { ...about, mergeSha: back.mergeSha, recorded, disposition: verdict.disposition, openFindings: verdict.openFindings })
  }
  // gh failed: GitHub may still have the request (gh timed out waiting for its answer), so an OPEN read now proves
  // nothing. The marker stays: a later round reads GitHub back, pending for 5 minutes, then a person (S2a hunt r2 F10).
  if (back.open && !merge.ok) return done('not-merged', { ...about, error: merge.error, next: `${mergeMarker} is kept: a later round reads GitHub back; still open after 5 minutes is a person` })
  if (back.open) return done('escalate', { ...about, reason: `gh pr merge exited 0 but the pull request is still open: GitHub may have queued it (a merge queue) to merge later; ${UNKNOWN}` })
  return done('escalate', { ...about, reason: back.state === null ? `the pull request could not be read back; ${UNKNOWN}` : `gh merge then read back ${back.state} at ${back.headRefOid}; ${UNKNOWN}` })
}

const landedElsewhere = (landed, judged) => `the merge landed on ${landed}, not ${judged}, the base judged: a person must act on ${landed} now`

// GitHub's state of the key's PR, by its url: { merged, open, base, mergeSha, mergedAt, state, headRefOid }. merged and
// open are true only at the key's head and url.
function readBack(gh, key) {
  const back = json(gh(['pr', 'view', key.url, '--json', READBACK]))
  const mergeSha = back?.mergeCommit?.oid
  const ours = back !== null && back.url === key.url && back.headRefOid === key.head
  return { merged: ours && back.state === 'MERGED' && typeof mergeSha === 'string' && OID.test(mergeSha) && isBranch(back.baseRefName), open: ours && back.state === 'OPEN',
    base: back?.baseRefName, mergeSha, mergedAt: typeof back?.mergedAt === 'string' ? back.mergedAt : null, state: back?.state ?? null, headRefOid: back?.headRefOid }
}

// Behind, and every other rule passed: GitHub merges the base into the branch, only if its head is still the one
// judged (expected_head_sha). GitHub does this asynchronously: a marker per head keeps a later round from asking again
// for 5 minutes. The new head merges once a hunt covers it (carried or new) and its checks pass. A refused update is a
// person, and its marker is removed.
function updateBranch({ gh, key, about, file, done, now }) {
  const record = { ...keyRecord(key), at: new Date(now()).toISOString() }
  const waiting = { ...about, next: 'an update was asked for: waiting for GitHub to apply it' }
  let claimed = claim(file, record)
  if (claimed === 'exists') {
    const held = readMarker(file)
    if (held === null || !sameKey(held, key)) return done('person', { ...about, reasons: [{ rule: 'marker', message: `${file} does not hold this PR at ${key.base}: check the PR, then delete that file` }] })
    if (now() - held.mtimeMs < MARKER_FRESH_MS) return done('pending', waiting)
    claimed = renewMarker(file, held, record, now)
    if (claimed === 'busy') return done('pending', waiting)
    if (/left by a stopped run/.test(claimed)) return done('person', { ...about, reasons: [{ rule: 'marker', message: claimed }] })
  }
  if (claimed !== 'claimed') return done(claimed === 'exists' ? 'pending' : 'unreadable', { ...about, ...(claimed === 'exists' ? {} : { error: claimed }) })
  const r = gh(['api', '--hostname', key.host, '-X', 'PUT', `repos/${key.owner}/${key.name}/pulls/${key.pr}/update-branch`, '-f', `expected_head_sha=${key.head}`])
  if (!r.ok) {
    // GitHub's 4xx answer refuses it: the marker is ours (written just now; only an expired one is renewed), so it goes.
    // Anything else (a timeout, a 5xx, no answer) may have been accepted: the marker stays (S2a hunt r3 F7).
    if (!/\bHTTP 4\d\d\b/.test(r.error || '')) return done('pending', { ...about, next: `GitHub may still be updating the branch (${r.error || `gh exited ${r.status}`}): ${file} is kept, so no second update is asked for 5 minutes` })
    try { unlinkSync(file) } catch { /* the marker only delays a retry by 5 minutes */ }
    return done('person', { ...about, reasons: [{ rule: 'update', message: `GitHub did not update the branch: ${r.error}` }] })
  }
  // update-branch cannot pin the base: a PR retargeted after the last look is updated from its new base (S2a hunt r3 F9).
  const after = json(gh(['pr', 'view', key.url, '--json', 'baseRefName,headRefOid']))
  if (after?.baseRefName !== key.base) {
    return done('person', { ...about, reasons: [{ rule: 'update', message: after === null ? `the update was asked for and the PR could not be read back: check it was updated from ${key.base}`
      : `the PR now targets ${after.baseRefName}, not ${key.base}, the base judged: the update may have merged ${after.baseRefName} into it; check the PR` }] })
  }
  // GitHub applies an update later: only a read-back at another head is one; the marker stays (S2a hunt r7 F1).
  if (typeof after.headRefOid !== 'string' || !OID.test(after.headRefOid) || after.headRefOid === key.head) return done('pending', waiting)
  return done('updated', { ...about, next: 'a new head: it merges once a /bughunt covers it (carried or new) and its checks pass' })
}

// Rounds of round() while it is pending or updated and the time allows: a 30 s sleep between them, the last at the
// deadline. Returns the last round's result.
export function runRounds({ round, waitMs, sleep = sleepSync, now = Date.now }) {
  const deadline = now() + waitMs
  for (;;) {
    const result = round()
    const left = deadline - now()
    if (!['pending', 'updated'].includes(result.status) || left <= 0) return result
    sleep(Math.min(POLL_MS, left))
  }
}
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Claims a marker with writeOnce (complete or absent, never replaced): 'claimed', 'exists' (another run claimed it), or the error, naming the file.
function claim(file, record) {
  try { return writeOnce(file, `${JSON.stringify(record)}\n`) === 'created' ? 'claimed' : 'exists' } catch (e) { return `cannot write the marker ${file}: ${e?.message || e}` }
}

// A marker's key, age and file identity, or null when it cannot be read or holds no key.
export function readMarker(file) {
  try {
    const held = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof held?.url !== 'string' || held.pr !== Number(held.pr) || typeof held.head !== 'string' || typeof held.base !== 'string') return null
    const st = statSync(file)
    return { ...keyRecord(held), mtimeMs: st.mtimeMs, ino: st.ino }
  } catch { return null }
}

// Renews an expired marker that `held` read, for one process only (S2a hunt r2 F6): <file>.renew, made by mkdir (which
// only one process can), is held while the marker is read again and replaced in one rename, only when it is still the
// file `held` read. 'claimed'; 'busy' (another process is renewing it, or renewed or removed it first); or an error. A
// lock older than a marker's lifetime was left by a run that stopped inside it: never broken here, a person removes it.
export function renewMarker(file, held, record, now = Date.now) {
  const lock = `${file}.renew`
  try { mkdirSync(lock, { mode: 0o700 }) } catch (e) {
    if (e?.code !== 'EEXIST') return `cannot lock ${file}: ${e?.message || e}`
    let age
    try { age = now() - statSync(lock).mtimeMs } catch { return 'busy' }
    return age < MARKER_FRESH_MS ? 'busy' : `${lock} was left by a stopped run: check the PR, then delete it`
  }
  try {
    const again = readMarker(file)
    if (again === null || again.ino !== held.ino || again.mtimeMs !== held.mtimeMs || !sameKey(again, held)) return 'busy'
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
    return 'claimed'
  } catch (e) { return `cannot renew ${file}: ${e?.message || e}` } finally {
    try { rmdirSync(lock) } catch { /* a lock left here reads as left by a stopped run after 5 minutes: a person */ }
  }
}

// This head's merge claim exists: never a second merge. Another path's is a person's to check; ours is read back by its key.
function rerun({ gh, key, about, marker, done, now }) {
  let by = null
  try { by = JSON.parse(readFileSync(marker, 'utf8'))?.by } catch { /* readMarker below says it cannot be read */ }
  if (by === CLAIMED_BY.land || by === CLAIMED_BY.policy) {
    return done('person', { ...about, reasons: [{ rule: 'release', message: `/release-pr's ${by} claimed this head (${marker}): it merges it, or a person checks the PR, then deletes that file` }] })
  }
  const held = readMarker(marker)
  if (held === null) return done('escalate', { ...about, reason: `${marker} cannot be read; ${UNKNOWN}` })
  if (held.url !== key.url || held.pr !== key.pr || held.head !== key.head) return done('escalate', { ...about, reason: `${marker} holds another pull request (${held.url}); ${UNKNOWN}` })
  const back = readBack(gh, held)
  if (back.merged) {
    if (back.base !== held.base) return done('escalate', { ...about, mergeSha: back.mergeSha, recorded: false, reason: landedElsewhere(back.base, held.base) })
    return done('merged', { ...about, mergeSha: back.mergeSha, recorded: false })
  }
  if (back.open) {
    if (held.base !== key.base) return done('person', { ...about, reasons: [{ rule: 'marker', message: `an earlier attempt judged against ${held.base}, and the PR now targets ${key.base}: check the PR, then delete ${marker}` }] })
    if (now() - held.mtimeMs < MARKER_FRESH_MS) return done('pending', about)
    return done('person', { ...about, reasons: [{ rule: 'marker', message: `an earlier attempt at ${key.url} left ${marker} and did not merge: check the PR, then delete that file` }] })
  }
  return done('escalate', { ...about, reason: `a merge of this head was attempted (${marker}); ${UNKNOWN}` })
}

const SWEEP_MAX = 1000
const USAGE = 'usage: auto-merge.mjs run --repo <absolute checkout> --pr <number> [--wait <minutes, 0-120>] | sweep --repo <absolute checkout>'
const ALLOWED = { run: ['--repo', '--pr', '--wait'], sweep: ['--repo'] }

// The CLI. io: { out, err } writers, and gh, fetch or sleep to stand in for the real ones. Returns the exit code.
export function main(argv, io = {}) {
  const out = io.out ?? (s => process.stdout.write(s)), err = io.err ?? (s => process.stderr.write(s))
  const [verb, ...rest] = argv
  const opts = {}
  let bad = !Object.hasOwn(ALLOWED, verb)
  for (let i = 0; !bad && i < rest.length; i += 2) {
    if (!ALLOWED[verb].includes(rest[i]) || rest[i + 1] === undefined || Object.hasOwn(opts, rest[i])) bad = true
    else opts[rest[i]] = rest[i + 1]
  }
  const repo = opts['--repo'], pr = opts['--pr'], wait = opts['--wait'] ?? '0'
  if (!bad && (typeof repo !== 'string' || !isAbsolute(repo))) bad = true
  if (!bad && verb === 'run' && (typeof pr !== 'string' || !/^[1-9]\d{0,8}$/.test(pr) || !/^(0|[1-9]\d{0,2})$/.test(wait) || Number(wait) > 120)) bad = true
  if (bad) { err(`${USAGE}\n`); return 1 }
  const gh = io.gh ?? defaultGh(repo), fetch = io.fetch ?? fetchFor
  const print = ({ code, ...result }) => { out(`${JSON.stringify(result)}\n`); return code }
  if (verb === 'run') return print(runRounds({ round: () => autoMerge({ repo, pr: Number(pr), gh, fetch }), waitMs: Number(wait) * 60_000, sleep: io.sleep }))
  // gh lists at most --limit PRs. One more than the sweep reads says the list is not all of them: no round, said
  // loudly, never a silent partial sweep (S2a hunt r2 F4).
  const listed = gh(['pr', 'list', '--state', 'open', '--json', 'number', '--limit', String(SWEEP_MAX + 1)])
  const list = json(listed)
  if (!Array.isArray(list) || !list.every(p => Number.isSafeInteger(p?.number) && p.number > 0)) {
    return print({ status: 'unreadable', error: `gh pr list: ${listed.ok ? 'no list of pull requests' : listed.error}`, code: 3 })
  }
  if (list.length > SWEEP_MAX) return print({ status: 'unreadable', error: `more than ${SWEEP_MAX} open pull requests: sweep reads at most ${SWEEP_MAX}; run it per PR (run --pr)`, code: 3 })
  let worst = 0
  for (const { number } of list) worst = Math.max(worst, print(autoMerge({ repo, pr: number, gh, fetch })) === 3 ? 3 : 0)
  return worst
}

// Run only as a program. The installed skill directory is a symlink: import.meta.main, or before Node 24.2 the real
// paths (S2a hunt r1 F2), as merge-facts does.
const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (import.meta.main ?? (process.argv[1] && isMain())) process.exitCode = main(process.argv.slice(2))
