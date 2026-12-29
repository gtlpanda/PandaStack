// merge-policy-all.test.mjs - evaluateAll (skills/release-pr/merge-policy.mjs): the "all" setting of the merge policy's
// autoMerge switch (automerge-switch S1). One test per row of the truth table in the plan; the decision is pure.
// Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { evaluate, evaluateAll, factsProblem, policyProblem } from '../skills/release-pr/merge-policy.mjs'

const H = c => c.repeat(40)
// A PR an agent opened into dev, which is not a production branch: guarded and protected files, no plan, a hunt that
// asked for changes and left a finding open. Under "all" none of that matters: it merges once its required check passes.
const FACTS = Object.freeze({
  pr: { state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: H('a'), headRefOidAfter: H('a'), baseRefName: 'dev', baseRefOid: H('b'), inCheckout: true, isCrossRepository: false, isMergeQueueEnabled: false },
  localBaseOid: H('b'),
  hunt: { hunted: true, docsOnly: false, head: H('a'), disposition: 'changes_requested', open: ['F1', 'claude:F2'] },
  requiredChecks: { source: 'branch-protection', names: ['test'] },
  checks: [{ name: 'test', bucket: 'pass' }],
  files: [{ path: 'graphs/hunt/skills/bughunt/gate.mjs', class: 'guarded' }, { path: 'CLAUDE.md', class: 'protected' }, { path: '.pandastack/merge-policy.json', class: 'guarded' }],
  commits: [{ sha: H('c'), merge: false, docsOnly: false, plans: [] }],
  approvals: {},
  deployMergeMethod: null,
})
const POLICY = Object.freeze({ ok: true, policy: { autoMerge: 'all', productionBranches: ['main'], requiredChecks: [], mergeMethod: 'merge', carryOver: true, guarded: ['.github/'], protected: ['CLAUDE.md'] } })

// A deep copy of base with each [path, value] applied in order.
function change(base, ...pairs) {
  const copy = structuredClone(base)
  for (const [path, value] of pairs) path.slice(0, -1).reduce((o, k) => o[k], copy)[path.at(-1)] = value
  return copy
}
const judge = (facts, policy = POLICY) => { let v; assert.doesNotThrow(() => { v = evaluateAll(facts, policy) }); return v }
// The PR goes to a person, for exactly these rules, each with a message.
function person(rules, facts, policy = POLICY, why = JSON.stringify(rules)) {
  const v = judge(facts, policy)
  assert.equal(v.action, 'person', `${why}: ${JSON.stringify(v)}`)
  assert.deepEqual(v.reasons.map(r => r.rule), rules, `${why}: ${JSON.stringify(v.reasons)}`)
  for (const r of v.reasons) assert.ok(typeof r.message === 'string' && r.message.length > 0, why)
  assert.equal(v.method, null, `${why}: no method unless it merges`)
  return v
}
const acts = (action, facts, policy = POLICY, why = action) => {
  const v = judge(facts, policy)
  assert.deepEqual([v.action, v.reasons], [action, []], `${why}: ${JSON.stringify(v)}`)
  return v
}

await test('all: a hunted PR into a non-production branch merges at once when its required checks pass, whatever it changes', () => {
  const v = acts('merge', FACTS)
  assert.deepEqual([v.method, v.disposition, v.openFindings], ['merge', 'changes_requested', ['F1', 'claude:F2']])
  for (const disposition of ['pass', 'manual_review', 'changes_requested']) acts('merge', change(FACTS, [['hunt', 'disposition'], disposition]), POLICY, disposition)
  acts('merge', change(FACTS, [['pr', 'mergeStateStatus'], 'HAS_HOOKS']))
  // The method: the policy's, else the deploy configuration's.
  assert.equal(judge(FACTS, change(POLICY, [['policy', 'mergeMethod'], null]), 'x').method, null)
  assert.equal(acts('merge', change(FACTS, [['deployMergeMethod'], 'squash']), change(POLICY, [['policy', 'mergeMethod'], null])).method, 'squash')
})

await test('row 1: an unreadable or invalid policy, or an autoMerge value it does not know, is a person', () => {
  // With no usable policy the method comes from the deploy configuration only: give one, so 'policy' is the one reason.
  const F = change(FACTS, [['deployMergeMethod'], 'merge'])
  // undefined is passed directly: the helper's default would replace it.
  assert.deepEqual([evaluateAll(F, undefined).action, evaluateAll(F).reasons.map(r => r.rule)], ['person', ['policy']])
  for (const policy of [null, { ok: false, error: 'merge-policy.json is not valid JSON' }, { ok: true }, change(POLICY, [['policy', 'autoMerge'], 'All']),
    change(POLICY, [['policy', 'autoMerge'], 'yes']), change(POLICY, [['policy', 'autoMerge'], 1]), change(POLICY, [['policy', 'productionBranches'], 'main'])]) {
    person(['policy'], F, policy, JSON.stringify(policy))
  }
})

await test('rows 2 and 3: autoMerge false or true is a person here (true keeps /release-pr\'s conditional rule)', () => {
  person(['policy'], FACTS, change(POLICY, [['policy', 'autoMerge'], false]), 'false')
  const v = person(['policy'], FACTS, change(POLICY, [['policy', 'autoMerge'], true]), 'true')
  assert.match(v.reasons[0].message, /release-pr/)
})

await test('rows 4 to 8: another repository, not open, a draft, a moved head, a production base or a stale local base is a person', () => {
  person(['repo'], change(FACTS, [['pr', 'inCheckout'], false]))
  // A fork's PR is a stranger's: under "all" a docs-only one would need no hunt (automerge-switch S2a).
  person(['repo'], change(FACTS, [['pr', 'isCrossRepository'], true]))
  for (const v of [undefined, null, 'false', 0]) person(['facts'], change(FACTS, [['pr', 'isCrossRepository'], v]))
  // S2a hunt r1 F10: a base behind a merge queue would take the PR into GitHub's queue, to merge later: a person.
  person(['repo'], change(FACTS, [['pr', 'isMergeQueueEnabled'], true]))
  for (const v of [undefined, null, 'false', 0]) person(['facts'], change(FACTS, [['pr', 'isMergeQueueEnabled'], v]))
  person(['state'], change(FACTS, [['pr', 'state'], 'CLOSED']))
  person(['state'], change(FACTS, [['pr', 'state'], 'MERGED']))
  person(['state'], change(FACTS, [['pr', 'isDraft'], true]))
  person(['head'], change(FACTS, [['pr', 'headRefOidAfter'], H('9')]))
  person(['base'], change(FACTS, [['pr', 'baseRefName'], 'main']))
  // A stacked PR whose base is its parent's branch merges into that branch, not the trunk: allowed only when that
  // branch is not a production branch, and only for the base it is judged against (the verb reads the base back).
  acts('merge', change(FACTS, [['pr', 'baseRefName'], 'feat/parent']))
  person(['base'], change(FACTS, [['pr', 'baseRefName'], 'feat/parent']), change(POLICY, [['policy', 'productionBranches'], ['main', 'feat/parent']]))
  person(['base'], change(FACTS, [['localBaseOid'], H('8')]))
  // Every failing rule is listed, in rule order.
  person(['repo', 'state', 'base'], change(FACTS, [['pr', 'inCheckout'], false], [['pr', 'isDraft'], true], [['pr', 'baseRefName'], 'main']))
})

await test('D3: a PR that changes .github/ goes to a person even under all; look-alike paths do not', () => {
  for (const path of ['.github/workflows/ci.yml', '.github/CODEOWNERS', '.github/actions/x/action.yml']) {
    person(['files'], change(FACTS, [['files'], [...FACTS.files, { path, class: 'guarded' }]]), POLICY, path)
  }
  for (const path of ['.githubx/a.yml', 'docs/.github/workflows/ci.yml', 'github/workflows/ci.yml', '.github.md']) {
    acts('merge', change(FACTS, [['files'], [{ path, class: null }]]), POLICY, path)
  }
})

await test('row 9: no finished hunt at the head is a person; a docs-only PR needs none', () => {
  person(['hunt'], change(FACTS, [['hunt'], { hunted: false, docsOnly: false, head: null, disposition: null, open: [] }]))
  person(['hunt'], change(FACTS, [['hunt', 'head'], H('7')]))
  person(['hunt'], change(FACTS, [['hunt', 'head'], null]))
  const docs = acts('merge', change(FACTS, [['hunt'], { hunted: false, docsOnly: true, head: null, disposition: null, open: [] }]))
  assert.deepEqual([docs.disposition, docs.openFindings], [null, []])
})

await test('rows 11 and 12: zero required checks, or a required check failing or cancelled, is a person', () => {
  person(['checks'], change(FACTS, [['requiredChecks', 'names'], []]))
  for (const bucket of ['fail', 'cancel']) {
    person(['checks'], change(FACTS, [['checks'], [{ name: 'test', bucket }]]), POLICY, bucket)
    // One failing run of a check fails it, even beside a passing one.
    person(['checks'], change(FACTS, [['checks'], [{ name: 'test', bucket: 'pass' }, { name: 'test', bucket }]]), POLICY, `pass and ${bucket}`)
  }
  // A failing check nobody requires is not a reason.
  acts('merge', change(FACTS, [['checks'], [{ name: 'test', bucket: 'pass' }, { name: 'lint', bucket: 'fail' }]]))
})

await test('pending: a required check still running or not yet started, or GitHub not yet saying CLEAN, waits for GitHub', () => {
  for (const checks of [[{ name: 'test', bucket: 'pending' }], [], [{ name: 'test', bucket: 'skipping' }], [{ name: 'test', bucket: 'pass' }, { name: 'test', bucket: 'pending' }]]) {
    acts('pending', change(FACTS, [['checks'], checks]), POLICY, JSON.stringify(checks))
  }
  for (const status of ['BLOCKED', 'UNSTABLE', 'UNKNOWN']) acts('pending', change(FACTS, [['pr', 'mergeStateStatus'], status]), POLICY, status)
  const v = acts('pending', change(FACTS, [['checks'], [{ name: 'test', bucket: 'pending' }]]))
  assert.deepEqual([v.method, v.openFindings], ['merge', ['F1', 'claude:F2']], 'arming needs the method too')
})

await test('row 13: a conflict is a person; a branch behind its base is updated, unless anything else sends it to a person', () => {
  person(['state'], change(FACTS, [['pr', 'mergeStateStatus'], 'DIRTY']))
  acts('update', change(FACTS, [['pr', 'mergeStateStatus'], 'BEHIND']))
  acts('update', change(FACTS, [['pr', 'mergeStateStatus'], 'BEHIND'], [['checks'], [{ name: 'test', bucket: 'pending' }]]))
  person(['checks'], change(FACTS, [['pr', 'mergeStateStatus'], 'BEHIND'], [['checks'], [{ name: 'test', bucket: 'fail' }]]))
  person(['hunt'], change(FACTS, [['pr', 'mergeStateStatus'], 'BEHIND'], [['hunt', 'head'], H('7')]))
})

await test('row 17: no merge method is a person', () => {
  person(['method'], FACTS, change(POLICY, [['policy', 'mergeMethod'], null]))
})

await test('facts that do not have the documented shape are a person, and nothing throws for any input', () => {
  for (const facts of [undefined, null, {}, [], 'x', change(FACTS, [['hunt', 'open'], 'F1']), change(FACTS, [['hunt', 'open'], [5]]), change(FACTS, [['hunt', 'open'], null]), change(FACTS, [['pr', 'headRefOid'], 'a'])]) {
    person(['facts'], facts, POLICY, JSON.stringify(facts) ?? 'undefined')
  }
  const trap = new Proxy({}, { get() { throw new Error('boom') }, has() { throw new Error('boom') }, ownKeys() { throw new Error('boom') }, getOwnPropertyDescriptor() { throw new Error('boom') } })
  person(['facts'], trap); person(['policy', 'facts'], trap, trap)
})

await test('a fact that throws when read again after its shape was checked is a person, never a throw (am-s1 F5)', () => {
  let reads = 0
  const hunt = { ...FACTS.hunt }
  Object.defineProperty(hunt, 'open', { enumerable: true, get() { if (++reads > 1) throw new Error('read twice'); return [] } })
  person(['facts'], change(FACTS, [['hunt'], hunt]))
  assert.ok(reads > 1, 'the evaluator did read it again')
})

// Every entry point stays total for every kind of thrown value, including ones that cannot become a string (am-s1 r2 F2).
await test('no entry point throws, whatever a fact or the policy throws when read, and the verdict is a person', () => {
  const unprintable = [new Error('boom'), 'boom', 7, null, undefined, Object.create(null), Symbol('s'),
    { get message() { throw new Error('message getter') } }, { toString() { throw new Error('toString') } },
    new Proxy({}, { get() { throw new Error('proxy') } })]
  for (const [i, thrown] of unprintable.entries()) {
    const name = `thrown value ${i}`
    let reads = 0
    const hunt = { ...FACTS.hunt }
    Object.defineProperty(hunt, 'open', { enumerable: true, get() { if (++reads > 1) throw thrown; return [] } })
    const trap = new Proxy({}, { get() { throw thrown }, has() { throw thrown }, ownKeys() { throw thrown }, getOwnPropertyDescriptor() { throw thrown } })
    const cases = [
      ['evaluateAll, a fact read twice', () => evaluateAll(change(FACTS, [['hunt'], hunt]), POLICY), v => v.action === 'person'],
      ['evaluateAll, facts that throw', () => evaluateAll(trap, POLICY), v => v.action === 'person'],
      ['evaluateAll, a policy that throws', () => evaluateAll(FACTS, trap), v => v.action === 'person'],
      ['evaluate, facts that throw', () => evaluate(trap, POLICY), v => v.eligible === false],
      ['evaluate, a policy that throws', () => evaluate(FACTS, trap), v => v.eligible === false],
      ['factsProblem', () => factsProblem(trap), v => typeof v === 'string'],
      ['policyProblem', () => policyProblem(trap), v => typeof v === 'string'],
    ]
    for (const [where, call, ok] of cases) {
      let v
      assert.doesNotThrow(() => { v = call() }, `${where}, ${name}`)
      assert.ok(ok(v), `${where}, ${name}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      for (const r of v.reasons || []) assert.ok(typeof r.message === 'string' && r.message.length > 0, `${where}, ${name}`)
    }
  }
})

await test('pending never stands for a required check GitHub might not enforce: merge needs every required check, the policy\'s included (am-s1 F2)', () => {
  const both = change(FACTS, [['requiredChecks'], { source: 'branch-protection', names: ['test', 'e2e'] }])
  acts('pending', change(both, [['checks'], [{ name: 'test', bucket: 'pending' }]]))
  acts('pending', change(both, [['checks'], [{ name: 'test', bucket: 'pass' }]]), POLICY, 'e2e, required only by the policy, has no run')
  acts('merge', change(both, [['checks'], [{ name: 'test', bucket: 'pass' }, { name: 'e2e', bucket: 'pass' }]]))
})

await test('the conditional rule (evaluate) reads "all" as on: it judges the PR exactly as under true', () => {
  const conditional = change(FACTS, [['hunt', 'disposition'], 'pass'], [['hunt', 'open'], []], [['files'], [{ path: 'src/a.js', class: null }]],
    [['commits'], [{ sha: H('c'), merge: false, docsOnly: false, plans: ['d'.repeat(64)] }]], [['approvals'], { ['d'.repeat(64)]: { ok: true, protectedChanges: [] } }])
  const on = evaluate(conditional, change(POLICY, [['policy', 'autoMerge'], true]))
  assert.equal(on.eligible, true, JSON.stringify(on.reasons))
  assert.deepEqual(evaluate(conditional, POLICY), on)
  assert.deepEqual(evaluate(FACTS, POLICY).reasons.map(r => r.rule), evaluate(FACTS, change(POLICY, [['policy', 'autoMerge'], true])).reasons.map(r => r.rule))
})

await test('a PR the hunt records hold: both settings give the reason in place of "no finished /bughunt", and never merge it', () => {
  const unhunted = { hunted: false, docsOnly: false, head: null, disposition: null, open: [] }
  const said = 'the provider declined hunt: security. A person decides'
  const conditional = change(POLICY, [['policy', 'autoMerge'], true])
  const hunts = (facts, reasons) => reasons.filter(r => r.rule === 'hunt').map(r => r.message)
  for (const [held, want] of [[{ held: said }, said], [{}, 'no finished /bughunt covers this PR']]) {
    const facts = change(FACTS, [['hunt'], { ...unhunted, ...held }])
    assert.deepEqual(hunts(facts, person(['hunt'], facts).reasons), [want])
    const v = evaluate(facts, conditional)
    assert.equal(v.eligible, false); assert.deepEqual(hunts(facts, v.reasons), [want])
  }
  // An inherited reason does not count, and a rule whose message is not text has still failed.
  for (const inherited of [5, '', false, null, { a: 1 }, said]) {
    const facts = change(FACTS, [['hunt'], Object.assign(Object.create({ held: inherited }), unhunted)])
    assert.deepEqual(hunts(facts, person(['hunt'], facts).reasons), ['no finished /bughunt covers this PR'], String(inherited))
    assert.equal(evaluate(facts, conditional).eligible, false)
  }
  for (const later of [5, false, null, '', undefined]) {
    let reads = 0
    const shifty = Object.defineProperty({ ...unhunted }, 'held', { enumerable: true, get: () => (reads++ < 2 ? said : later) })
    for (const judge of [f => evaluate(f, conditional).eligible, f => evaluateAll(f, POLICY).action === 'merge']) { reads = 0; assert.equal(judge({ ...FACTS, hunt: shifty }), false, String(later)) }
  }
  // A reason that is not text, or one beside a finished hunt, is not shaped as facts.
  for (const held of [null, '', 5, ['x']]) person(['facts'], change(FACTS, [['hunt'], { ...unhunted, held }]), POLICY, JSON.stringify(held))
  person(['facts'], change(FACTS, [['hunt', 'held'], said]), POLICY, 'a hunted fact')
})
