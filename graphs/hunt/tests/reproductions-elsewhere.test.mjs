// reproductions-elsewhere.test.mjs - the test of a confirmed finding, written by another provider: because it was assigned to that provider
// before the hunt, or because the hunt's own provider declined it. The fill's result counts only when its test really ran.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, load, run } from '../../../scripts/workflow-harness.mjs'
import { disposition, emptyLedger, ledgerProblems, readLedger, renderReport, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { awaitingFill, fillLedgerPath, fillableProblem, huntAssignments, lensAssignments, openFindings, readFillAttempts, addedByFill, settledByFill } from '../skills/bughunt/lens-providers.mjs'
import { markerFor } from '../skills/bughunt/evidence.mjs'
import { earlierDeclines } from '../skills/bughunt/earlier-declines.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { NO_ISOLATION as ISOLATION_MISSING } from './isolation.mjs'

const { src, fn: plain } = load(join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'bughunt-flow.js'))
// The graph as run-script.mjs writes it on a machine that cannot isolate a test.
const NO_ISOLATION = new plain.constructor('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', src.replace(/^export const meta/, 'const meta')
  .replace('const INJECTED_INPUT = null', "const INJECTED_INPUT = { reproductionSkipReason: 'no isolation here' }"))
const HEAD = 'c'.repeat(40), MB = 'd'.repeat(40), AT = '2026-12-29T00:00:00.000Z'
const TOKENS = { logic: 'logic-q4m7', security: 'security-w6h1', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const INTAKE = { key: 'pr-7', at: AT, target: { label: 'PR #7', title: 'cart', head: HEAD, mergeBase: MB, base: 'main' }, signals: {},
  files: [{ path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }],
  lenses: { routed: ['logic', 'security'], reasons: { logic: 'signal', security: 'signal' } } }
const BUG = (extra = {}) => ({ file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'LOW', confidence: 85, title: 'Discount applied twice', description: 'd',
  failure_scenario: { trigger: 'one item', path: 'src/cart.js:10', observable: 'negative total' }, expected_behavior: 'e', actual_behavior: 'a',
  evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount' }], ...extra })
const OTHER = BUG({ file_path: 'src/tax.js', title: 'Tax is never rounded', severity: 'HIGH' })
const IMPACT = { summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [],
  lenses: Object.keys(TOKENS).map(lens => ({ lens, relevant: false, why: 'w', focus: [] })) }
const HUNT = found => (p, { label }) => {
  const lens = label.replace('hunt: ', '')
  return { lens_token: TOKENS[lens], coverage: [{ area: 'total()', status: 'clean', note: '' }], findings: found[lens] ?? [] }
}
const SKEPTIC = { verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }
const WROTE = { written: true, test_file: 't.test.mjs', how_it_fails: 'h', reason: '' }
const NO_TEST = { written: false, test_file: '', how_it_fails: '', reason: 'needs a browser' }
const ON = { reproduce: 'claude' }
const ASSIGNED = { written: false, assignedTo: 'claude', reason: 'assigned to claude before the hunt' }
const DECLINED = { written: false, declinedBy: 'codex', reason: 'provider declined' }
const COMMON = { repo: '/r', tree: '/r/tree', configDir: '/c', mode: 'discover', intake: INTAKE, prior: [] }
// One hunt on Codex. Every finding is confirmed; a reproducer would answer if one started.
async function hunt(found, { elsewhere = ON, fn = plain, ...args } = {}) {
  const { result, calls, logs } = await run(fn, { 'impact-mapper': [IMPACT], hunter: [HUNT(found), HUNT(found)], skeptic: Array(4).fill(SKEPTIC), reproducer: Array(4).fill(NO_TEST) },
    { ...COMMON, stateDir: '/r/pr-7', provider: 'codex', ...(elsewhere ? { elsewhere } : {}), ...args }, { allowLeftover: true })
  return { result, logs, ledger: result.status === 'done' ? saveRun(emptyLedger('pr-7'), INTAKE, result, AT) : null,
    reproducers: calls.filter(c => ['reproducer', 'runner'].includes(c.agentType)).map(c => c.label) }
}
const artifacts = ledger => ledger.findings.map(f => [f.finding_id, f.verification_status, f.reproduction_artifact])
const assignedHunt = async (...bugs) => (await hunt({ logic: bugs })).ledger
const declinedHunt = async (...bugs) => (await hunt({ logic: bugs }, { elsewhere: null, declinedReproductions: 'all' })).ledger

console.log('== reproductions elsewhere: the hunt')
await test('an assigned test: no reproducer starts, the finding stays confirmed, and the hunt prints the fill that takes it', async () => {
  const { ledger, reproducers, logs } = await hunt({ logic: [BUG()] })
  assert.deepEqual(reproducers, [])
  assert.deepEqual(artifacts(ledger), [['F1', 'confirmed', ASSIGNED]])
  assert.deepEqual(ledgerProblems(ledger), [])
  assert.ok(logs.includes('left the tests of F1 to claude'), logs.join('\n'))
  assert.match(renderReport(ledger), /no test written: assigned to claude before the hunt\. Static evidence only\./)
  assert.match(awaitingFill(ledger, '/nonexistent')[0], new RegExp(`^HUNT: awaiting reproduce on claude \\(assigned by configuration before the hunt; tests: F1\\); .*/bughunt --fill reproduce --base ${MB}$`))
})
await test('a declined test is open to the other provider by the same rule, where /bughunt is installed for it', async () => {
  const ledger = await declinedHunt(BUG())
  assert.deepEqual(artifacts(ledger), [['F1', 'confirmed', DECLINED]])
  assert.match(awaitingFill(ledger, '/nonexistent', [], () => true)[0], /^HUNT: awaiting reproduce on claude \(reproduce declined by codex; tests: F1\); .*--fill reproduce --base/)
  assert.match(awaitingFill(ledger, '/nonexistent', [], () => false)[0], /^HUNT: reproduce not covered \(reproduce declined by codex; tests: F1\); open to any other provider, and \/bughunt is installed for none here$/)
})
await test('a finding without a test weighs what it always did: above LOW it blocks, whoever its test is left to', async () => {
  for (const ledgerOf of [assignedHunt, declinedHunt]) {
    assert.equal(disposition(await ledgerOf(BUG())).disposition, 'pass')
    assert.deepEqual(disposition(await ledgerOf(BUG({ severity: 'MEDIUM' }))), { disposition: 'changes_requested', because: ['F1'] })
  }
})
await test('only a confirmed finding of this head that nobody tested is open', async () => {
  const ledger = await assignedHunt(BUG()), withF1 = change => ({ ...ledger, findings: [{ ...ledger.findings[0], ...change }] })
  const open = change => ['claude', 'codex'].flatMap(provider => openFindings(withF1(change), provider)).length
  assert.equal(open({}), 1)
  assert.equal(openFindings(ledger, 'codex').length, 0)
  const byClaude = withF1({ reproduction_artifact: { ...DECLINED, declinedBy: 'claude' } })
  assert.deepEqual(['claude', 'codex'].map(provider => openFindings(byClaude, provider).length), [0, 1], 'never the provider that declined it')
  for (const change of [{ verification_status: 'refuted' }, { stale: true }, { head: MB }, { reproduction_artifact: null }, { reproduction_artifact: NO_TEST },
    { reproduction_artifact: { written: false, skipped: true, reason: 'no isolation here' } }, { reproduction_artifact: { written: true, verdict: 'ERROR', declinedBy: 'codex' } },
    { reproduction_artifact: { ...ASSIGNED, assignedTo: 'nobody' } }, { reproduction_artifact: { ...DECLINED, declinedBy: 'nobody' } }]) {
    assert.equal(open(change), 0, JSON.stringify(change))
  }
})
await test('the most severe findings are left, up to the cap the hunt itself would keep to', async () => {
  const { ledger } = await hunt({ logic: [BUG(), OTHER] }, { maxRepros: 1 })
  assert.deepEqual(openFindings(ledger, 'claude').map(f => f.severity), ['HIGH'])
  assert.deepEqual(openFindings(await assignedHunt(BUG(), OTHER), 'claude').length, 2)
})
await test('a lens and the tests left to one provider are one fill', async () => {
  const { ledger, reproducers } = await hunt({ logic: [BUG()] }, { elsewhere: { security: 'claude', ...ON } })
  assert.deepEqual([reproducers, ledger.routing.assigned], [[], { security: 'claude' }])
  assert.match(awaitingFill(ledger, '/nonexistent').join('\n'), /^HUNT: awaiting security,reproduce on claude [^\n]*$/)
})
await test('without the assignment the hunt reproduces its findings itself, as before', async () => {
  for (const elsewhere of [null, { security: 'claude' }]) assert.deepEqual((await hunt({ logic: [BUG()] }, { elsewhere })).reproducers, ['reproduce: F1'])
})
await test('a machine that cannot isolate a test skips reproductions as before, and leaves none', async () => {
  const { ledger, logs } = await hunt({ logic: [BUG()] }, { fn: NO_ISOLATION })
  assert.deepEqual([ledger.findings[0].reproduction_artifact.skipped, openFindings(ledger, 'claude')], [true, []])
  assert.doesNotMatch(logs.join('\n'), /left the tests/)
})
await test('a finding the provider declined before, now assigned to another, says it was assigned', async () => {
  assert.deepEqual(artifacts((await hunt({ logic: [BUG()] }, { declinedReproductions: 'all' })).ledger), [['F1', 'confirmed', ASSIGNED]])
})
await test('a hunt that left a test to another provider is no ordinary full hunt; one that left none is', async () => {
  const full = async options => {
    const { result } = await hunt({ logic: [BUG()] }, options)
    return saveRun(emptyLedger('pr-7'), INTAKE, { ...result, startedAt: AT }, AT).runs[0].full
  }
  assert.deepEqual([await full({}), await full({ elsewhere: null })], [false, true])
  const old = { ...(await assignedHunt(OTHER)).findings[0], head: MB }
  assert.equal(await full({ elsewhere: null, prior: [old] }), true, 'a test left at an earlier commit is not this hunt\'s')
})
await test('a hunt with no lens of its own still leaves the test of a finding it already knew', async () => {
  const known = (await hunt({ logic: [BUG()] }, { elsewhere: null })).ledger.findings
  assert.deepEqual(known[0].reproduction_artifact, { written: false, reason: 'needs a browser' })
  const none = { ...INTAKE, lenses: { routed: [], reasons: {} } }
  for (const options of [{ elsewhere: { logic: 'claude', security: 'claude', ...ON } }, { intake: none }]) {
    assert.deepEqual(artifacts((await hunt({}, { prior: known, ...options })).ledger), [['F1', 'confirmed', ASSIGNED]])
  }
})
await test('a finding left to another provider drops the test an earlier run at this head left', async () => {
  const [first] = (await assignedHunt(BUG())).findings
  const { ledger } = await hunt({}, { prior: [{ ...first, reproduction_artifact: { written: true, verdict: 'ERROR', reason: 'e' }, test_results: [{ kind: 'repro', arm: 'head', sha: HEAD, exit: 2 }] }] })
  assert.deepEqual([ledger.findings[0].reproduction_artifact, ledger.findings[0].test_results], [ASSIGNED, []])
})
await test('a repair hunt cannot leave its tests, and no other step can be assigned', async () => {
  const repair = await hunt({}, { mode: 'fix', fixBranch: 'bughunt/pr-7' })
  assert.deepEqual([repair.result.status, repair.reproducers], ['escalate', []])
  assert.match(repair.result.reason, /only a discover run can leave its tests to another provider/)
  assert.match((await hunt({}, { elsewhere: { repair: 'claude' } })).result.reason, /args.elsewhere/)
})
await test('the setting takes reproduce like a lens, for either provider; a repair hunt writes its own tests and says so', () => {
  assert.deepEqual(lensAssignments({ security: 'claude', ...ON }, 'codex'), { security: 'claude', reproduce: 'claude' })
  assert.deepEqual(lensAssignments({ reproduce: 'codex' }, 'claude'), { reproduce: 'codex' })
  assert.deepEqual(lensAssignments(ON, 'claude'), {})
  assert.throws(() => lensAssignments({ reproduce: 'nobody' }, 'codex'), /bughuntLensProviders\.reproduce must be codex or claude/)
  assert.throws(() => lensAssignments({ repair: 'claude' }, 'codex'), /"repair" is not a lens \(logic, .*\) or "reproduce"/)
  assert.deepEqual(huntAssignments(ON, 'codex', 'fix'),
    { elsewhere: {}, note: 'bughuntLensProviders applies to discover hunts only; this fix hunt runs every lens and writes its own tests on codex' })
})

console.log('== reproductions elsewhere: the fill')
async function fill(owed, { only = ['reproduce'], reproducer = [], runner = [], found = {}, fn = plain, budget, ...args } = {}) {
  const { result, calls } = await run(fn, { hunter: only.filter(l => l !== 'reproduce').map(() => HUNT(found)), skeptic: Array(4).fill(SKEPTIC), reproducer, runner },
    { ...COMMON, stateDir: '/r/f', provider: 'claude', only, ...(owed ? { owed } : {}), ...args }, { allowLeftover: true, ...(budget ? { budget } : {}) })
  return { result, labels: calls.map(c => c.label) }
}
const SAID = (id, verdict) => ({ output: `EVIDENCE ${id}: why\nEVIDENCE: ${verdict} ${id}`, exit_code: 0 })
const byLabel = answers => Array(8).fill((p, { label }) => answers[label.split(': ')[1]])
await test('it tries each finding under the hunt\'s id, with no impact map and no hunter, and its ledger names them', async () => {
  const ledger = await assignedHunt(BUG(), OTHER)
  const { result, labels } = await fill(openFindings(ledger, 'claude'), { reproducer: byLabel({ F1: WROTE, F2: NO_TEST }), runner: [SAID('F1', 'REPRODUCED')] })
  assert.deepEqual([result.status, labels], ['done', ['reproduce: F1', 'reproduce: F2', 'run: F1']])
  assert.deepEqual(result.findings.map(f => [f.finding_id, f.verification_status]), [['F1', 'reproduced'], ['F2', 'confirmed']])
  const saved = saveRun(emptyLedger('pr-7'), INTAKE, result, AT)
  assert.deepEqual([ledgerProblems(saved), saved.fill, saved.runs[0].fill], [[], ...Array(2).fill({ lenses: ['reproduce'], provider: 'claude', owed: ['F1', 'F2'] })])
})
await test('with a lens to hunt as well, its findings are numbered after the hunt\'s, never merged into them, and wait their turn', async () => {
  const owed = openFindings(await assignedHunt(BUG()), 'claude')
  const same = BUG({ severity: 'CRITICAL' }) // the very bug that is owed, reported again and rated higher
  const both = { only: ['security', 'reproduce'], found: { security: [same, OTHER] }, reproducer: byLabel({ F1: NO_TEST, F2: NO_TEST, F3: NO_TEST }) }
  const { result } = await fill(owed, both)
  assert.deepEqual(result.findings.map(f => [f.finding_id, f.severity, f.sources]), [['F1', 'LOW', ['hunter:logic']], ['F2', 'CRITICAL', ['hunter:security']], ['F3', 'HIGH', ['hunter:security']]])
  assert.deepEqual([result.added, result.fill], [['F2', 'F3'], { lenses: ['security', 'reproduce'], provider: 'claude', owed: ['F1'] }])
  const capped = await fill(owed, { ...both, maxRepros: 1, maxHunters: 1 })
  assert.deepEqual(capped.labels.filter(l => l.startsWith('reproduce')), ['reproduce: F1'], 'the hunt\'s finding takes the only slot')
})
await test('a finding of its own that the skeptic calls a duplicate of the hunt\'s never changes the hunt\'s', async () => {
  const owed = openFindings(await assignedHunt(BUG()), 'claude')
  const { result } = await run(plain, { hunter: [HUNT({ security: [OTHER] })], skeptic: [{ ...SKEPTIC, duplicate_of: 'F1' }], reproducer: [NO_TEST, NO_TEST] },
    { ...COMMON, stateDir: '/r/f', provider: 'claude', only: ['security', 'reproduce'], owed }, { allowLeftover: true })
  assert.deepEqual(result.findings.map(f => [f.finding_id, f.verification_status, f.severity, f.sources]), [['F1', 'confirmed', 'LOW', ['hunter:logic']], ['F2', 'confirmed', 'HIGH', ['hunter:security']]])
})
await test('the graph refuses a fill whose step and findings do not match', async () => {
  const owed = openFindings(await assignedHunt(BUG()), 'claude')
  for (const [bad, only] of [[null, ['reproduce']], [[], ['reproduce']], ['F1', ['reproduce']], [owed, ['security']], [[owed[0], owed[0]], ['reproduce']], [[null], ['reproduce']],
    [[{ ...owed[0], head: MB }], ['reproduce']], [[{ ...owed[0], verification_status: 'refuted' }], ['reproduce']]]) {
    const { result, labels } = await fill(bad, { only })
    assert.deepEqual([result.status, labels], ['escalate', []], JSON.stringify(bad))
    assert.match(result.reason, /args.owed must list the confirmed findings a reproduce fill is for/)
  }
})

console.log('== reproductions elsewhere: which result counts')
const FAILS = { kind: 'repro', arm: 'head', sha: HEAD, exit: 1, timedOut: false, marker: true, error: null }
const PASSES = { ...FAILS, exit: 0, marker: false }
const atBase = run => ({ ...run, arm: 'merge-base', sha: MB })
const RUNS = { REPRODUCED: [FAILS, atBase(PASSES)], PREEXISTING: [FAILS, atBase(FAILS)], NOT_REPRODUCED: [PASSES] }
// The copy of the hunt's finding `f` that a fill saves after its recheck gave `verdict`.
const tested = (f, verdict, change = {}) => ({ ...f, verification_status: verdict.toLowerCase(), reproduction_artifact: { ...WROTE, verdict }, test_results: RUNS[verdict],
  history: [...f.history, { field: 'verification_status', from: 'confirmed', to: verdict.toLowerCase(), why: 'evidence' }], ...change })
const read = (ledger, copies, owed = ['F1']) => {
  const saved = { status: 'done', runs: [{ status: 'done' }], target: ledger.target, findings: copies, fill: { owed } }
  const settled = settledByFill(ledger, saved, 'claude'), added = addedByFill(ledger.findings.map(f => settled.get(f.finding_id) ?? f), saved)
  return [[...settled].map(([id, f]) => `${id} ${f.verification_status}`), added.map(f => f.finding_id)]
}
await test('a copy settles the hunt\'s finding when the fill\'s own runs prove its status, and takes only the evidence from it', async () => {
  const ledger = await assignedHunt(BUG({ severity: 'MEDIUM' })), [mine] = ledger.findings
  for (const verdict of Object.keys(RUNS)) assert.deepEqual(read(ledger, [tested(mine, verdict)]), [[`F1 ${verdict.toLowerCase()}`], []])
  assert.deepEqual(read(ledger, [tested(mine, 'PREEXISTING', { verification_status: 'reproduced' })]), [['F1 reproduced'], []], 'the change wrote those lines')
  assert.deepEqual(read(ledger, [tested(mine, 'NOT_REPRODUCED', { evidence_missing: ['src/cart.js:11'] })]), [['F1 not_reproduced'], []], 'a check made while saving is no claim')
  const fixed = { ...ledger, findings: [{ ...mine, fix_status: 'verified', fix_artifact: { commit: HEAD } }] }
  assert.deepEqual(read(fixed, [tested(fixed.findings[0], 'REPRODUCED')]), [['F1 reproduced'], []])
})
await test('a copy whose runs do not prove its status settles nothing, and the hunt\'s finding stands', async () => {
  const ledger = await assignedHunt(BUG({ severity: 'MEDIUM' })), [mine] = ledger.findings
  const elsewhere = 'e'.repeat(40)
  for (const [why, verdict, change] of [
    ['still confirmed', 'REPRODUCED', { verification_status: 'confirmed', reproduction_artifact: NO_TEST, test_results: [] }],
    ['a status no test gives', 'NOT_REPRODUCED', { verification_status: 'refuted' }],
    ['no test written', 'NOT_REPRODUCED', { reproduction_artifact: NO_TEST }],
    ['a verdict that does not give the status', 'REPRODUCED', { verification_status: 'not_reproduced' }],
    ['not reproduced, but the head run failed', 'NOT_REPRODUCED', { test_results: [FAILS] }],
    ['not reproduced, but the head run failed without its marker', 'NOT_REPRODUCED', { test_results: [{ ...FAILS, marker: false }] }],
    ['pre-existing, but the merge-base run passed', 'PREEXISTING', { test_results: RUNS.REPRODUCED }],
    ['pre-existing, but the merge-base never ran', 'PREEXISTING', { test_results: [FAILS] }],
    ['no recheck', 'NOT_REPRODUCED', { test_results: [] }],
    ['a run at another commit', 'NOT_REPRODUCED', { test_results: [{ ...PASSES, sha: elsewhere }] }],
    ['a run of something else', 'NOT_REPRODUCED', { test_results: [{ ...PASSES, kind: 'fix' }] }],
    ['a run that timed out', 'NOT_REPRODUCED', { test_results: [{ ...PASSES, timedOut: true }] }],
    ['a run that failed to start', 'NOT_REPRODUCED', { test_results: [{ ...PASSES, error: 'x' }] }],
  ]) assert.deepEqual(read(ledger, [tested(mine, verdict, change)]), [[], []], why)
})
await test('a copy that makes another claim, or that the fill was not given, settles nothing; the hunt\'s finding stands', async () => {
  const ledger = await assignedHunt(BUG({ severity: 'HIGH' }), OTHER), [one, two] = ledger.findings
  for (const [why, change] of [['another title', { title: 'Another bug' }], ['a lower severity', { severity: 'LOW' }], ['other lines', { line_range: [1, 2] }], ['another commit', { head: MB }],
    ['a second report merged into it', { also_reported_as: ['Another bug (errors)'] }], ['other evidence', { evidence: [...one.evidence, ...OTHER.evidence] }]]) {
    assert.deepEqual(read(ledger, [tested(one, 'NOT_REPRODUCED', change)]), [[], []], why)
  }
  const swapped = [tested(one, 'NOT_REPRODUCED', { finding_id: two.finding_id }), tested(two, 'NOT_REPRODUCED', { finding_id: one.finding_id })]
  assert.deepEqual(read(ledger, swapped, ['F1', 'F2']), [[], []], 'the ids of two findings swapped')
  assert.deepEqual(read(ledger, [tested(one, 'NOT_REPRODUCED')], []), [[], ['F1']], 'an id the fill was not given is a finding of its own')
  assert.deepEqual(read(ledger, []), [[], []], 'a copy that is gone')
})
await test('a re-hunt at the same head that only hears of the bug again keeps the fill\'s answer', async () => {
  const bug = BUG({ severity: 'MEDIUM' }), first = await assignedHunt(bug)
  const again = (await hunt({ logic: [bug], security: [bug] }, { prior: first.findings })).ledger
  assert.notDeepEqual([again.findings[0].sources, again.findings[0].duplicates], [first.findings[0].sources, first.findings[0].duplicates])
  assert.deepEqual(read(again, [tested(first.findings[0], 'NOT_REPRODUCED')]), [['F1 not_reproduced'], []])
  assert.deepEqual(read(again, [tested(first.findings[0], 'REPRODUCED')]), [['F1 reproduced'], []])
})
await test('a bug the fill proved counts on top when a later hunt settled it as less or lost it, and once when that hunt has it too', async () => {
  const ledger = await assignedHunt(BUG({ severity: 'MEDIUM' })), [mine] = ledger.findings
  const later = findings => ({ ...ledger, findings })
  const proved = tested(mine, 'REPRODUCED'), other = { ...OTHER, finding_id: 'F1', history: [], head: HEAD, verification_status: 'confirmed' }
  for (const [why, findings] of [['not reproduced', [tested(mine, 'NOT_REPRODUCED')]], ['refuted', [{ ...mine, verification_status: 'refuted' }]], ['stale', [{ ...mine, stale: true }]], ['lost', []], ['its id now names another bug', [other]]]) {
    assert.deepEqual(read(later(findings), [proved]), [[], ['F1']], why)
  }
  for (const [why, findings] of [['reproduced there', [tested(mine, 'REPRODUCED')]], ['found again from scratch', [other, { ...mine, finding_id: 'F2', history: [], description: 'in other words', reproduction_artifact: null }]]]) {
    assert.deepEqual(read(later(findings), [proved]), [[], []], why)
  }
  for (const copy of [mine, tested(mine, 'NOT_REPRODUCED')]) assert.deepEqual(read(later([]), [copy]), [[], []], 'a copy that proves no bug is no finding of the fill')
})
await test('a coverage row for the tests is refused: the findings themselves say which are open', async () => {
  const ledger = await assignedHunt(BUG())
  assert.match(ledgerProblems({ ...ledger, coverage: [...ledger.coverage, { lens: 'reproduce', status: 'not_covered', assignedTo: 'claude' }] }).join(), /reproduce is no lens/)
})
await test('a ledger and a saved run refuse a malformed fill claim, and a fill that lost a finding it was given', async () => {
  const owed = openFindings(await assignedHunt(BUG()), 'claude')
  const { result } = await fill(owed, { reproducer: [NO_TEST] })
  const save = change => () => saveRun(emptyLedger('pr-7'), INTAKE, { ...result, ...change }, AT)
  assert.doesNotThrow(save({}))
  const claim = change => ({ lenses: ['reproduce'], provider: 'claude', owed: ['F1'], ...change })
  for (const bad of [claim({ owed: undefined }), claim({ owed: 'F1' }), claim({ owed: [] }), claim({ owed: ['F1', 'F1'] }), claim({ owed: [1] }), claim({ owed: ['f1'] }), claim({ lenses: ['security'] })]) {
    assert.throws(save({ fill: bad }), /owed/, JSON.stringify(bad))
    assert.match(ledgerProblems({ ...emptyLedger('pr-7'), fill: bad }).join(), /owed/, JSON.stringify(bad))
  }
  assert.throws(save({ fill: claim({ owed: ['F1', 'F9'] }) }), /the fill lost the findings it was given: F9/)
})
await test('a decline inside a fill is known to a later hunt on that provider, and only there', () => {
  const common = mkdtempSync(join(realpathSync(tmpdir()), 'repro-elsewhere-declined-'))
  try {
    const declined = { status: 'done', head: HEAD, declined: ['reproduce: F1'], fill: { lenses: ['reproduce'], provider: 'claude', owed: ['F1'] } }
    const file = fillLedgerPath(join(common, 'bughunt', 'pr-7'), HEAD, 'claude')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ findings: [{ finding_id: 'F1', head: HEAD }], runs: [declined] }))
    assert.deepEqual(earlierDeclines(common, HEAD, 'claude').reproductions, [{ finding_id: 'F1', head: HEAD }])
    assert.deepEqual([earlierDeclines(common, HEAD, 'codex').reproductions, earlierDeclines(common, MB, 'claude').reproductions], [[], []])
  } finally { rmSync(common, { recursive: true, force: true }) }
})

console.log('== reproductions elsewhere: starting the fill')
const BUGHUNT = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'bughunt'), FINDINGS = join(BUGHUNT, '../../../../core/skills/findings/findings.mjs')
const node = (env, ...argv) => spawnSync(process.execPath, argv, { encoding: 'utf8', env: { ...process.env, ...env } })
function withState(ledger, fn) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'repro-elsewhere-')), dir = join(root, 'bughunt', 'pr-7')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'intake.json'), JSON.stringify(INTAKE))
    writeLedger(join(dir, 'ledger.json'), ledger)
    fn(dir, (env = {}, provider = 'claude') => node(env, join(BUGHUNT, 'intake.mjs'), 'graph-input', dir, '--fill', 'reproduce', '--provider', provider))
  } finally { rmSync(root, { recursive: true, force: true }) }
}
await test('graph-input gives the fill the findings, apart from earlier ones, records the start, and never starts it twice', { skip: ISOLATION_MISSING }, async () => {
  for (const ledger of [await assignedHunt(BUG()), await declinedHunt(BUG())]) withState(ledger, (dir, start) => {
    const r = start()
    assert.equal(r.status, 0, r.stderr)
    const input = JSON.parse(readFileSync(join(dirname(fillLedgerPath(dir, HEAD, 'claude')), 'input.json'), 'utf8'))
    assert.deepEqual([input.only, input.prior, input.owed], [['reproduce'], [], ledger.findings])
    assert.deepEqual(readFillAttempts(dir), [{ head: HEAD, provider: 'claude', lenses: ['reproduce'] }])
    rmSync(join(dir, 'fills'), { recursive: true })
    assert.match(start().stderr, /reproduce was already started on claude by a fill at this head/)
    assert.match(awaitingFill(ledger, dir, readFillAttempts(dir))[0], /reproduce already started on claude by a fill at this head and is not offered again/)
  })
})
await test('a fill that cannot count is refused before it is recorded: the provider that declined, nothing open, or a machine that cannot isolate a test', async () => {
  const settled = await declinedHunt(BUG())
  for (const [why, ledger, args, says] of [
    ['the provider that declined it', settled, [{}, 'codex'], /no lens is open to codex/],
    ['a finding settled since', { ...settled, findings: [{ ...settled.findings[0], verification_status: 'refuted' }] }, [], /no lens is open to claude/],
    ['no isolation', settled, [{ PATH: '/nonexistent' }], /it cannot run tests here: Required non-root execution isolation is unavailable/],
  ]) withState(ledger, (dir, start) => {
    const r = start(...args)
    assert.equal(r.status, 1, why)
    // Where no test can run at all (macOS), that is the first reason for every one of them.
    assert.match(r.stderr, ISOLATION_MISSING ? /it cannot run tests here/ : says, why)
    assert.deepEqual([readFillAttempts(dir), existsSync(join(dir, 'fills'))], [[], false], why)
  })
})
await test('a fill saved for the lenses alone still counts for them, and the hunt says that the tests stay open', async () => {
  const { ledger } = await hunt({ logic: [BUG()] }, { elsewhere: { security: 'claude', ...ON } })
  withState(ledger, dir => {
    const saved = saveRun(emptyLedger('pr-7'), INTAKE, { status: 'done', findings: [], coverage: [{ lens: 'security', status: 'covered', provider: 'claude', areas: 1, note: '' }], fill: { lenses: ['security'], provider: 'claude' } }, AT)
    writeLedger(fillLedgerPath(dir, HEAD, 'claude'), saved)
    assert.match(awaitingFill(ledger, dir)[0], /^HUNT: F1 without a test: the fill on claude at this head .* took security only, and there is one fill per head; review-status reads what it took$/)
    // A re-hunt at this head leaves one more finding than the fill was given.
    const both = { ...ledger, findings: [...ledger.findings, { ...ledger.findings[0], finding_id: 'F2' }] }
    const owed = saveRun(emptyLedger('pr-7'), INTAKE, { status: 'done', findings: ledger.findings, coverage: saved.coverage, fill: { lenses: ['security', 'reproduce'], provider: 'claude', owed: ['F1'] } }, AT)
    writeLedger(fillLedgerPath(dir, HEAD, 'claude'), owed)
    assert.match(awaitingFill(both, dir)[0], /^HUNT: F2 without a test: the fill on claude at this head .* took security,F1 only/)
    assert.match(awaitingFill(ledger, dir)[0], /^HUNT: security,reproduce on claude: its fill is saved/)
    assert.match(awaitingFill({ ...ledger, findings: [] }, dir)[0], /^HUNT: security on claude: its fill is saved/)
  })
  const security = { lenses: ['security'], provider: 'claude' }
  assert.match(fillableProblem(ledger, INTAKE, security, '/nonexistent'), /a fill takes every lens open to claude at once: security,reproduce/)
  assert.equal(fillableProblem(ledger, INTAKE, security, '/nonexistent', [], 'no isolation'), null, 'a machine that cannot run a test still takes the lens')
})

console.log('== reproductions elsewhere: from the hunt to the review, with real test runs')
await test('the hunt leaves a real bug, a test in the fill proves it or does not, and review status follows the test', { skip: ISOLATION_MISSING }, async () => {
  const left = { assigned: { elsewhere: ON }, declined: { declinedReproductions: 'all' } }
  for (const [how, severity, expected, verdict, before, after] of [
    ['assigned', 'MEDIUM', "'12'", 'reproduced', 'changes_requested', 'changes_requested'], ['declined', 'LOW', "'12'", 'reproduced', 'pass', 'pass'],
    ['declined', 'MEDIUM', '3', 'not_reproduced', 'changes_requested', 'pass'], ['assigned', 'HIGH', '3', 'not_reproduced', 'changes_requested', 'manual_review'],
    ['declined', 'MEDIUM', null, 'confirmed', 'changes_requested', 'changes_requested'],
  ]) {
    const repo = mkdtempSync(join(realpathSync(tmpdir()), 'repro-elsewhere-e2e-'))
    const git = (...argv) => { const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
    try {
      git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => a + b\n'); git('add', '.'); git('commit', '-qm', 'base')
      git('switch', '-qc', 'feat'); writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b)\n'); git('add', '.'); git('commit', '-qm', 'feat')
      const tool = (file, ...argv) => { const r = node({}, file, ...argv); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout }
      const dir = dirname(tool(join(BUGHUNT, 'intake.mjs'), repo, '--base', 'main').split('\n')[0]), tree = join(dir, 'tree')
      const status = () => reviewStatus(repo, git('rev-parse', 'HEAD'), { base: 'main' })
      // One graph run in state dir `at`, saved the way SKILL.md saves it.
      const leg = async (at, script) => {
        const input = JSON.parse(readFileSync(join(at, 'input.json'), 'utf8'))
        const { result } = await run(plain, script, { ...input, repo, tree, configDir: '/c', stateDir: at, mode: 'discover', ...(input.only ? {} : { provider: 'codex', ...left[how] }) }, { allowLeftover: true })
        assert.equal(result.status, 'done', result.reason)
        writeFileSync(join(at, 'result.json'), JSON.stringify(result))
        tool(FINDINGS, 'save', join(at, 'ledger.json'), join(at, 'intake.json'), join(at, 'result.json'), '--repo', tree)
      }
      tool(join(BUGHUNT, 'intake.mjs'), 'graph-input', dir)
      const bug = BUG({ file_path: 'index.mjs', line_range: [1, 1], severity, title: 'add no longer joins text', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a) + Number(b)' }] })
      await leg(dir, { 'impact-mapper': [IMPACT], hunter: Array(6).fill((p, { label }) => HUNT({ logic: [bug] })(p, { label })), skeptic: [SKEPTIC] })
      assert.deepEqual([status().disposition, status().open], [before, ['F1']], `${how} ${severity} before the fill`)
      const at = /^FILL STATE: (.+)$/m.exec(tool(join(BUGHUNT, 'intake.mjs'), 'graph-input', dir, '--fill', 'reproduce', '--provider', 'claude'))[1]
      await leg(at, {
        reproducer: [() => {
          if (!expected) return NO_TEST
          mkdirSync(join(at, 'repro/F1/files'), { recursive: true })
          writeFileSync(join(at, 'repro/F1/repro.json'), JSON.stringify({ test_file: 'add.test.mjs' }))
          writeFileSync(join(at, 'repro/F1/files/add.test.mjs'), `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from './index.mjs'\ntest('t', () => assert.equal(add('1', '2'), ${expected}, '${markerFor('F1')}'))\n`)
          return { ...WROTE, test_file: 'add.test.mjs' }
        }],
        runner: !expected ? [] : [() => ({ output: node({}, join(BUGHUNT, 'evidence.mjs'), 'repro', at, 'F1').stdout, exit_code: 0 })],
      })
      assert.equal(status().disposition, before, 'saved but not rechecked: nothing is settled yet')
      tool(join(BUGHUNT, 'evidence.mjs'), 'recheck', at)
      // The same proven ledger settles nothing while its run is unfinished or was made against another merge-base.
      const proven = readLedger(join(at, 'ledger.json'))
      for (const change of [{ status: 'escalate' }, { target: { ...proven.target, mergeBase: git('rev-parse', 'HEAD') } }]) {
        writeLedger(join(at, 'ledger.json'), { ...proven, ...change })
        assert.equal(status().disposition, before, JSON.stringify(change))
      }
      writeLedger(join(at, 'ledger.json'), proven)
      assert.equal(readLedger(join(at, 'ledger.json')).findings[0].verification_status, verdict)
      assert.equal(status().disposition, after, `${how} ${severity} ${verdict}`)
      assert.ok(!(status().open ?? []).includes('claude:F1'), 'the hunt\'s finding is never counted twice')
    } finally { rmSync(repo, { recursive: true, force: true }) }
  }
})
