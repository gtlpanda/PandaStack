// merge-policy-listed.test.mjs - listedFindings (skills/release-pr/merge-policy.mjs): a PR whose hunt is not a clean
// pass may merge when the hunt is complete, no open finding is CRITICAL, HIGH or may fail open, and every open finding
// is listed in the PR body's known-findings block. One hunt function serves both settings: each row runs under
// autoMerge true (evaluate) and "all" (evaluateAll), whose other rules all pass here. Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { evaluate, evaluateAll } from '../skills/release-pr/merge-policy.mjs'

const H = c => c.repeat(40)
const PLAN = 'd'.repeat(64)
const FINDINGS = [
  { id: 'F1', severity: 'MEDIUM', category: 'logic', title: 'The cache keeps a stale entry', description: 'A second read returns the old value.' },
  { id: 'codex:F2', severity: 'LOW', category: 'errors', title: 'A retry message is vague', description: 'It names no file.' },
]
const block = lines => `<!-- pandastack:known-findings -->\n${lines.join('\n')}\n<!-- /pandastack:known-findings -->`
const LISTED = `Summary.\n\n${block(['- F1: The cache keeps a stale entry', '- codex:F2: A retry message is vague'])}\n`
const HUNT = { hunted: true, docsOnly: false, head: H('a'), disposition: 'changes_requested', open: ['F1', 'codex:F2'], because: ['F1', 'codex:F2'], openFindings: FINDINGS }
const PR = { state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: H('a'), headRefOidAfter: H('a'), baseRefOid: H('b'), inCheckout: true, isCrossRepository: false, isMergeQueueEnabled: false, body: LISTED }
const COMMON = { localBaseOid: H('b'), hunt: HUNT, requiredChecks: { source: 'branch-protection', names: ['test'] }, checks: [{ name: 'test', bucket: 'pass' }], deployMergeMethod: 'merge' }
const POLICY = { productionBranches: ['release'], requiredChecks: [], mergeMethod: null, carryOver: true, guarded: ['.github/'], protected: ['CLAUDE.md'], listedFindings: true }
// Each setting's own eligible PR: true needs an approved plan; "all" ignores plans and file classes.
const SETTINGS = {
  true: { judge: evaluate, merged: v => v.eligible,
    facts: { ...COMMON, pr: { ...PR, baseRefName: 'main' }, files: [{ path: 'src/a.js', class: null }], commits: [{ sha: H('c'), merge: false, docsOnly: false, plans: [PLAN] }], approvals: { [PLAN]: { ok: true, protectedChanges: [] } } },
    policy: { ok: true, policy: { ...POLICY, autoMerge: true } } },
  all: { judge: evaluateAll, merged: v => v.action === 'merge',
    facts: { ...COMMON, pr: { ...PR, baseRefName: 'dev' }, files: [{ path: 'src/a.js', class: null }], commits: [{ sha: H('c'), merge: false, docsOnly: false, plans: [] }], approvals: {} },
    policy: { ok: true, policy: { ...POLICY, autoMerge: 'all' } } },
}
const set = (base, path, value) => {
  const copy = structuredClone(base)
  path.slice(0, -1).reduce((o, k) => o[k], copy)[path.at(-1)] = value
  return copy
}
// Under each setting: merged, or a person for exactly the 'hunt' rule.
function each(why, edit, want, policyEdit = p => p) {
  for (const [name, s] of Object.entries(SETTINGS)) {
    let v
    assert.doesNotThrow(() => { v = s.judge(edit(structuredClone(s.facts)), policyEdit(structuredClone(s.policy))) }, `${name}: ${why}`)
    if (want === 'merge') assert.ok(s.merged(v) && v.reasons.length === 0, `${name}: ${why}: ${JSON.stringify(v)}`)
    else {
      assert.ok(!s.merged(v), `${name}: ${why}: ${JSON.stringify(v)}`)
      // The first reason is the rule that decides; an unusable policy also lets the setting's other rules speak.
      assert.equal(v.reasons[0]?.rule, want, `${name}: ${why}: ${JSON.stringify(v.reasons)}`)
      if (want !== 'policy') assert.equal(v.reasons.length, 1, `${name}: ${why}: ${JSON.stringify(v.reasons)}`)
    }
  }
}
const hunt = (key, value) => f => set(f, ['hunt', key], value)
const body = text => f => set(f, ['pr', 'body'], text)
const finding = (i, key, value) => f => set(f, ['hunt', 'openFindings', i, key], value)

await test('listedFindings row 8: a complete hunt with only MEDIUM and LOW findings, each listed, merges under true and "all"', () => {
  each('listed', f => f, 'merge')
  each('manual_review from a MEDIUM candidate alone', hunt('disposition', 'manual_review'), 'merge')
  each('CRLF body', body(LISTED.replaceAll('\n', '\r\n')), 'merge')
  each('spacing in the title', body(block(['- F1:   The  cache keeps a stale entry ', '- codex:F2: A retry message is vague'])), 'merge')
  // The evaluator says which findings it merged with: the record lists them.
  assert.deepEqual(evaluate(SETTINGS.true.facts, SETTINGS.true.policy).openFindings, ['F1', 'codex:F2'])
  assert.deepEqual(evaluateAll(SETTINGS.all.facts, SETTINGS.all.policy).openFindings, ['F1', 'codex:F2'])
})

await test('listedFindings rows 1-2: no hunt or another head is a person; a clean pass merges with no block at all', () => {
  each('not hunted', f => set(f, ['hunt'], { hunted: false, docsOnly: false, head: null, disposition: null, open: [] }), 'hunt')
  each('hunted at another head', hunt('head', H('e')), 'hunt')
  each('pass, no block', f => body('')(hunt('openFindings', [])(hunt('because', [])(hunt('open', [])(hunt('disposition', 'pass')(f))))), 'merge')
})

await test('listedFindings row 3: open findings not known in full are a person: open null, or no findings list', () => {
  // A hunted fact whose open list is not an array is not shaped as facts (huntFact gives null for an unknown list).
  each('open null', hunt('open', null), 'facts')
  each('openFindings null', hunt('openFindings', null), 'hunt')
  each('openFindings missing', f => { delete f.hunt.openFindings; return f }, 'hunt')
  each('because missing', f => { delete f.hunt.because; return f }, 'hunt')
  each('a findings list that disagrees with open', hunt('open', ['F1']), 'hunt')
})

await test('listedFindings row 4: a reason for the disposition that is not an open finding is a person', () => {
  for (const why of ['A1 acceptance test fails at the head', 'security not covered', 'the last run stopped: timeout']) {
    each(why, hunt('because', ['F1', why]), 'hunt')
  }
})

await test('listedFindings row 5: an open CRITICAL or HIGH finding is a person at any verification status', () => {
  for (const severity of ['CRITICAL', 'HIGH']) each(severity, finding(0, 'severity', severity), 'hunt')
  each('a severity it does not know', finding(0, 'severity', 'SEVERE'), 'hunt')
})

await test('listedFindings row 6 (a heuristic): a security-lens finding, or one whose text says it fails open, is a person', () => {
  each('security lens', finding(1, 'category', 'security'), 'hunt')
  for (const text of ['The gate can fail open', 'FAIL-OPEN on a bad read', 'it is fail-open']) {
    each(`title: ${text}`, f => body(LISTED.replace('A retry message is vague', text))(finding(1, 'title', text)(f)), 'hunt')
    each(`description: ${text}`, finding(1, 'description', text), 'hunt')
  }
})

await test('listedFindings row 7: a finding without its exact line in the one block is a person', () => {
  const rows = {
    'no block': 'Summary only. F1 The cache keeps a stale entry. codex:F2 A retry message is vague.',
    'a line missing': block(['- F1: The cache keeps a stale entry']),
    'the id with another title': block(['- F1: A harmless cache note', '- codex:F2: A retry message is vague']),
    'the title with another id': block(['- F3: The cache keeps a stale entry', '- codex:F2: A retry message is vague']),
    'the id without its provider prefix': block(['- F1: The cache keeps a stale entry', '- F2: A retry message is vague']),
    'the line not a list item': block(['F1: The cache keeps a stale entry', '- codex:F2: A retry message is vague']),
    'listed outside the block': `${block(['- F1: The cache keeps a stale entry'])}\n- codex:F2: A retry message is vague`,
    'two blocks': `${LISTED}\n${LISTED}`,
    'a block never closed': '<!-- pandastack:known-findings -->\n- F1: The cache keeps a stale entry\n- codex:F2: A retry message is vague',
  }
  for (const [why, text] of Object.entries(rows)) each(why, body(text), 'hunt')
  for (const value of [null, 7, ['- F1'], { body: LISTED }]) each(`body ${JSON.stringify(value)}`, body(value), 'hunt')
  each('body missing', f => { delete f.pr.body; return f }, 'hunt')
})

await test('listedFindings row 9: off, absent or invalid', () => {
  const off = p => set(p, ['policy', 'listedFindings'], false)
  const absent = p => { delete p.policy.listedFindings; return p }
  for (const edit of [off, absent]) {
    // true: only a clean pass; "all": any finished hunt at the head, as built.
    const t = evaluate(SETTINGS.true.facts, edit(structuredClone(SETTINGS.true.policy)))
    assert.deepEqual([t.eligible, t.reasons.map(r => r.rule)], [false, ['hunt']], JSON.stringify(t))
    const a = evaluateAll(body('')(structuredClone(SETTINGS.all.facts)), edit(structuredClone(SETTINGS.all.policy)))
    assert.equal(a.action, 'merge', JSON.stringify(a))
  }
  // "all" with the option on is stricter than "all" off: an unlisted finding is a person.
  each('on, nothing listed', body(''), 'hunt')
  for (const value of ['yes', 1, null]) each(`listedFindings ${JSON.stringify(value)}`, f => f, 'policy', p => set(p, ['policy', 'listedFindings'], value))
})
