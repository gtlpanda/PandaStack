// merge-facts.mjs - the facts the merge policy judges, and `check` (merge-policy P5, inert: nothing calls it yet).
// It only reads. Every git call goes through safeGit (no hooks, no repo-local git env, C locale), and a git
// failure throws instead of guessing a fact; where a check cannot be proven it answers the stricter way.
// merge-policy.mjs evaluate() judges these facts. `node merge-facts.mjs check --repo DIR --pr N` prints the verdict.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { safeGit } from '../../../hunt/skills/bughunt/git-env.mjs'
import { buildPolicy, classifyPath, readRepoPolicy } from '../../../hunt/skills/bughunt/repo-policy.mjs'
import { readApprovedPlan } from '../../../hunt/skills/bughunt/plan-approval.mjs'
import { checkoutPrMatches, liveBaseTip, prLocation } from '../../../hunt/skills/bughunt/gate.mjs'
import { mergesFromBase, reviewStatus } from '../../../hunt/skills/bughunt/review-status.mjs'
import { isPlainDoc } from '../../../hunt/skills/bughunt/instruction-paths.mjs'
import { evaluate } from './merge-policy.mjs'

const OID = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
// Agent instructions are code for the merge policy: docs here are isPlainDoc (instruction-paths.mjs, the one
// definition), for commits and for reviewStatus alike. The review gate keeps isDocPath.
const TRAILER = 'PandaStack-Plan'

function run(repo, args, what) {
  const r = safeGit(repo, args)
  if (!r.ok) throw new Error(`${what}: ${r.error}`)
  return r.stdout
}
const nulList = out => out.split('\0').filter(Boolean)

// The local origin/<baseRefName> commit, or null when that ref is not fetched. Any other git failure throws.
export function localBaseOid(repo, baseRefName) {
  if (typeof baseRefName !== 'string' || baseRefName === '') throw new Error('the base branch name must be a non-empty string')
  const r = safeGit(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseRefName}^{commit}`])
  if (r.status === 1) return null // --verify --quiet: exit 1, silently, only when the ref names nothing
  if (!r.ok) throw new Error(`cannot read origin/${baseRefName}: ${r.error}`)
  return r.stdout.trim()
}

// The values of a commit's PandaStack-Plan trailers, as git parses them.
function plansOf(repo, sha) {
  const out = run(repo, ['show', '-s', `--format=%(trailers:key=${TRAILER},valueonly,separator=%x00)`, sha], `reading the trailers of ${sha}`)
  return out.replace(/\n$/, '').split('\0').filter(v => v !== '')
}

// A merge commit counts as a merge (and so needs no plan) only when it is a clean merge of the base into the
// PR: a merge of the base (review-status' mergesFromBase: two parents, the second already on the base) whose
// tree equals what git's own merge of the two parents writes. Anything else (a conflict resolved by hand, a change made inside the merge, a merge of
// another branch, an octopus) is treated as ordinary work that must trace to an approved plan.
function isCleanBaseMerge(repo, baseOid, sha, parents) {
  if (!mergesFromBase(repo, parents, baseOid)) return false
  const [ours, theirs] = parents
  const remerge = safeGit(repo, ['merge-tree', '--write-tree', ours, theirs])
  if (!remerge.ok) return false // exit 1 is a conflict: a person resolved it, so it is not a clean merge
  return remerge.stdout.split('\n')[0] === run(repo, ['rev-parse', `${sha}^{tree}`], `reading the tree of ${sha}`).trim()
}

// One PR commit: { sha, merge, docsOnly, plans }. docsOnly means a non-empty change of documentation only: the
// review gate's isDocPath, minus instructions. An empty commit is not docs-only, so it needs a plan like any other.
function commitFact(repo, baseOid, [sha, ...parents]) {
  const plans = plansOf(repo, sha)
  if (parents.length > 1) return { sha, merge: isCleanBaseMerge(repo, baseOid, sha, parents), docsOnly: false, plans }
  const paths = nulList(run(repo, parents.length
    ? ['diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '-z', parents[0], sha]
    : ['ls-tree', '--full-tree', '-r', '-z', '--name-only', sha], `listing the paths of ${sha}`))
  return { sha, merge: false, docsOnly: paths.length > 0 && paths.every(isPlainDoc), plans }
}

// { files, commits } for the PR at headOid against the base at baseOid: files are every path changed from
// their merge-base to the head, in git's order, each classified by the merge policy; commits are every commit
// on the head that the base lacks, oldest first.
export function gitFacts(repo, { baseOid, headOid, policy }) {
  for (const [name, oid] of [['baseOid', baseOid], ['headOid', headOid]]) if (typeof oid !== 'string' || !OID.test(oid)) throw new Error(`${name} must be 40 lowercase hex`)
  const mergeBase = run(repo, ['merge-base', baseOid, headOid], 'finding the merge-base of the base and the head').trim()
  const files = nulList(run(repo, ['diff', '--no-renames', '--name-only', '-z', mergeBase, headOid], 'listing the changed files'))
    .map(path => ({ path, class: classifyPath(policy, path) }))
  const commits = run(repo, ['rev-list', '--reverse', '--parents', `${baseOid}..${headOid}`], 'listing the PR commits')
    .split('\n').filter(Boolean).map(line => commitFact(repo, baseOid, line.split(' ')))
  return { files, commits }
}

// The approval record of every plan that a commit needing a trace names (not merges, not docs-only), keyed by
// plan sha256: { ok: true, protectedChanges } or { ok: false, reason }. A value that is not a lowercase sha256
// is not looked up: the 'trace' rule refuses it by itself.
export function planApprovals(repo, commits) {
  const approvals = {}
  for (const c of commits) {
    if (c.merge || c.docsOnly) continue
    for (const plan of c.plans) {
      if (!SHA256.test(plan) || Object.hasOwn(approvals, plan)) continue
      const a = readApprovedPlan(repo, plan)
      approvals[plan] = a.ok ? { ok: true, protectedChanges: a.protectedChanges } : { ok: false, reason: a.reason }
    }
  }
  return approvals
}

// The merge_method value of the "## Deploy Configuration" section of CLAUDE.md at commit oid, or null when
// the file, the section or the line is absent. A symlinked CLAUDE.md is never followed: its blob is the link
// target's name, which holds no section. Any value is returned: the 'method' rule judges it.
export function deployMergeMethod(repo, oid) {
  if (typeof oid !== 'string' || !OID.test(oid)) throw new Error('the commit must be 40 lowercase hex')
  const entry = run(repo, ['ls-tree', '--full-tree', '-z', oid, '--', 'CLAUDE.md'], `looking for CLAUDE.md at ${oid}`)
  const m = /^\d{6} blob ([0-9a-f]{40,64})\tCLAUDE\.md\0$/.exec(entry)
  if (!m) return null
  let inSection = false
  for (const line of run(repo, ['cat-file', 'blob', m[1]], 'reading CLAUDE.md').split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) { inSection = /^##\s+Deploy Configuration\s*$/.test(line); continue }
    const value = inSection && /^merge_method:\s*(\S+)\s*$/.exec(line)
    if (value) return value[1]
  }
  return null
}

// ---------- P5b: the GitHub facts, the hunt, and the check CLI ----------

// gh in the repo's directory, so gh resolves the repository from its remote (or GH_REPO, or gh's default repo: the
// 'repo' rule checks the answer is this checkout's). Never throws. release-native.mjs merges through it too.
export function defaultGh(repo) {
  return args => {
    try {
      const r = spawnSync('gh', args, { cwd: repo, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
      return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', error: (r.stderr || '').trim() || r.error?.message || `gh exited ${r.status}` }
    } catch (e) { return { ok: false, status: null, stdout: '', error: String(e?.message || e) } }
  }
}
function ghJson(gh, args) {
  const r = gh(args)
  if (!r.ok) throw new Error(`gh ${args.join(' ')} failed: ${r.error}`)
  try { return JSON.parse(r.stdout) } catch { throw new Error(`gh ${args.join(' ')} printed no JSON`) }
}
const PR_FIELDS = 'number,state,isDraft,mergeStateStatus,headRefOid,baseRefName,baseRefOid,url,isCrossRepository'

// Branch protection's required checks plus the policy's own list: the policy can only add checks. When
// GitHub says the branch is not protected (404) or cannot be read on this plan or token (403), the policy list
// alone. Any other failure (a timeout, a 5xx, output that is not JSON) means the fact is unread: throw.
// GitHub still enforces its own protection when the merge happens.
function requiredChecksOf(gh, loc, base, policy) {
  const own = policy ? policy.requiredChecks : []
  const r = gh(['api', '--hostname', loc.authority, `repos/${loc.owner}/${loc.name}/branches/${encodeURIComponent(base)}/protection/required_status_checks`])
  let body = null
  try { body = JSON.parse(r.stdout) } catch { body = null }
  const isObject = body !== null && typeof body === 'object' && !Array.isArray(body)
  if (r.ok && isObject) {
    const names = [...(Array.isArray(body.contexts) ? body.contexts : []), ...(Array.isArray(body.checks) ? body.checks.map(c => c?.context) : [])]
    if (names.some(n => typeof n !== 'string' || n === '')) throw new Error(`cannot read the required checks of ${base}: a required check has no name`)
    return { source: 'branch-protection', names: [...new Set([...names, ...own])] }
  }
  if (!r.ok && isObject && ['404', '403'].includes(String(body.status))) return { source: 'policy', names: [...new Set(own)] }
  throw new Error(`cannot read the required checks of ${base}: ${r.error}`)
}

// gh pr checks exits non-zero while checks are pending or failing, but still prints them. With no check run at all it
// prints nothing and says only "no checks reported": that is an empty list, so every required check is missing.
// Anything else (a timeout, output that is not a JSON list) is a fact not read: throw.
// s: git allows U+2028 and U+2029 in a branch name, and '.' would not match them without it.
const NO_CHECKS = /^no checks reported on the '.*' branch$/s
// gh pr checks' buckets. A row without a non-empty name or with any other bucket was not read.
const BUCKETS = ['pass', 'fail', 'pending', 'skipping', 'cancel']
const checkRow = c => c !== null && typeof c === 'object' && typeof c.name === 'string' && c.name !== '' && BUCKETS.includes(c.bucket)
function checksOf(gh, pr) {
  const r = gh(['pr', 'checks', String(pr), '--json', 'name,bucket'])
  let list = null
  try { list = JSON.parse(r.stdout) } catch { list = null }
  if (Array.isArray(list) && list.every(checkRow)) return list.map(c => ({ name: c.name, bucket: c.bucket }))
  if (!r.ok && r.stdout.trim() === '' && NO_CHECKS.test(r.error)) return []
  const why = Array.isArray(list) ? `a check row has no name or a bucket gh does not define (${BUCKETS.join(', ')})`
    : r.ok ? 'gh printed no JSON list' : r.error || `gh exited ${r.status}`
  throw new Error(`cannot read the checks of PR ${pr}: ${why}`)
}

// reviewStatus's answer as the facts' hunt: head is the commit the status was computed for (target), so a
// hunt carried to the head by an exemption the gate accepts counts, and an unhunted head is null.
// open lists the hunt's open findings by id; a hunted status without a readable list gives null, which is not
// shaped as facts, so every rule refuses it.
export function huntFact(status) {
  const hunted = status?.hunted === true
  const open = !hunted ? [] : Array.isArray(status.open) && status.open.every(id => typeof id === 'string') ? status.open : null
  return { hunted, docsOnly: status?.docsOnly === true, head: hunted && typeof status.target === 'string' ? status.target : null,
    disposition: hunted && typeof status.disposition === 'string' ? status.disposition : null, open }
}
// Whether PR pr's base requires a merge queue: GitHub's isMergeQueueEnabled, the field gh pr merge itself reads
// (gh 2.89.0) to queue a PR instead of merging it. Anything but a boolean throws.
const QUEUE_QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isMergeQueueEnabled}}}'
function mergeQueueOf(gh, loc) {
  const pr = loc.number
  const r = gh(['api', '--hostname', loc.authority, 'graphql', '-f', `query=${QUEUE_QUERY}`, '-f', `owner=${loc.owner}`, '-f', `name=${loc.name}`, '-F', `number=${pr}`])
  let enabled
  try { enabled = r.ok ? JSON.parse(r.stdout)?.data?.repository?.pullRequest?.isMergeQueueEnabled : undefined } catch { enabled = undefined }
  if (typeof enabled !== 'boolean') throw new Error(`cannot read whether PR ${pr} goes through a merge queue: ${r.ok ? 'GitHub gave no isMergeQueueEnabled' : r.error}`)
  return enabled
}

// { facts, policyResult } for PR number pr of the work tree at repo (absolute, its root). Throws when a fact
// cannot be read: the base or head not fetched, gh or git failing. Read-only.
export function collectFacts({ repo, pr, gh = defaultGh(repo) }) {
  const view = ghJson(gh, ['pr', 'view', String(pr), '--json', PR_FIELDS])
  if (typeof view?.headRefOid !== 'string' || !OID.test(view.headRefOid)) throw new Error('gh pr view gave no 40-hex head commit')
  // Every gh api read below names the PR's own host and repository, from its url: never gh's default host, which is
  // not the PR's on an Enterprise checkout (S2a hunt r2 F2).
  const loc = prLocation(view.url, view.number)
  if (loc === null || loc.number !== pr) throw new Error(`gh pr view gave no url of PR ${pr}`)
  const defaultBranch = ghJson(gh, ['repo', 'view', '--json', 'defaultBranchRef'])?.defaultBranchRef?.name
  if (typeof defaultBranch !== 'string' || !defaultBranch) throw new Error('gh repo view gave no default branch')
  // The base is the branch's tip on GitHub now; view.baseRefOid is only the base at the PR's last push (am-carry r3 F5).
  // The base rule refuses a local origin/<base> that is not that tip, so the policy is never read at an old commit.
  const baseTip = liveBaseTip(gh, `${loc.owner}/${loc.name}`, view.baseRefName, loc.authority)
  if (baseTip === null) throw new Error(`cannot read the tip of ${view.baseRefName} on GitHub`)
  const localBase = localBaseOid(repo, view.baseRefName)
  if (localBase === null) throw new Error(`origin/${view.baseRefName} is not fetched: run git fetch origin ${view.baseRefName}`)
  if (!safeGit(repo, ['cat-file', '-e', `${view.headRefOid}^{commit}`]).ok) throw new Error(`the PR head ${view.headRefOid} is not in this clone: run git fetch origin pull/${view.number}/head`)
  const policyResult = readRepoPolicy(repo, { baseRef: localBase, headRef: view.headRefOid, defaultBranch })
  const policy = policyResult.ok ? policyResult.policy : null
  // Without a usable policy the verdict already fails 'policy'; classify with the defaults so every other rule still runs.
  const classifyWith = policy ?? buildPolicy({ policyText: null, baseAutobuildText: null, headAutobuildText: null, manifestTexts: {}, defaultBranch }).policy
  const { files, commits } = gitFacts(repo, { baseOid: localBase, headOid: view.headRefOid, policy: classifyWith })
  const inCheckout = typeof view.url === 'string' && checkoutPrMatches(repo, view.url, view.number)
  const facts = {
    pr: { state: view.state, isDraft: view.isDraft, mergeStateStatus: view.mergeStateStatus, headRefOid: view.headRefOid, headRefOidAfter: null, baseRefName: view.baseRefName, baseRefOid: baseTip, inCheckout, isCrossRepository: view.isCrossRepository, isMergeQueueEnabled: mergeQueueOf(gh, loc) },
    localBaseOid: localBase,
    hunt: huntFact(reviewStatus(repo, view.headRefOid, { base: localBase, pr: view.number, isDoc: isPlainDoc, prUrl: inCheckout ? view.url : null })),
    requiredChecks: requiredChecksOf(gh, loc, view.baseRefName, policy),
    checks: checksOf(gh, view.number),
    files, commits, approvals: planApprovals(repo, commits), deployMergeMethod: deployMergeMethod(repo, localBase),
  }
  facts.pr.headRefOidAfter = ghJson(gh, ['pr', 'view', String(pr), '--json', 'headRefOid']).headRefOid // last: did the head move meanwhile?
  // prUrl: the PR's url when it is this checkout's origin repository (the 'repo' rule), else null.
  return { facts, policyResult, prUrl: inCheckout ? view.url : null }
}

// Every row of each required check, by name, as gh printed them: the part of the checks a verdict rests on.
const requiredRows = (checks, names) => JSON.stringify([...new Set(names)].sort().map(name => [name, checks.filter(c => c.name === name).map(c => c.bucket).sort()]))

// The last read before a write: the PR and its base branch's live tip in one GraphQL answer, so the PR's target and
// the commit its policy was read at are one snapshot (S2a hunt r5 F3).
const LAST_LOOK = 'query LastLook($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){url state headRefOid baseRefName baseRef{target{oid}}}}}'

// The one rule of every merge path (S2a hunt r4, r5): judge on one snapshot (facts), then, right before any write, read
// again what GitHub does not pin and stop on any difference. Every row of each required check (F9), then, last and in
// one read, the PR (url, state, head, base) with its base's tip, which must still be the commit the policy was read
// at (r4 F1, r5 F3: a retarget or a push during the checks read is seen). null when nothing moved; else
// { what: 'tip' | 'checks' | 'pr' | 'unreadable', message }. The required names are not read again: the base tip pins
// the policy's, and GitHub enforces its own. Honest limit: GitHub pins only the head, so a change after this last read
// and before GitHub merges is seen only by the caller's read-back.
export function unmoved(gh, { url, pr, facts }) {
  const loc = prLocation(url, pr)
  if (loc === null) return { what: 'unreadable', message: `${url} is not the url of PR ${pr}` }
  let checks
  try { checks = checksOf(gh, pr) } catch (e) { return { what: 'unreadable', message: e.message } }
  if (requiredRows(checks, facts.requiredChecks.names) !== requiredRows(facts.checks, facts.requiredChecks.names)) {
    return { what: 'checks', message: 'a required check changed while it was judged' }
  }
  let look
  try {
    look = ghJson(gh, ['api', '--hostname', loc.authority, 'graphql', '-f', `query=${LAST_LOOK}`, '-f', `owner=${loc.owner}`, '-f', `name=${loc.name}`, '-F', `number=${pr}`])?.data?.repository?.pullRequest
  } catch (e) { return { what: 'unreadable', message: `the last look at the pull request failed: ${e.message}` } }
  const tip = look?.baseRef?.target?.oid
  if (typeof tip !== 'string' || !OID.test(tip)) return { what: 'unreadable', message: `the last look gave no tip of the base of PR ${pr}` }
  const base = facts.pr.baseRefName
  if (look.url !== url || look.state !== 'OPEN' || look.headRefOid !== facts.pr.headRefOid || look.baseRefName !== base) {
    return { what: 'pr', message: 'the PR changed while it was judged' }
  }
  if (tip !== facts.pr.baseRefOid || tip !== facts.localBaseOid) {
    return { what: 'tip', message: `the base ${base} moved from ${facts.localBaseOid.slice(0, 12)} (its policy) to ${tip.slice(0, 12)} while it was judged` }
  }
  return null
}

// `check --repo DIR --pr N`: prints { eligible, reasons, facts } as JSON. Exit 0 eligible, 3 not eligible,
// 1 when a fact cannot be read, 2 on bad usage.
export function checkMain(argv, { gh, out = s => process.stdout.write(s), err = s => process.stderr.write(s) } = {}) {
  const [command, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 2) if (['--repo', '--pr'].includes(rest[i]) && rest[i + 1] !== undefined && !(rest[i].slice(2) in flags)) flags[rest[i].slice(2)] = rest[i + 1]; else flags.bad = true
  if (command !== 'check' || flags.bad || !flags.repo || !/^[1-9][0-9]*$/.test(flags.pr ?? '')) { err('usage: merge-facts.mjs check --repo DIR --pr N\n'); return 2 }
  try {
    const repo = realpathSync.native(flags.repo)
    const { facts, policyResult } = collectFacts({ repo, pr: Number(flags.pr), ...(gh ? { gh } : {}) })
    const verdict = evaluate(facts, policyResult)
    out(`${JSON.stringify({ ...verdict, facts }, null, 2)}\n`)
    return verdict.eligible ? 0 : 3
  } catch (e) { err(`merge-facts: ${String(e?.message || e).replace(/\s*\n\s*/g, ' ')}\n`); return 1 }
}

// Run only as a program. Node before 24.2 has no import.meta.main: compare real paths, as pandastack.mjs does.
const legacyMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (import.meta.main ?? (process.argv[1] && legacyMain())) process.exitCode = checkMain(process.argv.slice(2))
