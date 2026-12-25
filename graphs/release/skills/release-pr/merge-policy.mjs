// merge-policy.mjs - the pure merge-policy evaluator (merge-policy P4, inert: nothing calls it yet). It has no
// imports and touches no file, process, git or clock: P5 collects the facts from GitHub and git, and
// repo-policy.mjs buildPolicy supplies the policy result. This part checks the shape of both inputs; the
// rules that judge their values come next (P4b). Neither function throws, for any input.

const HEX40 = /^[0-9a-f]{40}$/
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)

// Each checker takes (value, where) and returns null or a message naming where.
const string = (v, at) => (typeof v === 'string' ? null : `${at} must be a string`)
const text = (v, at) => (typeof v === 'string' && v !== '' ? null : `${at} must be a non-empty string`)
const bool = (v, at) => (typeof v === 'boolean' ? null : `${at} must be a boolean`)
const sha = (v, at) => (typeof v === 'string' && HEX40.test(v) ? null : `${at} must be 40 lowercase hex`)
const oneOf = (...allowed) => (v, at) => (allowed.includes(v) ? null : `${at} must be one of ${allowed.map(a => JSON.stringify(a)).join(', ')}`)
const orNull = check => (v, at) => (v === null ? null : check(v, at))
// Every field must be the object's own property (an inherited one does not count) and pass its check.
const shape = fields => (v, at) => {
  if (!isObject(v)) return `${at} must be an object`
  for (const [key, check] of Object.entries(fields)) {
    const where = `${at}.${key}`
    if (!Object.hasOwn(v, key)) return `${where} is missing`
    const why = check(v[key], where)
    if (why) return why
  }
  return null
}
const list = item => (v, at) => {
  if (!Array.isArray(v)) return `${at} must be an array`
  for (let i = 0; i < v.length; i++) { const why = item(v[i], `${at}[${i}]`); if (why) return why }
  return null
}
// readApprovedPlan's two results: { ok: true, protectedChanges } or { ok: false, reason }.
const approval = (v, at) => {
  if (!isObject(v)) return `${at} must be an object`
  if (!Object.hasOwn(v, 'ok') || typeof v.ok !== 'boolean') return `${at}.ok must be true or false`
  return v.ok ? shape({ protectedChanges: list(string) })(v, at) : shape({ reason: string })(v, at)
}
// Keyed by plan sha256. Only own keys are approvals: an inherited 'constructor' is simply absent.
const approvals = (v, at) => {
  if (!isObject(v)) return `${at} must be an object`
  for (const key of Object.keys(v)) { const why = approval(v[key], `${at}.${key}`); if (why) return why }
  return null
}

const FACTS = shape({
  pr: shape({ state: string, isDraft: bool, mergeStateStatus: string, headRefOid: sha, headRefOidAfter: sha, baseRefName: text, baseRefOid: sha }),
  localBaseOid: sha,
  hunt: shape({ hunted: bool, docsOnly: bool, head: orNull(sha), disposition: orNull(string) }),
  requiredChecks: shape({ source: oneOf('branch-protection', 'policy'), names: list(string) }),
  checks: list(shape({ name: string, bucket: string })),
  files: list(shape({ path: text, class: oneOf('guarded', 'protected', null) })),
  commits: list(shape({ sha, merge: bool, docsOnly: bool, plans: list(string) })),
  approvals,
  deployMergeMethod: orNull(string), // any method CLAUDE.md names: the 'method' rule judges it
})
const POLICY = shape({
  autoMerge: bool, productionBranches: list(string), requiredChecks: list(string), mergeMethod: oneOf('merge', 'squash', null),
  carryOver: bool, guarded: list(string), protected: list(string),
})
const errorOf = e => String(e?.message || e || 'unknown error')
// Messages name fields from the top ('pr.headRefOid', 'files[2].class'), so the leading 'facts.' is dropped.
const top = message => (message === null ? null : message.replace(/^facts\./, ''))

// null when facts has the documented shape, else one message naming the first field that does not.
export function factsProblem(facts) {
  try { return top(FACTS(facts, 'facts')) } catch (e) { return `facts could not be read: ${errorOf(e)}` }
}

// null when policyResult is { ok: true, policy } with the documented field types, else why not.
export function policyProblem(policyResult) {
  try {
    if (!isObject(policyResult)) return 'the policy result must be an object'
    if (policyResult.ok === false) return `the merge policy could not be read: ${typeof policyResult.error === 'string' ? policyResult.error : 'no reason given'}`
    if (!Object.hasOwn(policyResult, 'ok') || policyResult.ok !== true) return 'the policy result ok must be true or false'
    return Object.hasOwn(policyResult, 'policy') ? POLICY(policyResult.policy, 'policy') : 'the policy result has no policy'
  } catch (e) { return `the policy result could not be read: ${errorOf(e)}` }
}

