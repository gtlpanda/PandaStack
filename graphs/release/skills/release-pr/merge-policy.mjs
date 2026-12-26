// merge-policy.mjs - the pure merge-policy evaluator (merge-policy P4, inert: nothing calls it yet). It has no
// imports and touches no file, process, git or clock: P5 collects the facts from GitHub and git, and
// repo-policy.mjs buildPolicy supplies the policy result. factsProblem and policyProblem check the shape of
// both inputs; evaluate applies the rules. None of them throws, for any input.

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
  pr: shape({ state: string, isDraft: bool, mergeStateStatus: string, headRefOid: sha, headRefOidAfter: sha, baseRefName: text, baseRefOid: sha, inCheckout: bool }),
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

const SHA256 = /^[0-9a-f]{64}$/
const MERGEABLE = ['CLEAN', 'HAS_HOOKS'] // GitHub's mergeStateStatus values that need nothing else
const short = s => s.slice(0, 12)

// The rules, in order. Each returns the messages of its failures ([] when it passes). policy is null when
// the policy result is unusable: then the sub-checks that need it are skipped and the rest still run.
// method is the merge method the PR would be merged with: the policy's, else the deploy configuration's.
function rules(facts, policy, method) {
  const { pr, hunt } = facts
  const needTrace = facts.commits.filter(c => !c.merge && !c.docsOnly)
  const traced = [...new Set(needTrace.flatMap(c => c.plans))]
  const approvalOf = plan => (SHA256.test(plan) && Object.hasOwn(facts.approvals, plan) ? facts.approvals[plan] : null)
  // Permission never folds: a protected file is covered only by an entry spelled exactly like it (or its directory).
  const allowed = traced.map(approvalOf).filter(a => a?.ok).flatMap(a => a.protectedChanges)
  const covered = path => allowed.some(e => (e.endsWith('/') ? path.startsWith(e) : path === e))
  const required = [...new Set(facts.requiredChecks.names)]
  return [
    // The PR gh answered for must be this checkout's: GH_REPO or gh's default repo can name another repository.
    ['repo', [!pr.inCheckout && 'gh answered for a PR that is not this checkout\'s origin repository']],
    ['state', [
      pr.state !== 'OPEN' && `the PR is ${pr.state}, not OPEN`,
      pr.isDraft && 'the PR is a draft',
      !MERGEABLE.includes(pr.mergeStateStatus) && `GitHub reports ${pr.mergeStateStatus}, not CLEAN or HAS_HOOKS`]],
    ['head', [pr.headRefOidAfter !== pr.headRefOid && `the head moved from ${short(pr.headRefOid)} to ${short(pr.headRefOidAfter)} while the facts were read`]],
    ['base', [
      facts.localBaseOid !== pr.baseRefOid && `the local origin/${pr.baseRefName} is not the PR base ${short(pr.baseRefOid)}: fetch origin/${pr.baseRefName}`,
      policy !== null && policy.productionBranches.includes(pr.baseRefName) && `${pr.baseRefName} is a production branch: a person merges into it`]],
    ['hunt', hunt.docsOnly ? [] : [
      !hunt.hunted && 'no finished /bughunt covers this PR',
      hunt.hunted && hunt.disposition !== 'pass' && `the /bughunt disposition is ${hunt.disposition}, not pass`,
      hunt.hunted && hunt.head !== pr.headRefOid && `the /bughunt ran at ${hunt.head === null ? 'no recorded head' : short(hunt.head)}, not the head ${short(pr.headRefOid)}`]],
    ['checks', required.length === 0 ? ['no required checks: zero required checks is never a pass'] : required.map(name => {
      const runs = facts.checks.filter(c => c.name === name)
      if (!runs.length) return `required check ${name} has not run on the head`
      const off = runs.filter(c => c.bucket !== 'pass')
      return off.length > 0 && `required check ${name} is ${off.map(c => c.bucket).join(', ')}`
    })],
    ['files', facts.files.length === 0 ? ['the PR changes no files'] : facts.files.map(f =>
      (f.class === 'guarded' && `${f.path} is guarded: a person merges it`) ||
      (f.class === 'protected' && !covered(f.path) && `${f.path} is protected and no approved plan of this PR lists it`))],
    ['trace', [
      facts.commits.length === 0 && 'the PR has no commits',
      // Merge and docs-only commits carry no plan; a PR that is not docs-only must still trace some commit.
      !hunt.docsOnly && facts.commits.length > 0 && needTrace.length === 0 && 'every commit is a merge or docs-only, but the PR is not docs-only: nothing traces to a plan',
      ...needTrace.map(c => c.plans.length === 0 && `commit ${short(c.sha)} carries no PandaStack-Plan trailer`),
      ...traced.map(plan => {
        if (!SHA256.test(plan)) return `plan ${JSON.stringify(plan)} is not a lowercase sha256`
        const a = approvalOf(plan)
        return (!a && `plan ${short(plan)} has no approval record`) || (!a.ok && `plan ${short(plan)} is not approved: ${a.reason}`)
      })]],
    ['method', [!['merge', 'squash'].includes(method) && 'no merge method: set mergeMethod in .pandastack/merge-policy.json or merge_method in CLAUDE.md Deploy Configuration']],
  ]
}

// { eligible, reasons: [{ rule, message }], method }: eligible only when no rule fails. Every failing rule is listed,
// in rule order. Malformed facts stop at 'facts' (after any 'policy' reason): no other rule can judge them.
// method is 'merge' or 'squash' when eligible (the 'method' rule passed), else null.
export function evaluate(facts, policyResult) {
  const reasons = []
  // Every read of the policy is inside the try: a result that throws when read again is a reason, never a throw.
  let policy = null
  try {
    const policyWhy = policyProblem(policyResult)
    if (policyWhy !== null) reasons.push({ rule: 'policy', message: policyWhy })
    else {
      policy = policyResult.policy
      if (!policy.autoMerge) reasons.push({ rule: 'policy', message: 'auto-merge is turned off in .pandastack/merge-policy.json' })
    }
  } catch (e) {
    policy = null
    reasons.push({ rule: 'policy', message: `the policy result could not be read: ${errorOf(e)}` })
  }
  const factsWhy = factsProblem(facts)
  let method = null
  if (factsWhy !== null) reasons.push({ rule: 'facts', message: factsWhy })
  else {
    try {
      method = policy && policy.mergeMethod !== null ? policy.mergeMethod : facts.deployMergeMethod
      for (const [rule, messages] of rules(facts, policy, method)) {
        const failed = messages.filter(m => typeof m === 'string')
        if (failed.length) reasons.push({ rule, message: failed.join('; ') })
      }
    } catch (e) { reasons.push({ rule: 'facts', message: `the facts could not be judged: ${errorOf(e)}` }) }
  }
  const eligible = reasons.length === 0
  return { eligible, reasons, method: eligible ? method : null }
}
