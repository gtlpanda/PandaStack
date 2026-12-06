// HF-01 acceptance: a /bughunt run whose agents all failed ends `escalate`,
// never `done`, and the review gate never counts it as a hunt.
// Contract: spec/contracts/harness-fixes-hf-01.md. Frozen: do not edit to make it pass.
//
// The workflow runs under scripts/workflow-harness.mjs (scripted agents; a raw
// `{ throws: msg }` queue entry makes agent() throw, as an unknown agent type does).
// The gate cases run the real saveRun, writeLedger and reviewStatus on a temp git repo.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { load, run, REPO } from '../../scripts/workflow-harness.mjs'
import { emptyLedger, saveRun, writeLedger, readLedger, disposition } from '../../core/skills/findings/findings.mjs'
import { reviewStatus } from '../../graphs/hunt/skills/bughunt/review-status.mjs'

const WF = join(REPO, 'graphs', 'hunt', 'workflows', 'bughunt-flow.js')
const { fn, src } = load(WF)

// ---------- pinned strings (contract: "Exact strings") ----------
const INSTALL_HINT = ' (run install.sh; the agent types load in a new session)'
const NOTHING_HUNTED = 'intake routed no lens, so nothing was hunted'
const hintFor = msg => (msg.includes('not found') ? INSTALL_HINT : '')
const E1_FAILED = (lenses, msg) => `hunter failed for every lens (${lenses.join(', ')}): ${msg}${hintFor(msg)}`
const E1_NO_RESULT = lenses => `hunter returned no result for every lens (${lenses.join(', ')})`
const E2_FAILED = msg => `impact-mapper failed: ${msg}${hintFor(msg)}; ${NOTHING_HUNTED}`
const E2_NO_RESULT = `impact-mapper returned no result; ${NOTHING_HUNTED}`

// The error text a real run recorded when the agent types were not installed.
const IMPACT_NOT_FOUND = "agent({agentType}): agent type 'impact-mapper' not found. Available agents: claude, Explore, general-purpose, Plan"
const HUNTER_NOT_FOUND = "agent({agentType}): agent type 'hunter' not found. Available agents: claude, Explore, general-purpose, Plan"

// ---------- fixtures (copied from graphs/hunt/tests/bughunt-flow.test.mjs) ----------
const HEAD = 'c'.repeat(40)
const MB = 'd'.repeat(40)
const LENSES3 = ['logic', 'regression', 'security']
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const INTAKE = (routed = LENSES3, target = {}) => ({
  key: 'pr-7',
  target: { label: 'PR #7: cart', title: 'cart', head: HEAD, mergeBase: MB, base: 'origin/main', ...target },
  files: [{ path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }],
  lenses: { routed, reasons: Object.fromEntries(routed.map(l => [l, 'signal'])) },
  signals: {},
  untrusted: { description: 'inert' },
})
const ARGS = (extra = {}) => ({ repo: '/tmp/repo', tree: '/tmp/repo/.git/bughunt/pr-7/tree', configDir: '/home/u/.claude', stateDir: '/tmp/repo/.git/bughunt/pr-7', mode: 'discover', intake: INTAKE(), prior: [], ...extra })
const IMPACT = (relevant = []) => ({
  summary: 'total() changed', changes: [], callers: [], contracts: [], tests: [],
  protections: [{ at: 'src/cart.js:10', rule: 'total is never negative' }],
  lenses: ['logic', 'contract', 'concurrency', 'security', 'errors', 'regression'].map(lens => ({ lens, relevant: relevant.includes(lens), why: `why ${lens}`, focus: [] })),
})
const CAND = (extra = {}) => ({
  file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'HIGH', confidence: 85,
  title: 'Discount applied twice for one item', description: 'd',
  failure_scenario: { trigger: 'one item', path: 'src/cart.js:10', observable: 'negative total' },
  expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount' }], ...extra,
})
const HUNT = (lens, findings = [], extra = {}) => ({ lens_token: TOKENS[lens], coverage: [{ area: 'total()', status: findings.length ? 'finding' : 'clean', note: '' }], findings, ...extra })
const SKEP = (verdict, refute_confidence = 0) => ({ verdict, refute_confidence, reason: `skeptic says ${verdict}`, execution_path: '', introduced_by_change: 'yes', severity: 'HIGH', duplicate_of: '' })
// A hunter response that answers for whichever lens its call's label names.
const byLabel = answers => (p, opts) => answers[opts.label.replace(/^hunt: /, '')]
const types = calls => calls.map(c => c.agentType)
const VERIFY_ROLES = ['skeptic', 'advisor', 'reproducer', 'runner', 'repairer', 'fix-verifier']
// The first hunt error the run recorded, read from the result (contract: "first recorded error").
const firstHuntError = result => {
  const e = result.history.find(h => h && h.node === 'hunt' && typeof h.error === 'string')
  assert.ok(e, 'the result records the hunter error in history')
  return e.error
}
function assertArrays(result) {
  for (const k of ['findings', 'added', 'merged', 'dropped', 'coverage', 'history']) assert.ok(Array.isArray(result[k]), `result.${k} must stay an array`)
}

// ---------- E1: every routed hunter failed ----------
test('E1: impact and every hunter fail with the real "not found" error: escalate, quoting the hunter error, with the install hint', async () => {
  const { result, calls } = await run(fn, {
    'impact-mapper': [{ throws: IMPACT_NOT_FOUND }],
    hunter: [{ throws: HUNTER_NOT_FOUND }, { throws: HUNTER_NOT_FOUND }, { throws: HUNTER_NOT_FOUND }],
  }, ARGS())
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E1_FAILED(LENSES3, HUNTER_NOT_FOUND))
  assert.ok(result.reason.endsWith(INSTALL_HINT))
  assert.ok(!result.reason.includes("'impact-mapper'"), 'E1 quotes the hunter error, not the impact error')
  assert.deepEqual(types(calls), ['impact-mapper', 'hunter', 'hunter', 'hunter'])
  assert.deepEqual(result.findings, [])
  assert.deepEqual(result.added, [])
  assertArrays(result)
})

test('E1: impact succeeds and every hunter throws: escalate with the first recorded hunter error, no hint', async () => {
  const { result, calls } = await run(fn, {
    'impact-mapper': [IMPACT()],
    hunter: [{ throws: 'hunter down: overloaded 1' }, { throws: 'hunter down: overloaded 2' }, { throws: 'hunter down: overloaded 3' }],
  }, ARGS())
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  const first = firstHuntError(result)
  assert.match(first, /^hunter down: overloaded [123]$/)
  assert.equal(result.reason, E1_FAILED(LENSES3, first))
  assert.ok(!result.reason.includes(INSTALL_HINT))
  assert.deepEqual(types(calls), ['impact-mapper', 'hunter', 'hunter', 'hunter'])
  assertArrays(result)
})

test('E1: every hunter returns null (no error recorded): escalate with "hunter returned no result for every lens"', async () => {
  const { result, calls } = await run(fn, { 'impact-mapper': [IMPACT()], hunter: [null, null, null] }, ARGS())
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E1_NO_RESULT(LENSES3))
  assert.deepEqual(types(calls), ['impact-mapper', 'hunter', 'hunter', 'hunter'])
  assertArrays(result)
})

test('E1: some hunters throw and the rest return null: the "failed" form, quoting the recorded error', async () => {
  const { result } = await run(fn, { 'impact-mapper': [IMPACT()], hunter: [null, { throws: 'hunter crashed' }, null] }, ARGS())
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E1_FAILED(LENSES3, 'hunter crashed'))
})

test('E1: a single routed lens whose hunter fails is "every lens"', async () => {
  const { result } = await run(fn, { 'impact-mapper': [IMPACT()], hunter: [{ throws: HUNTER_NOT_FOUND }] }, ARGS({ intake: INTAKE(['logic']) }))
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E1_FAILED(['logic'], HUNTER_NOT_FOUND))
})

test('E1: the lens list is the dispatched lenses in routing order, including one the impact map added', async () => {
  const { result } = await run(fn, { 'impact-mapper': [IMPACT(['concurrency'])], hunter: [null, null, null, null] }, ARGS())
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.deepEqual(result.routing.lenses, ['logic', 'regression', 'security', 'concurrency'])
  assert.equal(result.reason, E1_NO_RESULT(['logic', 'regression', 'security', 'concurrency']))
})

test('E1: with a contested earlier finding, no skeptic, referee, reproducer or runner runs, and the earlier findings come back untouched', async () => {
  // An earlier run leaves F1 contested: the skeptic is unsure and the referee fails.
  const first = await run(fn, {
    'impact-mapper': [IMPACT()],
    hunter: [byLabel({ logic: HUNT('logic', [CAND()]), regression: HUNT('regression'), security: HUNT('security') }), byLabel({ logic: HUNT('logic', [CAND()]), regression: HUNT('regression'), security: HUNT('security') }), byLabel({ logic: HUNT('logic', [CAND()]), regression: HUNT('regression'), security: HUNT('security') })],
    skeptic: [SKEP('uncertain')],
    advisor: [{ throws: 'overloaded' }],
  }, ARGS())
  assert.equal(first.result.status, 'done')
  const prior = first.result.findings
  assert.equal(prior.find(f => f.finding_id === 'F1').verification_status, 'contested', 'fixture: F1 left contested')
  const before = JSON.parse(JSON.stringify(prior))
  // This run: every hunter fails. Verification roles are scripted so that calling them
  // shows up as a wrong status or call list, not as an unexpected-call error.
  const { result, calls } = await run(fn, {
    'impact-mapper': [IMPACT()],
    hunter: [{ throws: HUNTER_NOT_FOUND }, { throws: HUNTER_NOT_FOUND }, { throws: HUNTER_NOT_FOUND }],
    skeptic: [SKEP('refuted', 90)],
    advisor: [p => ({ verdicts: [{ finding_id: 'F1', real: false, introduced_by_change: true, severity: 'HIGH', reason: 'r' }] })],
    reproducer: [{ written: false, test_file: '', how_it_fails: '', reason: 'r' }],
  }, ARGS({ prior }), { allowLeftover: true })
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E1_FAILED(LENSES3, HUNTER_NOT_FOUND))
  for (const role of VERIFY_ROLES) assert.ok(!types(calls).includes(role), `${role} must not run after every hunter failed`)
  assert.deepEqual(result.findings, before, 'the earlier findings are handed back untouched')
  assert.deepEqual(result.added, [])
})

test('E1 applies in fix mode too: nothing is verified or repaired', async () => {
  const { result, calls } = await run(fn, {
    'impact-mapper': [IMPACT()],
    hunter: [{ throws: 'x' }, { throws: 'x' }, { throws: 'x' }],
  }, ARGS({ mode: 'fix', fixBranch: 'bughunt/pr-7' }), { allowLeftover: true })
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E1_FAILED(LENSES3, 'x'))
  for (const role of VERIFY_ROLES) assert.ok(!types(calls).includes(role), role)
})

// ---------- E2: impact failed and intake routed no lens ----------
test('E2: impact throws and intake routed no lens: escalate, nothing was hunted', async () => {
  const { result, calls } = await run(fn, { 'impact-mapper': [{ throws: 'boom' }] }, ARGS({ intake: INTAKE([]) }))
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E2_FAILED('boom'))
  assert.equal(result.reason, `impact-mapper failed: boom; ${NOTHING_HUNTED}`)
  assert.deepEqual(types(calls), ['impact-mapper'])
  assert.deepEqual(result.findings, [])
  assert.deepEqual(result.added, [])
  assertArrays(result)
})

test('E2: the real "not found" impact error gets the install hint before the clause', async () => {
  const { result } = await run(fn, { 'impact-mapper': [{ throws: IMPACT_NOT_FOUND }] }, ARGS({ intake: INTAKE([]) }))
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, `impact-mapper failed: ${IMPACT_NOT_FOUND}${INSTALL_HINT}; ${NOTHING_HUNTED}`)
})

test('E2: impact returns null (no error recorded) and no lens routed: the "returned no result" form', async () => {
  const { result } = await run(fn, { 'impact-mapper': [null] }, ARGS({ intake: INTAKE([]) }))
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.equal(result.reason, E2_NO_RESULT)
})

test('E2 hands back earlier findings untouched (no re-merge or restamp)', async () => {
  const first = await run(fn, {
    'impact-mapper': [IMPACT()],
    hunter: [byLabel({ logic: HUNT('logic', [CAND({ severity: 'MEDIUM' })]), regression: HUNT('regression'), security: HUNT('security') }), byLabel({ logic: HUNT('logic', [CAND({ severity: 'MEDIUM' })]), regression: HUNT('regression'), security: HUNT('security') }), byLabel({ logic: HUNT('logic', [CAND({ severity: 'MEDIUM' })]), regression: HUNT('regression'), security: HUNT('security') })],
    skeptic: [SKEP('refuted', 90)],
  }, ARGS())
  const prior = first.result.findings
  const before = JSON.parse(JSON.stringify(prior))
  const NEW = 'e'.repeat(40)
  const { result } = await run(fn, { 'impact-mapper': [{ throws: 'boom' }] }, ARGS({ prior, intake: INTAKE([], { head: NEW }) }))
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  assert.deepEqual(result.findings, before)
})

// ---------- regression guards (pass before and after HF-01) ----------
test('guard: impact fails but the hunters run and return: still done (degraded routing)', async () => {
  const { result, calls } = await run(fn, {
    'impact-mapper': [{ throws: 'boom' }],
    hunter: [byLabel({ logic: HUNT('logic'), regression: HUNT('regression'), security: HUNT('security') }), byLabel({ logic: HUNT('logic'), regression: HUNT('regression'), security: HUNT('security') }), byLabel({ logic: HUNT('logic'), regression: HUNT('regression'), security: HUNT('security') })],
  }, ARGS())
  assert.equal(result.status, 'done')
  assert.equal(result.impact, null)
  assert.equal(types(calls).filter(t => t === 'hunter').length, 3)
  assert.deepEqual(result.coverage.map(c => c.status), ['covered', 'covered', 'covered'])
})

test('guard: one hunter of three fails: still done, that one lens not_covered', async () => {
  const ok = byLabel({ logic: HUNT('logic'), regression: HUNT('regression'), security: HUNT('security') })
  const { result } = await run(fn, { 'impact-mapper': [IMPACT()], hunter: [{ throws: HUNTER_NOT_FOUND }, ok, ok] }, ARGS())
  assert.equal(result.status, 'done')
  const missing = result.coverage.filter(c => c.status === 'not_covered')
  assert.equal(missing.length, 1)
  assert.equal(missing[0].note, 'the hunter returned nothing')
  assert.equal(result.coverage.filter(c => c.status === 'covered').length, 2)
})

test('guard: impact succeeds and no lens is routed: still done with the existing reason', async () => {
  const { result, calls } = await run(fn, { 'impact-mapper': [IMPACT()] }, ARGS({ intake: INTAKE([]) }))
  assert.equal(result.status, 'done')
  assert.equal(result.reason, 'the change has no code or tests for any lens to hunt in')
  assert.deepEqual(types(calls), ['impact-mapper'])
})

test('guard: every hunter returns a wrong lens token: the hunters answered, so done (every lens not_covered)', async () => {
  const bad = byLabel(Object.fromEntries(LENSES3.map(l => [l, HUNT(l, [], { lens_token: 'wrong' })])))
  const { result } = await run(fn, { 'impact-mapper': [IMPACT()], hunter: [bad, bad, bad] }, ARGS())
  assert.equal(result.status, 'done')
  assert.deepEqual(result.coverage.map(c => c.status), ['not_covered', 'not_covered', 'not_covered'])
})

test('guard: finish, runNode and nodeFailure stay byte-identical to harness-repair.js', () => {
  const qa = readFileSync(join(REPO, 'graphs', 'qa', 'workflows', 'harness-repair.js'), 'utf8')
  const blockOf = (text, start) => {
    const m = text.match(start)
    assert.ok(m, `not found: ${start}`)
    return text.slice(m.index, text.indexOf('\n}\n', m.index) + 3)
  }
  for (const start of [/^function finish\(/m, /^\/\/ Returns the node's structured result/m, /^function nodeFailure\(/m]) {
    assert.equal(blockOf(src, start), blockOf(qa, start), `shared block drifted: ${start}`)
  }
})

// ---------- the review gate ----------
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const sh = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (repo, file, text) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text) }
const commit = (repo, files, msg) => { for (const [f, t] of Object.entries(files)) put(repo, f, t); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', msg); return sh(repo, 'rev-parse', 'HEAD') }
// main with src/cart.js; branch feat with one code commit. Returns the head, its merge-base, and the ledger path.
function gitFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hf01-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  sh(repo, 'init', '-q', '-b', 'main')
  commit(repo, { 'src/cart.js': 'export const total = 1\n' }, 'base')
  sh(repo, 'checkout', '-q', '-b', 'feat')
  const head = commit(repo, { 'src/cart.js': 'export const total = 2\n' }, 'change')
  const mergeBase = sh(repo, 'merge-base', 'main', head)
  const common = sh(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  return { repo, head, mergeBase, ledgerPath: join(common, 'bughunt', 'pr-7', 'ledger.json') }
}
// What /bughunt does after the workflow returns: fold the result into the ledger and write it.
function save(ledgerPath, intake, result, at) {
  const next = saveRun(readLedger(ledgerPath, 'pr-7'), intake, JSON.parse(JSON.stringify(result)), at)
  writeLedger(ledgerPath, next)
  return next
}
const okHunters = (findings = []) => {
  const answer = byLabel({ logic: HUNT('logic', findings), regression: HUNT('regression'), security: HUNT('security') })
  return [answer, answer, answer]
}

test('gate: a run whose every hunter failed, saved over a finished hunt at the same head, keeps the earlier findings and reports hunted:false', async t => {
  const { repo, head, mergeBase, ledgerPath } = gitFixture(t)
  const intake = INTAKE(LENSES3, { head, mergeBase, base: 'main' })
  // A finished hunt at this head: one finding, refuted by the skeptic.
  const first = await run(fn, { 'impact-mapper': [IMPACT()], hunter: okHunters([CAND({ severity: 'MEDIUM' })]), skeptic: [SKEP('refuted', 90)] }, ARGS({ intake }))
  assert.equal(first.result.status, 'done')
  const kept = save(ledgerPath, intake, first.result, '2026-12-05T00:00:00Z')
  assert.equal(kept.findings.length, 1)
  assert.equal(reviewStatus(repo, head, { base: 'main' }).hunted, true, 'fixture: the finished hunt covers the head')
  // The re-hunt where no agent type was installed.
  const second = await run(fn, {
    'impact-mapper': [{ throws: IMPACT_NOT_FOUND }],
    hunter: [{ throws: HUNTER_NOT_FOUND }, { throws: HUNTER_NOT_FOUND }, { throws: HUNTER_NOT_FOUND }],
  }, ARGS({ intake, prior: kept.findings }))
  assert.equal(second.result.status, 'escalate', `expected escalate, got ${second.result.status}: ${second.result.reason}`)
  const after = save(ledgerPath, intake, second.result, '2026-12-05T01:00:00Z')
  assert.deepEqual(after.findings, kept.findings, 'the earlier findings stay')
  assert.equal(after.status, 'escalate')
  assert.equal(after.runs.at(-1).status, 'escalate')
  assert.equal(disposition(after).disposition, 'manual_review')
  const status = reviewStatus(repo, head, { base: 'main' })
  assert.equal(status.hunted, false, `a failed hunt must not satisfy the gate: ${JSON.stringify(status)}`)
})

test('gate: a first-ever hunt whose impact failed and no lens was routed reports hunted:false', async t => {
  const { repo, head, mergeBase, ledgerPath } = gitFixture(t)
  const intake = INTAKE([], { head, mergeBase, base: 'main' })
  const { result } = await run(fn, { 'impact-mapper': [{ throws: 'boom' }] }, ARGS({ intake }))
  assert.equal(result.status, 'escalate', `expected escalate, got ${result.status}: ${result.reason}`)
  save(ledgerPath, intake, result, '2026-12-05T00:00:00Z')
  assert.equal(reviewStatus(repo, head, { base: 'main' }).hunted, false)
})

test('guard: review-status already ignores a ledger whose latest run escalated (no change to review-status.mjs needed)', t => {
  const { repo, head, mergeBase, ledgerPath } = gitFixture(t)
  const intake = INTAKE(LENSES3, { head, mergeBase, base: 'main' })
  save(ledgerPath, intake, { status: 'done', mode: 'discover', findings: [], coverage: LENSES3.map(lens => ({ lens, status: 'covered', note: '', areas: 1 })), history: [] }, '2026-12-05T00:00:00Z')
  assert.equal(reviewStatus(repo, head, { base: 'main' }).hunted, true)
  const after = save(ledgerPath, intake, { status: 'escalate', reason: E1_FAILED(LENSES3, HUNTER_NOT_FOUND), mode: 'discover', findings: [], coverage: [], history: [] }, '2026-12-05T01:00:00Z')
  assert.equal(after.runs.at(-1).status, 'escalate')
  assert.equal(reviewStatus(repo, head, { base: 'main' }).hunted, false)
})
