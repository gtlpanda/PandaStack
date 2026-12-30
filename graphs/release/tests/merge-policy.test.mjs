// merge-policy.test.mjs - the pure merge-policy evaluator (skills/release-pr/merge-policy.mjs): input shapes (P4a)
// and the rules (P4b).
// Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { evaluate, factsProblem, policyProblem } from '../skills/release-pr/merge-policy.mjs'

const H = c => c.repeat(40)
const PLAN = 'd'.repeat(64)
// One eligible PR: base main (not a production branch), hunted at its head, required check green, a protected
// CLAUDE.md change covered by an approved plan traced from its only commit.
const FACTS = Object.freeze({
  pr: { state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: H('a'), headRefOidAfter: H('a'), baseRefName: 'main', baseRefOid: H('b'), inCheckout: true, isCrossRepository: false, isMergeQueueEnabled: false },
  localBaseOid: H('b'),
  hunt: { hunted: true, docsOnly: false, head: H('a'), disposition: 'pass', open: [] },
  requiredChecks: { source: 'branch-protection', names: ['test'] },
  checks: [{ name: 'test', bucket: 'pass' }],
  files: [{ path: 'src/a.js', class: null }, { path: 'CLAUDE.md', class: 'protected' }],
  commits: [{ sha: H('c'), merge: false, docsOnly: false, plans: [PLAN] }],
  approvals: { [PLAN]: { ok: true, protectedChanges: ['CLAUDE.md'] } },
  deployMergeMethod: 'merge',
})
const POLICY = Object.freeze({ ok: true, policy: { autoMerge: true, productionBranches: ['release'], requiredChecks: [], mergeMethod: null, carryOver: true, guarded: ['.github/'], protected: ['CLAUDE.md'] } })

const DELETE = Symbol('delete')
// A deep copy of base with the value at path (an array of keys) replaced, or deleted with DELETE.
function edit(base, path, value) {
  const copy = structuredClone(base)
  const parent = path.slice(0, -1).reduce((o, k) => o[k], copy), last = path.at(-1)
  if (value === DELETE) delete parent[last]; else parent[last] = value
  return copy
}
const label = path => path.reduce((s, k) => (typeof k === 'number' ? `${s}[${k}]` : s ? `${s}.${k}` : k), '')
const problem = (fn, input, want, why) => {
  let got
  assert.doesNotThrow(() => { got = fn(input) }, why)
  if (want === null) assert.equal(got, null, `${why}: ${got}`)
  else assert.ok(typeof got === 'string' && got.includes(want), `${why}: expected a problem naming ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
}

// Every documented facts field: it must be present (own) and of its type.
const FIELDS = [
  ['pr'], ['pr', 'state'], ['pr', 'isDraft'], ['pr', 'mergeStateStatus'], ['pr', 'headRefOid'], ['pr', 'headRefOidAfter'], ['pr', 'baseRefName'], ['pr', 'baseRefOid'], ['pr', 'inCheckout'], ['pr', 'isCrossRepository'], ['pr', 'isMergeQueueEnabled'],
  ['localBaseOid'], ['hunt'], ['hunt', 'hunted'], ['hunt', 'docsOnly'], ['hunt', 'head'], ['hunt', 'disposition'], ['hunt', 'open'],
  ['requiredChecks'], ['requiredChecks', 'source'], ['requiredChecks', 'names'], ['requiredChecks', 'names', 0],
  ['checks'], ['checks', 0], ['checks', 0, 'name'], ['checks', 0, 'bucket'],
  ['files'], ['files', 1], ['files', 1, 'path'], ['files', 1, 'class'],
  ['commits'], ['commits', 0], ['commits', 0, 'sha'], ['commits', 0, 'merge'], ['commits', 0, 'docsOnly'], ['commits', 0, 'plans'], ['commits', 0, 'plans', 0],
  ['approvals'], ['approvals', PLAN], ['approvals', PLAN, 'ok'], ['approvals', PLAN, 'protectedChanges'], ['approvals', PLAN, 'protectedChanges', 0],
  ['deployMergeMethod'],
]

await test('the baselines have the documented shape (P4a)', () => {
  problem(factsProblem, FACTS, null, 'FACTS'); problem(policyProblem, POLICY, null, 'POLICY')
})
await test('every facts field that is missing or of the wrong type is named (P4a)', () => {
  for (const path of FIELDS) {
    // An array item cannot be missing, and an approvals entry may be: a plan with no record is judged by the rules.
    const optional = typeof path.at(-1) === 'number' || (path[0] === 'approvals' && path.length === 2)
    if (!optional) problem(factsProblem, edit(FACTS, path, DELETE), label(path), `delete ${label(path)}`)
    problem(factsProblem, edit(FACTS, path, 5), label(path), `${label(path)} = 5`)
  }
})
await test('a value check that belongs to the shape is a problem (P4a)', () => {
  for (const [path, value] of [
    [['files', 0, 'class'], 'unknown'], [['pr', 'headRefOid'], 'a'.repeat(39)], [['pr', 'headRefOid'], 'A'.repeat(40)], [['pr', 'baseRefOid'], 'g'.repeat(40)],
    [['localBaseOid'], ''], [['hunt', 'head'], 'xyz'], [['commits', 0, 'sha'], H('a').toUpperCase()], [['pr', 'baseRefName'], ''], [['files', 0, 'path'], ''],
    [['requiredChecks', 'source'], 'ci'], [['deployMergeMethod'], 5], [['approvals'], []], [['approvals', PLAN], { ok: true }],
    [['approvals', PLAN], { ok: false }], [['approvals', PLAN], { ok: 'yes', protectedChanges: [] }], [['approvals', PLAN], { ok: false, reason: 5 }],
  ]) problem(factsProblem, edit(FACTS, path, value), label(path), `${label(path)} = ${JSON.stringify(value)}`)
})
await test('facts that are not an object, or hold their fields only by inheritance, are a problem (P4a)', () => {
  for (const facts of [undefined, null, [], 'x', 5, Object.create(FACTS)]) problem(factsProblem, facts, '', JSON.stringify(facts) ?? 'undefined')
  const trap = new Proxy({}, { get() { throw new Error('boom') }, has() { throw new Error('boom') }, ownKeys() { throw new Error('boom') }, getOwnPropertyDescriptor() { throw new Error('boom') } })
  problem(factsProblem, trap, '', 'a throwing proxy'); problem(policyProblem, trap, '', 'a throwing proxy')
})
await test('values the rules judge are not shape problems (P4a)', () => {
  for (const [path, value] of [
    [['pr', 'mergeStateStatus'], 'WHATEVER'], [['checks', 0, 'bucket'], 'odd'], [['hunt', 'disposition'], 'mystery'], [['hunt', 'disposition'], null],
    [['hunt', 'head'], null], [['files', 0, 'class'], 'guarded'], [['commits', 0, 'plans', 0], 'not-hex'], [['files'], []], [['commits'], []], [['checks'], []],
    [['requiredChecks', 'names'], []], [['deployMergeMethod'], null], [['deployMergeMethod'], 'rebase'], [['approvals'], {}], [['approvals', PLAN], { ok: false, reason: 'no record' }],
  ]) problem(factsProblem, edit(FACTS, path, value), null, `${label(path)} = ${JSON.stringify(value)}`)
  const inherited = edit(FACTS, ['approvals'], Object.create({ constructor: { ok: 'not checked' } }))
  problem(factsProblem, inherited, null, 'an inherited approvals key is simply absent')
})
await test('a policy result that is unusable is a problem naming why (P4a)', () => {
  for (const [input, want] of [
    [undefined, 'policy'], [null, 'policy'], [{ ok: false, error: 'bad JSON in merge-policy.json' }, 'bad JSON in merge-policy.json'], [{ ok: true }, 'policy'], [{ ok: 'yes' }, 'ok'],
    ...['autoMerge', 'productionBranches', 'requiredChecks', 'mergeMethod', 'carryOver', 'guarded', 'protected'].flatMap(k => [
      [edit(POLICY, ['policy', k], 5), k], [edit(POLICY, ['policy', k], DELETE), k]]),
    [Object.create({ ok: true, policy: POLICY.policy }), 'ok'], [{ ok: true, policy: Object.create(POLICY.policy) }, 'autoMerge'],
    [edit(POLICY, ['policy', 'productionBranches'], [5]), 'productionBranches'], [edit(POLICY, ['policy', 'mergeMethod'], 'rebase'), 'mergeMethod'],
  ]) problem(policyProblem, input, want, JSON.stringify(input) ?? 'undefined')
  problem(policyProblem, edit(POLICY, ['policy', 'mergeMethod'], 'squash'), null, 'squash is a valid method')
  problem(policyProblem, edit(POLICY, ['policy', 'autoMerge'], 'all'), null, 'all is a valid autoMerge (automerge-switch S1)')
  for (const v of ['All', 'yes', '', 1, null]) problem(policyProblem, edit(POLICY, ['policy', 'autoMerge'], v), 'autoMerge', `autoMerge ${JSON.stringify(v)}`)
})

// ---------- P4b: the rules ----------
// Applies [path, value] pairs to base, in order.
const change = (base, ...pairs) => pairs.reduce((o, [path, value]) => edit(o, path, value), base)
const ruleIds = (facts, policy = POLICY) => { let v; assert.doesNotThrow(() => { v = evaluate(facts, policy) }); return v }
// The verdict is ineligible and its reasons are exactly these rules, in this order.
function fails(want, facts, policy = POLICY, why = JSON.stringify(want)) {
  const v = ruleIds(facts, policy)
  assert.equal(v.eligible, false, why)
  assert.deepEqual(v.reasons.map(r => r.rule), want, `${why}: ${JSON.stringify(v.reasons)}`)
  for (const r of v.reasons) assert.ok(typeof r.message === 'string' && r.message.length > 0, `${why}: every reason has a message`)
}
// Eligible, with no reasons and the merge method the PR will be merged with.
const passes = (facts, policy = POLICY, why = 'eligible') => {
  const v = ruleIds(facts, policy)
  assert.deepEqual([v.eligible, v.reasons], [true, []], why)
  assert.ok(['merge', 'squash'].includes(v.method), `${why}: method ${v.method}`)
}
// No protected file, so a trace row fails only 'trace' (a protected file needs a traced plan too).
const PLAIN = edit(FACTS, ['files'], [{ path: 'src/a.js', class: null }])
const commit = (c, more = {}) => ({ sha: H(c), merge: false, docsOnly: false, plans: [PLAN], ...more })

await test('the baseline is eligible, and the accepted variants stay eligible (P4b)', () => {
  passes(FACTS)
  passes(edit(FACTS, ['pr', 'mergeStateStatus'], 'HAS_HOOKS'), POLICY, 'HAS_HOOKS')
  passes(edit(FACTS, ['requiredChecks', 'names'], ['test', 'test']), POLICY, 'a duplicate required name counts once')
  passes(change(FACTS, [['files'], [{ path: 'docs/a.md', class: 'protected' }]], [['approvals', PLAN, 'protectedChanges'], ['docs/']]), POLICY, 'a dir entry covers its files')
  passes(edit(FACTS, ['commits'], [commit('c'), commit('e', { merge: true, plans: [] }), commit('f', { docsOnly: true, plans: [] })]), POLICY, 'merge and docs-only commits need no trace')
  passes(edit(FACTS, ['deployMergeMethod'], null), edit(POLICY, ['policy', 'mergeMethod'], 'squash'), 'the policy method stands in for a missing deploy method')
})
await test('each failing fact fails exactly its own rule (P4b)', () => {
  const rows = [
    ['repo', [['pr', 'inCheckout'], false]], ['repo', [['pr', 'isCrossRepository'], true]], ['repo', [['pr', 'isMergeQueueEnabled'], true]],
    ...['BEHIND', 'BLOCKED', 'DIRTY', 'UNSTABLE', 'UNKNOWN', 'DRAFT', 'whatever'].map(v => ['state', [['pr', 'mergeStateStatus'], v]]),
    ['state', [['pr', 'isDraft'], true]], ['state', [['pr', 'state'], 'CLOSED']], ['state', [['pr', 'state'], 'MERGED']],
    ['head', [['pr', 'headRefOidAfter'], H('e')]],
    ['base', [['localBaseOid'], H('e')]], ['base', [['pr', 'baseRefName'], 'release']],
    ['hunt', [['hunt', 'hunted'], false]], ...['fail', 'blocked', 'partial', 'mystery', null].map(v => ['hunt', [['hunt', 'disposition'], v]]),
    ['hunt', [['hunt', 'head'], H('e')]], ['hunt', [['hunt', 'head'], null]],
    ['checks', [['requiredChecks', 'names'], []]], ['checks', [['requiredChecks', 'names'], ['lint']]],
    ['checks', [['checks'], [{ name: 'test', bucket: 'pass' }, { name: 'test', bucket: 'fail' }]]],
    ...['fail', 'pending', 'skipping', 'cancel', 'odd'].map(v => ['checks', [['checks', 0, 'bucket'], v]]), ['checks', [['checks'], []]],
    ['files', [['files'], []]], ['files', [['files', 0, 'class'], 'guarded']],
    ['files', [['approvals', PLAN, 'protectedChanges'], []]],
    ['files', [['files', 1, 'path'], 'claude.md'], [['approvals', PLAN, 'protectedChanges'], ['CLAUDE.md']]],
    ['files', [['files'], [{ path: 'docs/a.md', class: 'protected' }]], [['approvals', PLAN, 'protectedChanges'], ['Docs/']]],
    ['files', [['files'], [{ path: 'docs/a.md', class: 'protected' }]], [['approvals', PLAN, 'protectedChanges'], ['docs']]],
    ['method', [['deployMergeMethod'], null]],
  ]
  for (const [rule, ...pairs] of rows) fails([rule], change(FACTS, ...pairs), POLICY, `${rule} <- ${JSON.stringify(pairs)}`)
  // docs-only: no hunt needed, but a protected CLAUDE.md still needs an approved plan listing it.
  // The hunt fact as collected before 'open' existed: an unhunted PR has no open findings (am-s1 F4).
  const docsOnly = { hunted: false, docsOnly: true, head: null, disposition: null }
  passes(edit(FACTS, ['hunt'], { ...docsOnly, open: [] }), POLICY, 'with an empty open list too')
  passes(edit(FACTS, ['hunt'], docsOnly), POLICY, 'a docs-only PR needs no hunt')
  fails(['files'], change(FACTS, [['hunt'], docsOnly], [['approvals', PLAN, 'protectedChanges'], []]), POLICY, 'docs-only still judges files')
  // A real docs-only PR: every commit is docs-only, so none is traced. Unprotected docs merge; a protected
  // CLAUDE.md always needs a person (fail closed: a plan on a docs-only commit is never traced).
  const docsPr = change(FACTS, [['hunt'], docsOnly], [['commits'], [commit('c', { docsOnly: true })]])
  passes(edit(docsPr, ['files'], [{ path: 'docs/guide.md', class: null }]), POLICY, 'a docs-only PR of unprotected docs')
  fails(['files'], docsPr, POLICY, 'a docs-only PR changing protected CLAUDE.md')
})
await test('every non-merge, non-docs commit traces to an approved plan (P4b)', () => {
  for (const [why, pairs] of [
    ['untraced commit', [[['commits'], [commit('c'), commit('e', { plans: [] })]]]],
    ['empty commits', [[['commits'], []]]],
    ['ok:false approval', [[['approvals', PLAN], { ok: false, reason: 'plan edited after approval' }]]],
    ['no approval entry', [[['approvals'], {}]]],
    ['inherited constructor plan', [[['commits', 0, 'plans'], ['constructor']], [['approvals'], {}]]],
    ['non-hex plan sha', [[['commits', 0, 'plans'], ['z'.repeat(64)]]]],
    ['uppercase plan sha', [[['commits', 0, 'plans'], [PLAN.toUpperCase()]]]],
  ]) fails(['trace'], change(PLAIN, ...pairs), POLICY, why)
  const notApproved = evaluate(edit(PLAIN, ['approvals', PLAN], { ok: false, reason: 'plan edited after approval' }), POLICY)
  assert.ok(notApproved.reasons[0].message.includes('plan edited after approval'), 'the approval reason is passed on')
  fails(['files', 'trace'], edit(FACTS, ['approvals', PLAN], { ok: false, reason: 'x' }), POLICY, 'an unapproved plan covers nothing')
  const inherited = Object.create({ [PLAN]: { ok: true, protectedChanges: ['CLAUDE.md'] } })
  fails(['files', 'trace'], edit(FACTS, ['approvals'], inherited), POLICY, 'an inherited approval is no approval')
  // Only commits that need a trace contribute plans: a plan on a merge or docs-only commit covers nothing, and a
  // PR that is not docs-only must trace at least one commit.
  fails(['files', 'trace'], edit(FACTS, ['commits'], [commit('c', { docsOnly: true })]), POLICY, 'a plan on a docs-only commit')
  fails(['files', 'trace'], edit(FACTS, ['commits'], [commit('c', { merge: true })]), POLICY, 'a plan on a merge commit')
})
await test('the policy: off, unusable, and which sub-checks it gates (P4b)', () => {
  fails(['policy'], FACTS, edit(POLICY, ['policy', 'autoMerge'], false), 'autoMerge false')
  const unusable = { ok: false, error: 'merge-policy.json is not valid JSON' }
  fails(['policy'], FACTS, unusable, 'an unusable policy')
  fails(['policy'], edit(FACTS, ['pr', 'baseRefName'], 'release'), unusable, 'the production-branch check needs a policy')
  fails(['policy', 'method'], edit(FACTS, ['deployMergeMethod'], null), unusable, 'without a policy the deploy method decides')
  fails(['policy', 'state', 'hunt'], change(FACTS, [['pr', 'state'], 'CLOSED'], [['hunt', 'hunted'], false]), unusable, 'the other rules still run')
  fails(['method'], edit(FACTS, ['deployMergeMethod'], null), POLICY, 'null policy method and null deploy method')
  fails(['method'], edit(FACTS, ['deployMergeMethod'], 'rebase'), POLICY, 'rebase is not a method auto-merge uses')
  passes(edit(FACTS, ['deployMergeMethod'], 'rebase'), edit(POLICY, ['policy', 'mergeMethod'], 'squash'), 'the policy method overrides the deploy method')
  passes(edit(FACTS, ['deployMergeMethod'], 'squash'), POLICY, 'deploy squash')
})
await test('every failing rule is reported, in rule order; malformed facts give only facts (P4b)', () => {
  fails(['repo', 'state', 'head', 'base', 'hunt', 'checks', 'files', 'method'], change(FACTS,
    [['deployMergeMethod'], null], [['files', 0, 'class'], 'guarded'], [['checks', 0, 'bucket'], 'fail'], [['hunt', 'disposition'], 'fail'],
    [['localBaseOid'], H('e')], [['pr', 'headRefOidAfter'], H('e')], [['pr', 'isDraft'], true], [['pr', 'inCheckout'], false]), POLICY, 'eight at once')
  for (const facts of [undefined, null, [], 'x', edit(FACTS, ['pr', 'headRefOid'], 'nope')]) {
    fails(['facts'], facts, POLICY, `facts ${JSON.stringify(facts)}`)
    fails(['policy', 'facts'], facts, { ok: false, error: 'x' }, `facts ${JSON.stringify(facts)} with a bad policy`)
  }
  assert.match(evaluate(edit(FACTS, ['pr', 'headRefOid'], 'nope'), POLICY).reasons[0].message, /pr\.headRefOid/)
})

// P4 hunt LOW: evaluate read the policy again after policyProblem had checked it, outside any try.
await test('a policy result that throws when read again is a policy reason, never a throw (P6, P4 hunt LOW)', () => {
  // target with key as a getter that answers value once and throws after (a spread would copy the value instead).
  const once = (target, key, value) => {
    let reads = 0
    return Object.defineProperty(target, key, { enumerable: true, get() { reads += 1; if (reads > 1) throw new Error('read twice'); return value } })
  }
  const throwingPolicy = once({ ok: true }, 'policy', POLICY.policy)
  const throwingAutoMerge = { ok: true, policy: once({ ...POLICY.policy }, 'autoMerge', true) }
  for (const [label, policyResult] of [['policy', throwingPolicy], ['autoMerge', throwingAutoMerge]]) {
    const v = ruleIds(PLAIN, policyResult)
    assert.equal(v.eligible, false, label)
    assert.deepEqual(v.reasons.map(r => r.rule), ['policy'], label)
    assert.match(v.reasons[0].message, /could not be read: read twice/, label)
  }
})

// P7b: the CLI merges with the method the verdict names, so evaluate says which; never one for a PR it refuses.
await test('evaluate names the merge method of an eligible PR, and none for a refused one (P7b)', () => {
  const method = (facts, policy) => evaluate(facts, policy).method
  assert.equal(method(FACTS, POLICY), 'merge', 'the deploy method')
  assert.equal(method(edit(FACTS, ['deployMergeMethod'], 'squash'), POLICY), 'squash')
  assert.equal(method(edit(FACTS, ['deployMergeMethod'], null), edit(POLICY, ['policy', 'mergeMethod'], 'squash')), 'squash', 'the policy stands in')
  assert.equal(method(FACTS, edit(POLICY, ['policy', 'mergeMethod'], 'squash')), 'squash', 'the policy overrides the deploy method')
  assert.equal(method(edit(FACTS, ['pr', 'isDraft'], true), POLICY), null, 'refused: no method')
  assert.equal(method(edit(FACTS, ['deployMergeMethod'], 'rebase'), POLICY), null, 'an unusable method is no method')
  for (const facts of [undefined, null, edit(FACTS, ['pr'], DELETE)]) assert.equal(method(facts, POLICY), null, String(facts))
  assert.equal(method(FACTS, { ok: false, error: 'x' }), null)
})
