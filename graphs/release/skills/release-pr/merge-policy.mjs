// merge-policy.mjs - the pure merge-policy evaluator. It has no imports and touches no file, process, git or
// clock: merge-facts.mjs collects the facts from GitHub and git, and repo-policy.mjs buildPolicy supplies the
// policy result. factsProblem and policyProblem check the shape of both inputs; evaluate applies the
// conditional rules (autoMerge true), evaluateAll the rules of autoMerge "all". None of them throws, for any input.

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

// The hunt fact. 'open' lists the hunt's open findings by id; an unhunted PR has none, so its fact may leave 'open' out
// (as facts collected before 'open' existed did). A hunted fact without a readable list is not shaped as facts.
const huntShape = (v, at) => {
  const why = shape({ hunted: bool, docsOnly: bool, head: orNull(sha), disposition: orNull(string) })(v, at)
  if (why !== null) return why
  if (!Object.hasOwn(v, 'open')) return v.hunted ? `${at}.open is missing` : null
  // because and openFindings, when given, are shaped; without them a hunt that is not a pass never merges by its list.
  const finding = shape({ id: text, severity: string, category: string, title: string, description: string, also: list(string) })
  return list(string)(v.open, `${at}.open`) ?? (Object.hasOwn(v, 'because') ? list(string)(v.because, `${at}.because`) : null)
    ?? (Object.hasOwn(v, 'openFindings') ? orNull(list(finding))(v.openFindings, `${at}.openFindings`) : null)
}

const FACTS = shape({
  pr: shape({ state: string, isDraft: bool, mergeStateStatus: string, headRefOid: sha, headRefOidAfter: sha, baseRefName: text, baseRefOid: sha, inCheckout: bool, isCrossRepository: bool, isMergeQueueEnabled: bool }),
  localBaseOid: sha,
  hunt: huntShape,
  requiredChecks: shape({ source: oneOf('branch-protection', 'policy'), names: list(string) }),
  checks: list(shape({ name: string, bucket: string })),
  files: list(shape({ path: text, class: oneOf('guarded', 'protected', null) })),
  commits: list(shape({ sha, merge: bool, docsOnly: bool, plans: list(string) })),
  approvals,
  deployMergeMethod: orNull(string), // any method CLAUDE.md names: the 'method' rule judges it
})
const POLICY_FIELDS = shape({
  autoMerge: oneOf(true, false, 'all'), productionBranches: list(string), requiredChecks: list(string), mergeMethod: oneOf('merge', 'squash', null),
  carryOver: bool, guarded: list(string), protected: list(string),
})
// listedFindings is optional (absent: off); given, it must be a boolean.
const POLICY = (v, at) => POLICY_FIELDS(v, at) ?? (Object.hasOwn(v, 'listedFindings') ? bool(v.listedFindings, `${at}.listedFindings`) : null)
// A thrown value as text, for any value: a symbol, a null-prototype object or a throwing getter never escapes.
const errorOf = e => {
  try {
    const message = e !== null && (typeof e === 'object' || typeof e === 'function') ? e.message : e
    return typeof message === 'string' && message !== '' ? message : 'an error with no readable message'
  } catch { return 'an error with no readable message' }
}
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

// Rules both settings apply, each as [rule, messages]: a message is a string when the rule fails.
// The PR gh answered for must be this checkout's: GH_REPO or gh's default repo can name another repository.
const repoRule = pr => ['repo', [!pr.inCheckout && 'gh answered for a PR that is not this checkout\'s origin repository',
  pr.isCrossRepository && 'the PR comes from a fork: a person merges it',
  // gh pr merge hands a PR whose base requires a merge queue to that queue, to merge later (S2a hunt r1 F10).
  pr.isMergeQueueEnabled && 'its base requires a merge queue: gh would queue it to merge later, so a person hands it over']]
const headRule = pr => ['head', [pr.headRefOidAfter !== pr.headRefOid && `the head moved from ${short(pr.headRefOid)} to ${short(pr.headRefOidAfter)} while the facts were read`]]
const baseRule = (facts, policy) => ['base', [
  facts.localBaseOid !== facts.pr.baseRefOid && `the local origin/${facts.pr.baseRefName} is not its tip on GitHub, ${short(facts.pr.baseRefOid)}: fetch origin/${facts.pr.baseRefName}`,
  policy !== null && policy.productionBranches.includes(facts.pr.baseRefName) && `${facts.pr.baseRefName} is a production branch: a person merges into it`]]
const methodRule = method => ['method', [!['merge', 'squash'].includes(method) && 'no merge method: set mergeMethod in .pandastack/merge-policy.json or merge_method in CLAUDE.md Deploy Configuration']]
const openOrDraft = pr => [pr.state !== 'OPEN' && `the PR is ${pr.state}, not OPEN`, pr.isDraft && 'the PR is a draft']

// ---------- the hunt line, shared by both settings ----------
// A finished hunt at the head is needed. Then autoMerge true needs a clean pass and "all" takes any disposition,
// unless listedFindings is on: then a hunt that is not a pass merges only when listedProblems finds nothing.
function huntRule(facts, policy, anyDisposition) {
  const { pr, hunt } = facts
  if (hunt.docsOnly) return ['hunt', []]
  const notPass = hunt.hunted && hunt.disposition !== 'pass'
  return ['hunt', [
    !hunt.hunted && 'no finished /bughunt covers this PR',
    ...(notPass && policy?.listedFindings === true ? listedProblems(hunt, pr.body)
      : [notPass && !anyDisposition && `the /bughunt disposition is ${hunt.disposition}, not pass`]),
    hunt.hunted && hunt.head !== pr.headRefOid && `the /bughunt ran at ${hunt.head === null ? 'no recorded head' : short(hunt.head)}, not the head ${short(pr.headRefOid)}`]]
}
const OPENING = '<!-- pandastack:known-findings -->', CLOSING = '<!-- /pandastack:known-findings -->'
const words = s => s.replace(/\s+/g, ' ').trim()
// The { id, title } lines of the PR body's one known-findings block, or why there is no such block. Only lines
// "- <id>: <title>" inside it count; the rest of the body is never read.
function knownLines(body) {
  if (typeof body !== 'string') return 'the PR body could not be read'
  const text = body.replaceAll('\r\n', '\n'), parts = text.split(OPENING)
  if (parts.length !== 2 || text.split(CLOSING).length !== 2) return parts.length === 1 ? 'the PR body has no known-findings block' : 'the PR body needs exactly one known-findings block'
  const end = parts[1].indexOf(CLOSING)
  if (end < 0) return 'the PR body\'s known-findings block is never closed'
  return parts[1].slice(0, end).split('\n').map(l => /^- (\S+?): (.*)$/.exec(l)).filter(Boolean).map(m => ({ id: m[1], title: words(m[2]) }))
}
// A heuristic until findings carry a field for it (D2): the security lens, or text that says the code fails open, in
// the finding or in any other lens's report of it ("<title> (<lens>)").
const FAIL_OPEN = /\bfail(?:s|ed|ing)?[\s-]?open/i
const mayFailOpen = f => f.category === 'security' || [f.title, f.description, ...f.also].some(t => FAIL_OPEN.test(t)) || f.also.some(t => /\(security\)$/.test(t))
// Why a hunt that is not a pass cannot merge by its list: open findings not known in full, a reason that is not an
// open finding (acceptance, coverage), a finding not MEDIUM or LOW, one that may fail open, or one not listed by its
// id and its own title. The ledger decides; the body only discloses.
function listedProblems(hunt, body) {
  const { open, because, openFindings: found } = hunt
  const ids = Array.isArray(found) ? found.map(f => f.id) : []
  if (!Array.isArray(open) || !Array.isArray(because) || !Array.isArray(found) || ids.length !== open.length || !open.every(id => ids.includes(id))) {
    return ['the /bughunt\'s open findings are not known in full: a person merges it']
  }
  const known = knownLines(body)
  const problems = because.filter(r => !ids.includes(r)).map(r => `the /bughunt is ${hunt.disposition} for a reason that is not an open finding: ${r}`)
  for (const f of found) {
    if (!['MEDIUM', 'LOW'].includes(f.severity)) problems.push(`finding ${f.id} is ${f.severity}: a person merges it`)
    if (mayFailOpen(f)) problems.push(`finding ${f.id} may fail open (the security lens, or its text says so): a person merges it`)
    if (Array.isArray(known) && !known.some(l => l.id === f.id && l.title === words(f.title))) problems.push(`finding ${f.id} is not listed as "- ${f.id}: ${words(f.title)}" in the PR body's known-findings block`)
  }
  if (!Array.isArray(known) && found.length) problems.push(`${known}: every open finding must be listed in it`)
  return problems
}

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
    repoRule(pr),
    ['state', [...openOrDraft(pr), !MERGEABLE.includes(pr.mergeStateStatus) && `GitHub reports ${pr.mergeStateStatus}, not CLEAN or HAS_HOOKS`]],
    headRule(pr),
    baseRule(facts, policy),
    huntRule(facts, policy, false),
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
    methodRule(method),
  ]
}

// { eligible, reasons: [{ rule, message }], method }: eligible only when no rule fails. Every failing rule is listed,
// in rule order. Malformed facts stop at 'facts' (after any 'policy' reason): no other rule can judge them.
// method is 'merge' or 'squash' when eligible (the 'method' rule passed), else null.
export function evaluate(facts, policyResult) {
  const verdict = judgeWith(facts, policyResult, rules, policy => !policy.autoMerge && 'auto-merge is turned off in .pandastack/merge-policy.json')
  const eligible = verdict.reasons.length === 0
  // The open findings it merges with, for the record: a hunt that is not a pass merges only by listedFindings.
  let openFindings = []
  try { if (eligible) openFindings = [...(facts.hunt.open ?? [])] } catch { /* shaped facts: not reached */ }
  return { eligible, reasons: verdict.reasons, method: eligible ? verdict.method : null, openFindings }
}

// Reads the policy result (off is a 'policy' reason), checks the facts, then applies ruleList. Every read of the
// policy is inside a try: a result that throws when read again is a reason, never a throw. policy is null when unusable.
function judgeWith(facts, policyResult, ruleList, offReason) {
  const reasons = []
  let policy = null
  try {
    const policyWhy = policyProblem(policyResult)
    if (policyWhy !== null) reasons.push({ rule: 'policy', message: policyWhy })
    else {
      policy = policyResult.policy
      const off = offReason(policy)
      if (off) reasons.push({ rule: 'policy', message: off })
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
      for (const [rule, messages] of ruleList(facts, policy, method)) {
        const failed = messages.filter(m => typeof m === 'string')
        if (failed.length) reasons.push({ rule, message: failed.join('; ') })
      }
    } catch (e) { reasons.push({ rule: 'facts', message: `the facts could not be judged: ${errorOf(e)}` }) }
  }
  return { reasons, method }
}

// ---------- autoMerge "all" ----------
// CI workflows and repository settings: the PR's own workflow decides its checks, so a change there always goes to
// a person, even under "all".
const GITHUB_DIR = '.github/'
const FAILED = ['fail', 'cancel']

// The rules of "all": a finished hunt at the head (any disposition, any open finding), no required check failing,
// a base that is not a production branch, no .github/ change and no conflict. Plan approval and guarded or
// protected files do not matter.
function allRules(facts, policy, method) {
  const { pr, hunt } = facts
  const required = [...new Set(facts.requiredChecks.names)]
  return [
    repoRule(pr),
    ['state', [...openOrDraft(pr), pr.mergeStateStatus === 'DIRTY' && 'the PR conflicts with its base: a person resolves it']],
    headRule(pr),
    baseRule(facts, policy),
    ['files', facts.files.filter(f => f.path.startsWith(GITHUB_DIR)).map(f => `${f.path} is under .github/ (CI and repository settings): a person merges it, even under "all"`)],
    huntRule(facts, policy, true),
    ['checks', required.length === 0 ? ['no required checks: zero required checks is never a pass']
      : required.filter(name => facts.checks.some(c => c.name === name && FAILED.includes(c.bucket))).map(name => `required check ${name} failed on the head`)],
    methodRule(method),
  ]
}

// What to do with a PR under "all": { action, reasons, method, disposition, openFindings }. action is 'person' when any
// rule fails or a fact cannot be read (reasons lists why), 'update' when the branch is behind its base, 'merge' when every
// required check passed (the policy's own included) and GitHub reports it mergeable, else 'pending': judge it again
// later. 'pending' never hands the merge to GitHub. method is null for 'person'.
export function evaluateAll(facts, policyResult) {
  const offReason = policy => policy.autoMerge !== 'all' && (policy.autoMerge
    ? 'autoMerge is true, not "all": /release-pr\'s conditional rule decides this PR'
    : 'auto-merge is turned off in .pandastack/merge-policy.json')
  const toPerson = reasons => ({ action: 'person', reasons, method: null, disposition: null, openFindings: [] })
  const { reasons, method } = judgeWith(facts, policyResult, allRules, offReason)
  if (reasons.length) return toPerson(reasons)
  // Every read here is inside the try: a fact that throws when read again is a person, never a throw.
  try {
    const { pr, hunt } = facts
    const passed = name => { const runs = facts.checks.filter(c => c.name === name); return runs.length > 0 && runs.every(c => c.bucket === 'pass') }
    const action = pr.mergeStateStatus === 'BEHIND' ? 'update'
      : facts.requiredChecks.names.every(passed) && MERGEABLE.includes(pr.mergeStateStatus) ? 'merge' : 'pending'
    return { action, reasons, method, disposition: hunt.disposition, openFindings: [...(hunt.open ?? [])] }
  } catch (e) { return toPerson([{ rule: 'facts', message: `the facts could not be judged: ${errorOf(e)}` }]) }
}
