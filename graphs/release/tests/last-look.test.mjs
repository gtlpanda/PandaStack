// last-look.test.mjs - the last look before a merge reads again every fact a merge rule reads (S2a hunt r8 F1).
// The family: the base tip, the policy, the approval and the merge queue were each read once and trusted until the
// merge. Proved closed by three things: every fact either rule reads is declared (DECISION_FACTS); every declared fact
// that is not pinned is read again and compared; and the query sent is the one run against GitHub.
// Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { DECISION_FACTS, evaluate, evaluateAll } from '../skills/release-pr/merge-policy.mjs'
import { LAST_LOOK, unmoved } from '../skills/release-pr/last-look.mjs'

const H = c => c.repeat(40)
const J = JSON.stringify
const PLAN = 'd'.repeat(64)
const URL = 'https://github.com/o/r/pull/7'
const clone = v => JSON.parse(J(v))
// One PR eligible under both rules: base dev, hunted and passing at its head, its required check green, a protected
// CLAUDE.md change covered by an approved plan.
const FACTS = Object.freeze({
  pr: { state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: H('a'), headRefOidAfter: H('a'), baseRefName: 'dev', baseRefOid: H('b'), inCheckout: true, isCrossRepository: false, isMergeQueueEnabled: false },
  localBaseOid: H('b'),
  hunt: { hunted: true, docsOnly: false, head: H('a'), disposition: 'pass', open: [] },
  requiredChecks: { source: 'branch-protection', names: ['test'] },
  checks: [{ name: 'test', bucket: 'pass' }],
  files: [{ path: 'src/a.js', class: null }, { path: 'CLAUDE.md', class: 'protected' }],
  commits: [{ sha: H('c'), merge: false, docsOnly: false, plans: [PLAN] }],
  approvals: { [PLAN]: { ok: true, protectedChanges: ['CLAUDE.md'] } },
  deployMergeMethod: 'merge',
})
const policy = autoMerge => ({ ok: true, policy: { autoMerge, productionBranches: ['release'], requiredChecks: [], mergeMethod: null, carryOver: true, guarded: ['.github/'], protected: ['CLAUDE.md'] } })
const edit = (facts, fn) => { const f = clone(facts); fn(f); return f }

// The facts wrapped so every leaf a rule reads is recorded: a top-level key, or pr.<key>.
function recording(facts, seen) {
  const pr = new Proxy(facts.pr, { get(t, k, r) { if (typeof k === 'string') seen.add(`pr.${k}`); return Reflect.get(t, k, r) } })
  return new Proxy(facts, { get(t, k, r) { if (typeof k !== 'string') return Reflect.get(t, k, r); if (k === 'pr') return pr; seen.add(k); return Reflect.get(t, k, r) } })
}

// Inputs that reach every rule's branches: each of them under true, "all" and off.
const INPUTS = [
  FACTS,
  edit(FACTS, f => { f.hunt = { hunted: false, docsOnly: true, head: null, disposition: null, open: [] } }),
  edit(FACTS, f => { f.pr.mergeStateStatus = 'BEHIND' }),
  edit(FACTS, f => { f.pr.mergeStateStatus = 'DIRTY' }),
  edit(FACTS, f => { f.pr.isDraft = true; f.pr.isMergeQueueEnabled = true; f.pr.isCrossRepository = true; f.pr.inCheckout = false }),
  edit(FACTS, f => { f.pr.headRefOidAfter = H('e'); f.localBaseOid = H('e') }),
  edit(FACTS, f => { f.checks = [{ name: 'test', bucket: 'fail' }] }),
  edit(FACTS, f => { f.checks = [{ name: 'test', bucket: 'pending' }] }),
  edit(FACTS, f => { f.hunt = { hunted: true, docsOnly: false, head: H('e'), disposition: 'changes_requested', open: ['F1'] } }),
  edit(FACTS, f => { f.files.push({ path: '.github/workflows/ci.yml', class: 'guarded' }); f.commits[0].plans = [] }),
  edit(FACTS, f => { f.commits.push({ sha: H('f'), merge: true, docsOnly: false, plans: [] }); f.approvals = {} }),
  edit(FACTS, f => { f.deployMergeMethod = null; f.requiredChecks = { source: 'policy', names: [] } }),
  edit(FACTS, f => { f.pr.baseRefName = 'release' }),
]

await test('S2a hunt r8 F1: every fact either merge rule reads is declared in DECISION_FACTS (a rule reading an undeclared fact fails here)', () => {
  const seen = new Set()
  for (const facts of INPUTS) {
    for (const autoMerge of [true, 'all', false]) {
      evaluate(recording(clone(facts), seen), policy(autoMerge))
      evaluateAll(recording(clone(facts), seen), policy(autoMerge))
    }
  }
  const undeclared = [...seen].filter(leaf => !Object.hasOwn(DECISION_FACTS, leaf))
  assert.deepEqual(undeclared, [], 'every fact a rule reads is declared')
  assert.deepEqual(Object.keys(DECISION_FACTS).filter(leaf => !seen.has(leaf)), [], 'every declared fact is read')
  // The recorder itself sees a read of an undeclared fact.
  const probe = new Set()
  void recording(clone(FACTS), probe).pr.newThing
  assert.ok(probe.has('pr.newThing'))
})

// A world the last look reads: the GitHub answers and this clone's own facts, as the facts say until a test changes it.
function world(facts) {
  const w = {
    look: { url: URL, state: facts.pr.state, headRefOid: facts.pr.headRefOid, baseRefName: facts.pr.baseRefName, baseRef: { target: { oid: facts.pr.baseRefOid } },
      isDraft: facts.pr.isDraft, isCrossRepository: facts.pr.isCrossRepository, isMergeQueueEnabled: facts.pr.isMergeQueueEnabled, mergeStateStatus: facts.pr.mergeStateStatus },
    required: facts.requiredChecks.names, checks: facts.checks,
    clone: { localBaseOid: facts.localBaseOid, inCheckout: facts.pr.inCheckout, hunt: facts.hunt, approvals: facts.approvals },
  }
  w.gh = args => {
    const line = args.join(' ')
    if (line.includes(' graphql ')) return { ok: true, status: 0, stdout: J({ data: { repository: { pullRequest: w.look } } }), error: '' }
    if (args[0] === 'api') return { ok: true, status: 0, stdout: J({ contexts: w.required, checks: [] }), error: '' }
    if (args[0] === 'pr' && args[1] === 'checks') return { ok: true, status: 0, stdout: J(w.checks), error: '' }
    return { ok: false, status: 1, stdout: '', error: `unexpected gh ${line}` }
  }
  w.read = () => clone(w.clone)
  return w
}
const look = (w, facts = FACTS) => unmoved(w.gh, { repo: '/nowhere', url: URL, pr: 7, facts, policyResult: policy(true) }, w.read)

// For every declared fact that is not pinned: one change to it alone, and what the last look must call it.
const CHANGE = {
  'pr.state': [w => { w.look.state = 'CLOSED' }, 'pr'],
  'pr.isDraft': [w => { w.look.isDraft = true }, 'facts'],
  'pr.mergeStateStatus': [w => { w.look.mergeStateStatus = 'BLOCKED' }, 'facts'],
  'pr.headRefOid': [w => { w.look.headRefOid = H('e') }, 'pr'],
  'pr.headRefOidAfter': [w => { w.look.headRefOid = H('e') }, 'pr'],
  'pr.baseRefName': [w => { w.look.baseRefName = 'main' }, 'pr'],
  'pr.baseRefOid': [w => { w.look.baseRef.target.oid = H('e') }, 'tip'],
  'pr.inCheckout': [w => { w.clone.inCheckout = false }, 'pr'],
  'pr.isCrossRepository': [w => { w.look.isCrossRepository = true }, 'pr'],
  'pr.isMergeQueueEnabled': [w => { w.look.isMergeQueueEnabled = true }, 'facts'],
  localBaseOid: [w => { w.clone.localBaseOid = H('e') }, 'tip'],
  hunt: [w => { w.clone.hunt = { ...w.clone.hunt, disposition: 'changes_requested', open: ['F1'] } }, 'facts'],
  requiredChecks: [w => { w.required = ['test', 'lint'] }, 'checks'],
  checks: [w => { w.checks = [{ name: 'test', bucket: 'fail' }] }, 'checks'],
  approvals: [w => { w.clone.approvals = { [PLAN]: { ok: false, reason: 'the approval was withdrawn' } } }, 'facts'],
}

await test('S2a hunt r8 F1: every declared fact that is not pinned is read again: changing it alone between the judgment and the last look stops the merge', () => {
  const read = Object.entries(DECISION_FACTS).filter(([, from]) => from !== 'pinned').map(([leaf]) => leaf).sort()
  assert.deepEqual(Object.keys(CHANGE).sort(), read, 'a declared fact with no change here fails: add one')
  assert.equal(look(world(FACTS)), null, 'nothing changed: nothing moved')
  for (const [leaf, [change, what]] of Object.entries(CHANGE)) {
    const w = world(FACTS); change(w)
    const moved = look(w)
    assert.equal(moved?.what, what, `${leaf}: ${J(moved)}`)
  }
  // An identity change wins over any other change made at the same time.
  const both = world(FACTS); both.look.mergeStateStatus = 'BLOCKED'; both.look.headRefOid = H('e')
  assert.equal(look(both)?.what, 'pr')
  // A check that is not required changing is no difference (S2a hunt r4 F9).
  const other = world(FACTS); other.checks = [...FACTS.checks, { name: 'lint', bucket: 'fail' }]
  assert.equal(look(other), null)
})

await test('S2a hunt r8 F1: a fact the last look cannot read, or reads as another type, is unreadable: never a value, never a merge', () => {
  for (const key of Object.keys(world(FACTS).look)) {
    const w = world(FACTS); delete w.look[key]
    assert.equal(look(w)?.what, 'unreadable', `no ${key}`)
  }
  for (const [key, value] of [['isMergeQueueEnabled', null], ['isDraft', 'false'], ['mergeStateStatus', 3], ['isCrossRepository', 0]]) {
    const w = world(FACTS); w.look[key] = value
    assert.equal(look(w)?.what, 'unreadable', `${key}: ${J(value)}`)
  }
  const nothing = world(FACTS); nothing.look = null
  assert.equal(look(nothing)?.what, 'unreadable')
  const cloneFails = world(FACTS); cloneFails.read = () => { throw new Error('origin/dev is not fetched') }
  assert.equal(look(cloneFails)?.what, 'unreadable')
  const huntShape = world(FACTS); huntShape.clone.hunt = { ...huntShape.clone.hunt, open: null }
  assert.equal(look(huntShape)?.what, 'unreadable')
  const checksFail = world(FACTS); const gh = checksFail.gh; checksFail.gh = args => (args[1] === 'checks' ? { ok: false, status: 1, stdout: '', error: 'HTTP 502' } : gh(args))
  assert.equal(look(checksFail)?.what, 'unreadable')
})

await test('S2a hunt r8 F1: the last look sends the one query that was run against GitHub (2026-12-27, PR #206)', () => {
  assert.equal(LAST_LOOK, 'query LastLook($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){url state isDraft mergeStateStatus headRefOid baseRefName baseRef{target{oid}} isCrossRepository isMergeQueueEnabled}}}')
})
