// HF-03 frozen acceptance: a hunter's not_covered area that names the
// acceptance file no longer makes its lens partial, the ledger carries the
// flips, and the disposition reads their verdicts
// (spec/contracts/harness-fixes-hf-03.md). The workflow is driven with scripted
// agents (scripts/workflow-harness.mjs); findings.mjs is called directly and
// through its CLI. Nothing here is platform-specific.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { load, run } from '../../scripts/workflow-harness.mjs'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const FINDINGS = join(ROOT, 'core/skills/findings/findings.mjs')
const findings = () => import(pathToFileURL(FINDINGS).href)
const { fn } = load(join(ROOT, 'graphs/hunt/workflows/bughunt-flow.js'))
const TMP = realpathSync(tmpdir())

// ---------- workflow fixtures (copied from graphs/hunt/tests/bughunt-flow.test.mjs) ----------
const HEAD = 'c'.repeat(40)
const MB = 'd'.repeat(40)
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const FILE = 'features-x.json'
const ACCEPTANCE = { file: FILE, flips: [{ id: 'HF-A', test: 'acceptance/hf-a.test.mjs' }] }
// INTAKE() carries ACCEPTANCE; INTAKE(x) carries x, undefined included.
const INTAKE = (...given) => ({
  version: 1,
  key: 'pr-7',
  target: { label: 'PR #7: autobuild', title: 'autobuild', head: HEAD, mergeBase: MB, base: 'origin/main' },
  files: [
    { path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] },
    { path: FILE, status: 'M', added: 1, deleted: 1, isTest: false, isCode: true, hunks: [[12, 12]] },
  ],
  lenses: { routed: ['logic', 'regression'], reasons: { logic: 'always', regression: 'always' } },
  signals: {},
  untrusted: { description: '' },
  acceptance: given.length ? given[0] : ACCEPTANCE,
})
const ARGS = intake => ({ repo: '/tmp/repo', tree: '/tmp/repo/.git/bughunt/pr-7/tree', configDir: '/home/u/.claude', stateDir: '/tmp/repo/.git/bughunt/pr-7', mode: 'discover', intake, prior: [] })
const IMPACT = () => ({
  summary: 'total() changed', changes: [], callers: [], contracts: [], tests: [], protections: [],
  lenses: ['logic', 'contract', 'concurrency', 'security', 'errors', 'regression'].map(lens => ({ lens, relevant: false, why: `why ${lens}`, focus: [] })),
})
const CLEAN = { area: 'src/cart.js total()', status: 'clean', note: '' }
const HUNT = (lens, coverage) => ({ lens_token: TOKENS[lens], coverage, findings: [] })
// One response per lens, chosen by the call's label; logic always succeeds,
// so every case has at least one hunter that returned.
async function hunt(intake, regressionCoverage) {
  const byLens = { logic: HUNT('logic', [CLEAN]), regression: HUNT('regression', regressionCoverage) }
  const prompts = {}
  const hunter = Object.keys(byLens).map(() => (prompt, opts) => {
    const lens = opts.label.replace(/^hunt: /, '')
    prompts[lens] = prompt
    return byLens[lens]
  })
  const { result } = await run(fn, { 'impact-mapper': [IMPACT()], hunter }, ARGS(intake), { allowLeftover: true })
  assert.equal(result.status, 'done', result.reason)
  return { result, prompts, regression: result.coverage.find(c => c.lens === 'regression') }
}
const NOT_RUN = area => ({ area, status: 'not_covered', note: 'I did not run the acceptance tests, as instructed' })

// ---------- ledger fixtures ----------
const ledgerWith = (extra = {}) => ({ version: 1, key: 'pr-7', target: INTAKE().target, findings: [], coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1 }], routing: null, status: 'done', reason: 'r', runs: [], ...extra })
const entry = (id, verdict, reason = null) => ({ id, test: `acceptance/${id.toLowerCase()}.test.mjs`, verdict, reason })
const CAND = { file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'HIGH', confidence: 85, title: 'Discount applied twice', description: 'd', failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'src/cart.js', line: 11, quote: 'x' }], source_agent: 'hunter:logic' }

// ===================== workflow: the lens coverage =====================
test('a not_covered area naming the acceptance file does not make the lens partial; it is recorded as settled', async () => {
  const { regression } = await hunt(INTAKE(), [CLEAN, NOT_RUN(`${FILE} passes flags`)])
  assert.equal(regression.status, 'covered')
  assert.equal(regression.settled, 1)
  assert.match(regression.note, /1 area\(s\) settled by acceptance runs/)
})
test('the file may appear anywhere in the area, delimited by non-path characters (backticks, a colon, a sentence end)', async () => {
  for (const area of [`\`${FILE}\`: passes flips`, `flags in ${FILE}.`, `${FILE}`, `passes flags (${FILE})`]) {
    const { regression } = await hunt(INTAKE(), [CLEAN, NOT_RUN(area)])
    assert.equal(regression.status, 'covered', area)
    assert.equal(regression.settled, 1, area)
  }
})
test('a settled area next to another not_covered area: still partial, and both counts are recorded', async () => {
  const { regression } = await hunt(INTAKE(), [CLEAN, NOT_RUN(`${FILE} passes flags`), NOT_RUN('src/cart.js retry path')])
  assert.equal(regression.status, 'partial')
  assert.equal(regression.settled, 1)
  assert.match(regression.note, /1 area\(s\) not examined/)
  assert.match(regression.note, /1 area\(s\) settled by acceptance runs/)
})
test('the hunter prompt says the acceptance file\'s flips are checked by acceptance runs', async () => {
  const { prompts } = await hunt(INTAKE(), [CLEAN])
  for (const lens of ['logic', 'regression']) {
    const line = prompts[lens].split('\n').find(l => l.includes('checked by acceptance runs'))
    assert.ok(line, `${lens}: no line says "checked by acceptance runs"`)
    assert.ok(line.includes(FILE), `${lens}: the line must name ${FILE}: ${line}`)
  }
})

// Regression guards: these hold on the code before HF-03 and must keep holding.
test('guard: without intake.acceptance the same area still makes the lens partial', async () => {
  for (const acceptance of [null, undefined, { file: '', flips: [] }, { file: 7, flips: [] }]) {
    const { regression, prompts } = await hunt(INTAKE(acceptance), [CLEAN, NOT_RUN(`${FILE} passes flags`)])
    assert.equal(regression.status, 'partial', JSON.stringify(acceptance))
    assert.equal(Object.hasOwn(regression, 'settled'), false)
    assert.ok(!prompts.regression.includes('checked by acceptance runs'), 'no acceptance sentence without acceptance')
  }
})
test('guard: any other not_covered area still makes the lens partial, lookalike paths included', async () => {
  for (const area of ['src/cart.js retry path', `old-${FILE} passes`, `${FILE}.bak passes`, `docs/${FILE} passes`, `${FILE}l passes`, FILE.toUpperCase()]) {
    const { regression } = await hunt(INTAKE(), [CLEAN, NOT_RUN(area)])
    assert.equal(regression.status, 'partial', area)
    assert.equal(Object.hasOwn(regression, 'settled'), false, area)
  }
})
test('guard: an area naming the file that the hunter did cover changes nothing (no settled key)', async () => {
  const { regression } = await hunt(INTAKE(), [CLEAN, { area: `${FILE} passes flags`, status: 'clean', note: '' }])
  assert.equal(regression.status, 'covered')
  assert.equal(Object.hasOwn(regression, 'settled'), false)
})

// ===================== findings.mjs: saveRun =====================
test('saveRun on a finished run copies the flips into ledger.acceptance with null verdicts, resetting any earlier verdicts', async () => {
  const { saveRun, emptyLedger } = await findings()
  const before = { ...emptyLedger('pr-7'), acceptance: [entry('HF-A', 'PASS', 'old run')] }
  const intake = INTAKE({ file: FILE, flips: [{ id: 'HF-A', test: 'acceptance/hf-a.test.mjs' }, { id: 'HF-B', test: 'acceptance/hf-b.test.mjs' }] })
  const next = saveRun(before, intake, { status: 'done', findings: [], coverage: [] }, 't1')
  assert.deepEqual(next.acceptance, [entry('HF-A', null), entry('HF-B', null)])
})
test('saveRun on a finished run without intake.acceptance leaves no acceptance behind', async () => {
  const { saveRun, emptyLedger } = await findings()
  const before = { ...emptyLedger('pr-7'), acceptance: [entry('HF-A', 'PASS', 'old run')] }
  const next = saveRun(before, INTAKE(null), { status: 'done', findings: [], coverage: [] }, 't1')
  assert.ok(next.acceptance === null || next.acceptance === undefined, JSON.stringify(next.acceptance))
})
test('guard: saveRun on a stopped run keeps the earlier acceptance as it was', async () => {
  const { saveRun, emptyLedger } = await findings()
  const before = { ...emptyLedger('pr-7'), acceptance: [entry('HF-A', 'FAIL', 'r')] }
  const next = saveRun(before, INTAKE(), { status: 'escalate', reason: 'stopped', findings: [] }, 't1')
  assert.deepEqual(next.acceptance, [entry('HF-A', 'FAIL', 'r')])
})

// ===================== findings.mjs: validation =====================
test('guard: ledgerProblems accepts a ledger without acceptance, with null, an empty list, and well-formed entries', async () => {
  const { ledgerProblems } = await findings()
  for (const acceptance of [undefined, null, [], [entry('HF-A', null)], [entry('HF-A', 'PASS', 'ok'), entry('HF-B', 'FAIL', 'exit 1'), entry('HF-C', 'ERROR', 'boom')]]) {
    const l = ledgerWith(acceptance === undefined ? {} : { acceptance })
    assert.deepEqual(ledgerProblems(l), [], JSON.stringify(acceptance))
  }
})
test('ledgerProblems rejects a malformed acceptance with a problem that starts with "acceptance"', async () => {
  const { ledgerProblems } = await findings()
  const bad = [
    { acceptance: { id: 'HF-A' } },
    { acceptance: 'HF-A' },
    { acceptance: [null] },
    { acceptance: [{ ...entry('HF-A', null), id: '' }] },
    { acceptance: [{ ...entry('HF-A', null), id: 5 }] },
    { acceptance: [{ ...entry('HF-A', null), test: '' }] },
    { acceptance: [{ ...entry('HF-A', null), verdict: 'MAYBE' }] },
    { acceptance: [{ ...entry('HF-A', null), verdict: 'pass' }] },
    { acceptance: [{ ...entry('HF-A', 'FAIL'), reason: 5 }] },
    { acceptance: [entry('HF-A', null), entry('HF-A', 'PASS', 'dup')] },
  ]
  for (const extra of bad) {
    const p = ledgerProblems(ledgerWith(extra))
    assert.ok(p.some(x => x.startsWith('acceptance')), `${JSON.stringify(extra)} -> ${JSON.stringify(p)}`)
  }
})
test('writeLedger refuses a malformed acceptance and round-trips a sound one', async () => {
  const { writeLedger, readLedger } = await findings()
  const dir = mkdtempSync(join(TMP, 'hf03-'))
  try {
    assert.throws(() => writeLedger(join(dir, 'bad.json'), ledgerWith({ acceptance: [{ ...entry('HF-A', null), verdict: 'MAYBE' }] })), /acceptance/)
    const good = ledgerWith({ acceptance: [entry('HF-A', 'ERROR', 'Required non-root execution isolation is unavailable')] })
    writeLedger(join(dir, 'good.json'), good)
    assert.deepEqual(readLedger(join(dir, 'good.json'), 'pr-7').acceptance, good.acceptance)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ===================== findings.mjs: disposition =====================
test('disposition: a failing acceptance test requests changes, with the exact reason', async () => {
  const { disposition } = await findings()
  assert.deepEqual(disposition(ledgerWith({ acceptance: [entry('HF-A', 'FAIL', 'the acceptance test fails at the head (exit 1)')] })),
    { disposition: 'changes_requested', because: ['HF-A acceptance test fails at the head'] })
})
test('disposition: ERROR is manual review "<id> acceptance not run: <reason>"', async () => {
  const { disposition } = await findings()
  assert.deepEqual(disposition(ledgerWith({ acceptance: [entry('HF-A', 'ERROR', 'Required non-root execution isolation is unavailable')] })),
    { disposition: 'manual_review', because: ['HF-A acceptance not run: Required non-root execution isolation is unavailable'] })
  assert.deepEqual(disposition(ledgerWith({ acceptance: [entry('HF-A', 'ERROR', null)] })),
    { disposition: 'manual_review', because: ['HF-A acceptance not run: no reason was recorded'] })
})
test('disposition: a verdict never recorded (null) is manual review with the pinned wording', async () => {
  const { disposition } = await findings()
  assert.deepEqual(disposition(ledgerWith({ acceptance: [entry('HF-A', null)] })),
    { disposition: 'manual_review', because: ['HF-A acceptance not run: no run was recorded'] })
})
test('disposition: FAIL outranks ERROR and null, and follows any actionable finding id', async () => {
  const { disposition, mergeFindings } = await findings()
  const mixed = [entry('HF-A', 'ERROR', 'boom'), entry('HF-B', 'FAIL', 'exit 1'), entry('HF-C', null), entry('HF-D', 'FAIL', 'exit 2')]
  assert.deepEqual(disposition(ledgerWith({ acceptance: mixed })),
    { disposition: 'changes_requested', because: ['HF-B acceptance test fails at the head', 'HF-D acceptance test fails at the head'] })
  const f1 = { ...mergeFindings([], [CAND], HEAD).findings[0], verification_status: 'reproduced' }
  assert.deepEqual(disposition(ledgerWith({ findings: [f1], acceptance: [entry('HF-B', 'FAIL', 'exit 1')] })),
    { disposition: 'changes_requested', because: ['F1', 'HF-B acceptance test fails at the head'] })
})
test('disposition: manual-review reasons list uncovered lenses before acceptance reasons', async () => {
  const { disposition } = await findings()
  assert.deepEqual(disposition(ledgerWith({ coverage: [{ lens: 'logic', status: 'partial', note: '', areas: 1 }], acceptance: [entry('HF-A', 'ERROR', 'boom')] })),
    { disposition: 'manual_review', because: ['logic partly covered', 'HF-A acceptance not run: boom'] })
})
test('guard: every verdict PASS leaves pass reachable; a stopped run is still manual review first', async () => {
  const { disposition } = await findings()
  assert.deepEqual(disposition(ledgerWith({ acceptance: [entry('HF-A', 'PASS', 'ok'), entry('HF-B', 'PASS', 'ok')] })), { disposition: 'pass', because: [] })
  assert.deepEqual(disposition(ledgerWith({ status: 'escalate', reason: 'hunter failed', acceptance: [entry('HF-A', 'FAIL', 'exit 1')] })),
    { disposition: 'manual_review', because: ['the last run stopped: hunter failed'] })
})

// ===================== end to end: workflow -> save -> disposition =====================
test('the autobuild flip chain: settled coverage + saved flips gives manual review until a PASS verdict, then pass', async () => {
  const { saveRun, emptyLedger, disposition } = await findings()
  const intake = INTAKE()
  const { result } = await hunt(intake, [CLEAN, NOT_RUN(`${FILE} passes flags`)])
  const saved = saveRun(emptyLedger('pr-7'), intake, result, 't1')
  assert.deepEqual(disposition(saved), { disposition: 'manual_review', because: ['HF-A acceptance not run: no run was recorded'] })
  saved.acceptance[0].verdict = 'PASS'
  saved.acceptance[0].reason = 'the acceptance test passes at the head'
  assert.deepEqual(disposition(saved), { disposition: 'pass', because: [] })
})
test('findings.mjs save (CLI) writes ledger.acceptance from the intake and reports the disposition', async () => {
  const dir = mkdtempSync(join(TMP, 'hf03-cli-'))
  try {
    writeFileSync(join(dir, 'intake.json'), JSON.stringify(INTAKE()))
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ status: 'done', mode: 'discover', findings: [], coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1 }] }))
    const r = spawnSync(process.execPath, [FINDINGS, 'save', join(dir, 'ledger.json'), join(dir, 'intake.json'), join(dir, 'result.json')], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /FINDINGS: SAVED 0 finding\(s\), disposition manual_review/)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8')).acceptance, [entry('HF-A', null)])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
