// merge-policy-listed.test.mjs - listedFindings (skills/release-pr/merge-policy.mjs): a PR whose hunt is not a clean
// pass may merge when the hunt is complete, no open finding is CRITICAL, HIGH or may fail open, and every open finding
// is listed in the PR body's known-findings block. One hunt function serves both settings: each row runs under
// autoMerge true (evaluate) and "all" (evaluateAll), whose other rules all pass here. Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluate, evaluateAll } from '../skills/release-pr/merge-policy.mjs'
import { huntFact } from '../skills/release-pr/merge-facts.mjs'
import { buildPolicy } from '../../hunt/skills/bughunt/repo-policy.mjs'
import { reviewStatus } from '../../hunt/skills/bughunt/review-status.mjs'

const H = c => c.repeat(40)
const PLAN = 'd'.repeat(64)
const FINDINGS = [
  { id: 'F1', severity: 'MEDIUM', category: 'logic', title: 'The cache keeps a stale entry', description: 'A second read returns the old value.', also: [] },
  { id: 'codex:F2', severity: 'LOW', category: 'errors', title: 'A retry message is vague', description: 'It names no file.', also: [] },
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

await test('listedFindings: a finding another lens also reported as security, or whose other report says fail open, goes to a person', () => {
  each('also reported by the security lens', finding(0, 'also', ['Token check skipped (security)']), 'hunt')
  each('another report says it fails open', finding(0, 'also', ['The guard fails open on a timeout (errors)']), 'hunt')
  each('also reported by another lens, not security', finding(0, 'also', ['Stale entry (concurrency)']), 'merge')
  // Unknown is a person: a finding without its other reports is not shaped as facts.
  each('no also list', f => { delete f.hunt.openFindings[0].also; return f }, 'facts')
})

await test('listedFindings facts: the hunt fact carries the disposition\'s reasons and each open finding, or null when unreadable', () => {
  const at = { hunted: true, docsOnly: false, target: H('b'), disposition: 'changes_requested', open: ['F1'], because: ['F1', 'A1 acceptance test fails at the head'], openFindings: [FINDINGS[0]] }
  const f = huntFact(at)
  assert.deepEqual([f.because, f.openFindings], [at.because, at.openFindings])
  for (const because of [undefined, null, 'F1', [5]]) assert.equal(huntFact({ ...at, because }).because, null, JSON.stringify(because))
  for (const openFindings of [undefined, 'F1', {}]) assert.equal(huntFact({ ...at, openFindings }).openFindings, null, JSON.stringify(openFindings))
  assert.equal(huntFact({ ...at, open: null, openFindings: null }).openFindings, null, 'not known in full')
  assert.deepEqual([huntFact({ hunted: false }).because, huntFact({ hunted: false }).openFindings], [[], []], 'an unhunted head has none')
})

await test('listedFindings policy key: true or false, read at the base; anything else makes the policy invalid', () => {
  const build = text => buildPolicy({ policyText: text, baseAutobuildText: null, headAutobuildText: null, manifestTexts: {}, defaultBranch: 'main' })
  assert.equal(build(null).policy.listedFindings, false, 'off by default')
  assert.equal(build(JSON.stringify({ version: 1 })).policy.listedFindings, false)
  for (const v of [true, false]) assert.equal(build(JSON.stringify({ version: 1, listedFindings: v })).policy.listedFindings, v)
  for (const v of ['true', 1, 0, null, 'yes', []]) {
    const r = build(JSON.stringify({ version: 1, listedFindings: v }))
    assert.equal(r.ok, false, JSON.stringify(v)); assert.match(r.error, /listedFindings must be a boolean/)
  }
})

await test('listedFindings review status: each open finding with its own words, or null when the list is not known in full', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'listed-status-')))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_') && !k.startsWith('GIT_CONFIG') && !k.startsWith('GIT_AUTHOR') && !k.startsWith('GIT_COMMITTER')) delete env[k]
  const git = (...args) => { const r = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  try {
    git('init', '-q', '-b', 'main'); writeFileSync(join(root, 'a.js'), 'a\n'); git('add', '-A'); git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    git('switch', '-qc', 'feat'); writeFileSync(join(root, 'a.js'), 'b\n'); git('commit', '-qam', 'change')
    const head = git('rev-parse', 'HEAD')
    const one = (id, extra) => ({ finding_id: id, title: `${id} title`, description: `${id} words`, file_path: 'a.js', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
      expected_behavior: 'e', actual_behavior: 'a', failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, evidence: [{ file: 'a.js', line: 1, quote: 'q' }],
      verification_status: 'confirmed', fix_status: 'none', head, history: [], test_results: [], ...extra })
    const dir = join(root, '.git', 'bughunt', 'pr-7'); mkdirSync(dir, { recursive: true })
    const save = extra => writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ version: 1, key: 'pr-7', target: { kind: 'pr', pr: 7, head, mergeBase: base, url: 'https://github.com/o/r/pull/7' },
      findings: [one('F1', { also_reported_as: ['Stale (security)'] }), one('F2', { verification_status: 'refuted' })], coverage: [], routing: null, status: 'done', reason: null,
      runs: [{ at: '2026-12-27T00:00:00Z', mode: 'discover', head, status: 'done' }], ...extra }))
    save({})
    const s = reviewStatus(root, head, { base: 'main' })
    assert.deepEqual([s.hunted, s.disposition, s.open], [true, 'changes_requested', ['F1']], JSON.stringify(s))
    assert.deepEqual(s.openFindings, [{ id: 'F1', severity: 'MEDIUM', category: 'logic', title: 'F1 title', description: 'F1 words', also: ['Stale (security)'] }])
    save({ cappedHeads: [head] })
    const capped = reviewStatus(root, head, { base: 'main' })
    assert.deepEqual([capped.open, capped.openFindings], [null, null], JSON.stringify(capped))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('listedFindings: every way a hunter writes "fails open" goes to a person; words that only look alike do not', () => {
  for (const t of ['The gate fails open', 'fail-open on timeout', 'It failed open', 'failing open when gh errs', 'FAIL OPEN', 'failopen path']) {
    each(t, finding(0, 'description', t), 'hunt')
  }
  for (const t of ['The read may fail to open the file', 'An open failure is logged', 'failover opens a second socket', 'nonfail open']) {
    each(t, finding(0, 'description', t), 'merge')
  }
})
