// merge-facts.mjs - the git facts the merge policy judges (merge-policy P5a, inert: nothing calls it yet).
// It only reads. Every git call goes through safeGit (no hooks, no repo-local git env, C locale), and a git
// failure throws instead of guessing a fact; where a check cannot be proven it answers the stricter way.
// merge-policy.mjs evaluate() judges these facts; P5b adds the GitHub facts and the CLI.
import { safeGit } from '../../../hunt/skills/bughunt/git-env.mjs'
import { classifyPath } from '../../../hunt/skills/bughunt/repo-policy.mjs'
import { readApprovedPlan } from '../../../hunt/skills/bughunt/plan-approval.mjs'
import { isDocPath } from '../../../hunt/skills/bughunt/review-status.mjs'

const OID = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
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
// PR: two parents, the second already on the base, and a tree equal to what git's own merge of the two
// parents writes. Anything else (a conflict resolved by hand, a change made inside the merge, a merge of
// another branch, an octopus) is treated as ordinary work that must trace to an approved plan.
function isCleanBaseMerge(repo, baseOid, sha, parents) {
  if (parents.length !== 2) return false
  const [ours, theirs] = parents
  if (!safeGit(repo, ['merge-base', '--is-ancestor', theirs, baseOid]).ok) return false
  const remerge = safeGit(repo, ['merge-tree', '--write-tree', ours, theirs])
  if (!remerge.ok) return false // exit 1 is a conflict: a person resolved it, so it is not a clean merge
  return remerge.stdout.split('\n')[0] === run(repo, ['rev-parse', `${sha}^{tree}`], `reading the tree of ${sha}`).trim()
}

// One PR commit: { sha, merge, docsOnly, plans }. docsOnly means a non-empty change of documentation only, by
// the review gate's own rule (isDocPath); an empty commit is not docs-only, so it needs a plan like any other.
function commitFact(repo, baseOid, [sha, ...parents]) {
  const plans = plansOf(repo, sha)
  if (parents.length > 1) return { sha, merge: isCleanBaseMerge(repo, baseOid, sha, parents), docsOnly: false, plans }
  const paths = nulList(run(repo, parents.length
    ? ['diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '-z', parents[0], sha]
    : ['ls-tree', '--full-tree', '-r', '-z', '--name-only', sha], `listing the paths of ${sha}`))
  return { sha, merge: false, docsOnly: paths.length > 0 && paths.every(isDocPath), plans }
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
