// merge-policy.test.mjs - the pure merge-policy evaluator (skills/release-pr/merge-policy.mjs): input shapes (P4a).
// Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { factsProblem, policyProblem } from '../skills/release-pr/merge-policy.mjs'

const H = c => c.repeat(40)
const PLAN = 'd'.repeat(64)
// One eligible PR: base main (not a production branch), hunted at its head, required check green, a protected
// CLAUDE.md change covered by an approved plan traced from its only commit.
const FACTS = Object.freeze({
  pr: { state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: H('a'), headRefOidAfter: H('a'), baseRefName: 'main', baseRefOid: H('b') },
  localBaseOid: H('b'),
  hunt: { hunted: true, docsOnly: false, head: H('a'), disposition: 'pass' },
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
  ['pr'], ['pr', 'state'], ['pr', 'isDraft'], ['pr', 'mergeStateStatus'], ['pr', 'headRefOid'], ['pr', 'headRefOidAfter'], ['pr', 'baseRefName'], ['pr', 'baseRefOid'],
  ['localBaseOid'], ['hunt'], ['hunt', 'hunted'], ['hunt', 'docsOnly'], ['hunt', 'head'], ['hunt', 'disposition'],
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
})

