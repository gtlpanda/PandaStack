// last-look.mjs - the last look before a merge or a branch update (the one rule, S2a hunt r4, r5, r8). Every merge path
// judges one snapshot of facts (merge-facts.mjs collectFacts), then, right before it writes, reads again every fact a
// merge rule may read that is not pinned (merge-policy.mjs DECISION_FACTS) and stops on any difference. The list is
// the one declaration: a fact added to it is read again here, or this refuses as unreadable. Pinned facts (the files,
// commits, CLAUDE.md and the policy) follow from the head and the base commit, which are compared.
// Order: the required checks, then one GraphQL read of the PR with its base's tip (the last network read: the PR's
// target and the commit its policy was read at are one snapshot, r5 F3), then this clone's own facts.
// Honest limit: GitHub pins only the head, so a change after this look and before GitHub merges is seen only by the
// caller's read-back. land (a person's approval, no gh call: cp-08) is outside this rule.
import { prLocation } from '../../../hunt/skills/bughunt/gate.mjs'
import { checksOf, cloneFacts, ghJson, localBaseOid, requiredChecksOf } from './merge-facts.mjs'
import { DECISION_FACTS, factsProblem } from './merge-policy.mjs'

const leafAt = (o, leaf) => leaf.split('.').reduce((v, k) => (v !== null && typeof v === 'object' ? v[k] : undefined), o)

// The GitHub PR facts, as GraphQL fields of the pull request: each 'pr.<name>' leaf of DECISION_FACTS from GitHub is the
// field of the same name, except these two.
const FIELD = { baseRefOid: ['baseRef{target{oid}}', look => look.baseRef?.target?.oid], headRefOidAfter: [null, look => look.headRefOid] }
const PR_LEAVES = Object.keys(DECISION_FACTS).filter(l => l.startsWith('pr.') && DECISION_FACTS[l] === 'github').map(l => l.slice(3))
const SELECTION = ['url', ...new Set(PR_LEAVES.map(name => (FIELD[name] ? FIELD[name][0] : name)).filter(Boolean))].join(' ')
export const LAST_LOOK = `query LastLook($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${SELECTION}}}}`

// This clone's own facts for the PR: the base commit origin/<base> names now, and cloneFacts at it.
function readClone(repo, { url, pr, head, baseRefName, commits }) {
  const localBase = localBaseOid(repo, baseRefName)
  if (localBase === null) throw new Error(`origin/${baseRefName} is not fetched`)
  return { localBaseOid: localBase, ...cloneFacts(repo, { url, pr, head, localBase, commits }) }
}

// The facts read again, shaped as facts (every non-pinned leaf), and the url GitHub gave. Throws when one cannot be read.
function readAgain(gh, { repo, url, pr, facts, policyResult }, clone) {
  const loc = prLocation(url, pr)
  if (loc === null) throw new Error(`${url} is not the url of PR ${pr}`)
  const requiredChecks = requiredChecksOf(gh, loc, facts.pr.baseRefName, policyResult?.ok === true ? policyResult.policy : null)
  const checks = checksOf(gh, pr)
  const look = ghJson(gh, ['api', '--hostname', loc.authority, 'graphql', '-f', `query=${LAST_LOOK}`, '-f', `owner=${loc.owner}`, '-f', `name=${loc.name}`, '-F', `number=${pr}`])?.data?.repository?.pullRequest
  if (look === null || typeof look !== 'object') throw new Error(`the last look gave no pull request ${pr}`)
  const prNow = Object.fromEntries(PR_LEAVES.map(name => [name, FIELD[name] ? FIELD[name][1](look) : look[name]]))
  const { localBaseOid: localBase, inCheckout, hunt, approvals } = clone(repo, { url, pr, head: facts.pr.headRefOid, baseRefName: facts.pr.baseRefName, commits: facts.commits })
  return { url: look.url, facts: { pr: { ...prNow, inCheckout }, localBaseOid: localBase, hunt, requiredChecks, checks, approvals } }
}

// Every row of each required check, by name, as gh printed them: the part of the checks a verdict rests on. Another
// check changing is not a difference (S2a hunt r4 F9).
const requiredRows = (checks, names) => JSON.stringify([...new Set(names)].sort().map(name => [name, checks.filter(c => c.name === name).map(c => c.bucket).sort()]))
const SAME = {
  checks: (was, is, wasFacts, isFacts) => requiredRows(was, [...wasFacts.requiredChecks.names, ...isFacts.requiredChecks.names]) === requiredRows(is, [...wasFacts.requiredChecks.names, ...isFacts.requiredChecks.names]),
  requiredChecks: (was, is) => was.source === is.source && JSON.stringify([...new Set(was.names)].sort()) === JSON.stringify([...new Set(is.names)].sort()),
}
// What a difference is: the PR's identity changed (a person checks it), the base moved or a check changed (judged
// again), or any other fact changed (judged again, so the fresh verdict names it: a queue, a draft, a hunt).
const WHAT = { 'pr.state': 'pr', 'pr.headRefOid': 'pr', 'pr.headRefOidAfter': 'pr', 'pr.baseRefName': 'pr', 'pr.isCrossRepository': 'pr', 'pr.inCheckout': 'pr',
  'pr.baseRefOid': 'tip', localBaseOid: 'tip', checks: 'checks', requiredChecks: 'checks' }

// null when every fact the verdict rests on reads the same now; else { what: 'pr' | 'tip' | 'checks' | 'facts' |
// 'unreadable', message }. policyResult is the one the verdict used (the required checks add its list). clone reads
// this clone's own facts (a test passes its own).
export function unmoved(gh, { repo, url, pr, facts, policyResult }, clone = readClone) {
  let now
  try { now = readAgain(gh, { repo, url, pr, facts, policyResult }, clone) } catch (e) { return { what: 'unreadable', message: `the last look failed: ${e.message}` } }
  // Shaped as facts, with the pinned facts as judged: a field missing or of another type is unreadable, never a value.
  const problem = factsProblem({ ...facts, ...now.facts, pr: { ...facts.pr, ...now.facts.pr } })
  if (problem !== null || typeof now.url !== 'string') return { what: 'unreadable', message: `the last look did not read every fact: ${problem ?? 'no url'}` }
  if (now.url !== url) return { what: 'pr', message: 'the PR changed while it was judged' }
  const moved = Object.entries(DECISION_FACTS).filter(([, from]) => from !== 'pinned').map(([leaf]) => [leaf, leafAt(facts, leaf), leafAt(now.facts, leaf)])
    .filter(([leaf, was, is]) => !(SAME[leaf] ? SAME[leaf](was, is, facts, now.facts) : JSON.stringify(was) === JSON.stringify(is)))
  if (moved.length === 0) return null
  // The PR's identity first: another head, base or state is a person, whatever else also changed.
  const [leaf, was, is] = moved.find(([l]) => WHAT[l] === 'pr') ?? moved[0]
  const what = WHAT[leaf] ?? 'facts'
  if (what === 'pr') return { what, message: 'the PR changed while it was judged' }
  if (what === 'tip') return { what, message: `the base ${facts.pr.baseRefName} moved from ${String(was).slice(0, 12)} to ${String(is).slice(0, 12)} while it was judged` }
  if (what === 'checks') return { what, message: 'a required check changed while it was judged' }
  return { what, message: `${leaf} changed while it was judged` }
}
