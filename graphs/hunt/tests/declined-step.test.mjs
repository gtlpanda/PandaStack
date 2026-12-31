// A step the provider declines is an ordinary gap in that one hunt: the other steps still run and count, the declined one is
// never sent to that provider again at the same commit, another provider may take it, and the gap itself is never a pass.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { scanHuntRecords } from '../../../scripts/provider-report.mjs'
import { runNativeHunt, runNativeProcess, withNativeRepoLock } from '../skills/bughunt/native-runner.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'
import { prepareHunt, readHunt } from '../skills/bughunt/land.mjs'
import { intake } from '../skills/bughunt/intake.mjs'
import { awaitingFill } from '../skills/bughunt/lens-providers.mjs'
import { huntStatus } from '../../autobuild/tool/lib/bughunt.mjs'
import { afterUnfinishedHunt, beforeRepairHunt, earlierDeclines } from '../skills/bughunt/earlier-declines.mjs'
import { isCleanupPublication } from '../skills/bughunt/cleanup.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { emptyLedger, ledgerProblems, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { NO_ISOLATION } from './isolation.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

delete process.env.PANDASTACK_REVIEW_GATE // these tests need the gate on, whatever the developer's own session has

const NOTE = 'not reviewed (provider declined)'
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }

function fixture() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'declined-')))
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => a + b;\n'); git('add', '.'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feature/test')
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n'); git('add', '.'); git('commit', '-qm', 'feature')
  const prep = prepareHunt({ repo, target: 'feature/test', base: 'main', stamp: 'test' })
  assert.ok(prep.stateDir, JSON.stringify(prep))
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  return { repo, git, prep, config, close: () => rmSync(repo, { recursive: true, force: true }) }
}

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// Runs one hunt with a scripted provider. `decline` lists the step labels it declines; `bugs` maps a lens to its findings;
// `unread` lists the lenses whose first step leaves an area unread, and `followUp` says how the second one ends (`'invalid'` answers nothing usable, a number is its exit code,
// `'late'` answers and then times out);
// `failed` lists the steps that time out.
async function hunt(f, { decline = [], limited = [], bugs = {}, unread = [], followUp = 'reads', failed = [], verdict = 'confirmed', mode = 'discover', beforeDecline = () => {}, beforeLimit = () => {}, onStep = () => {}, recheck = null, elsewhere = {}, ...options } = {}) {
  const sent = [], logs = [], commands = []
  const again = label => unread.some(lens => label === `hunt: ${lens}`) && sent.filter(l => l === label).length > 1
  const declines = label => again(label) ? followUp === 'declined' : decline === 'hunters' ? label.startsWith('hunt: ') : decline.includes(label)
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') {
      commands.push(argv.join(' '))
      if (recheck === null || argv[1] !== 'recheck') return runNativeProcess(bin, argv, opts)
      writeFileSync(opts.logFile, 'RECHECK: FAIL\n'); writeFileSync(`${opts.logFile}.stderr`, '')
      return recheck
    }
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    sent.push(label)
    onStep(label, opts)
    writeFileSync(`${opts.logFile}.stderr`, '')
    const ended = { limited: 'usage limit reached', billing: 'You have reached your spend limit', auth: '401 Unauthorized' }[again(label) ? followUp : limited.includes(label) ? 'limited' : '']
    if (ended) {
      beforeLimit()
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: ended } }) + '\n')
      return 1
    }
    if (declines(label)) {
      beforeDecline(dirname(opts.logFile))
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } }) + '\n')
      return 1
    }
    const exit = failed.includes(label) ? 124 : again(label) && Number.isInteger(followUp) ? followUp : 0
    if (exit) { writeFileSync(opts.logFile, ''); return exit }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    if (again(label) && followUp === 'invalid') { writeFileSync(argv[argv.indexOf('--output-last-message') + 1], '{}'); return 0 }
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'impact-mapper') result.lenses = [{ lens: 'security', relevant: true, why: 'scripted', focus: [] }]
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      result = { lens_token: TOKENS[lens], coverage: [{ area: again(label) ? 'UNREAD-1' : 'add', status: unread.includes(lens) && !again(label) ? 'not_covered' : 'clean', note: 'scripted' }], findings: bugs[lens] ?? [] }
    }
    if (role === 'skeptic') Object.assign(result, { verdict, introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return again(label) && followUp === 'late' ? 124 : 0
  }
  const run = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config,
    mode, fixBranch: f.prep.branch, processRunner, elsewhere, log: line => logs.push(line), isolationProbe: () => ({ pidns: true }), ...options })
  return { ...run, sent, logs, commands }
}
// Each declined step provider-report counts, as step:count.
function declineCounts(f) {
  const r = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', f.repo, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout).filter(line => line.declined).map(line => `${line.step}:${line.declined}`)
}
const withFixture = fn => async () => { const f = fixture(); try { await fn(f) } finally { f.close() } }
const declinedIn = ledger => [...(ledger.runs.at(-1).declined ?? [])].sort()
const row = (ledger, lens) => ledger.coverage.find(c => c.lens === lens)
const status = (f, head = 'HEAD', options = { base: 'main' }) => reviewStatus(f.repo, head, options)
const ledgerAt = (f, key) => join(f.repo, '.git', 'bughunt', key, 'ledger.json')
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text)) }
const commitCode = (f, text) => { writeFileSync(join(f.repo, 'index.mjs'), text); f.git('add', '.'); f.git('commit', '-qm', 'next'); return f.git('rev-parse', 'HEAD') }
const prepare = (f, stamp) => { f.prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp }); assert.ok(f.prep.stateDir, JSON.stringify(f.prep)); return f.prep }
const OTHER = { ...BUG, bug_category: 'regression', title: 'subtraction was dropped entirely', failure_scenario: { ...BUG.failure_scenario, observable: 'other' }, evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(b)' }], line_range: [1, 1] }
const NO_RETRY = /rephrase|reword|rerun|retry it|try again|remove[^\n]*lock/i
// Both PR gates, for the checked-out branch, as PR 7 into main: null lets the command through.
function gates(f) {
  const gh = join(f.repo, '.git', 'fake-gh'), head = f.git('rev-parse', 'HEAD')
  writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify({ number: 7, headRefOid: head, baseRefName: 'main' })}'\n`); chmodSync(gh, 0o755)
  f.git('update-ref', 'refs/remotes/origin/main', 'main')
  const env = { ...process.env, PANDASTACK_GATE_GH: gh }
  const [create, merge] = ['gh pr create --base main --title x --body y', 'gh pr merge 7 --squash'].map(cmd => gateDecision(cmd, f.repo, { env }))
  return { create, merge }
}
// The other provider's fill, started by the documented command and saved as its own ledger.
// With `tests` it also takes the tests of the hunt's findings, and leaves those as it was given them.
function fill(f, provider = 'claude', lens = 'security', tests = false) {
  const lenses = tests ? [lens, 'reproduce'] : [lens]
  const r = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/intake.mjs'), 'graph-input', f.prep.stateDir, '--fill', lenses.join(','), '--provider', provider], { encoding: 'utf8' })
  if (r.status !== 0) return r
  const dir = /^FILL STATE: (.+)$/m.exec(r.stdout)[1], taken = JSON.parse(readFileSync(join(dir, 'intake.json'), 'utf8'))
  const { owed = [] } = JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8'))
  const result = { status: 'done', findings: owed, coverage: [{ lens, status: 'covered', provider, areas: 1, note: '' }], routing: { lenses: [lens], skipped: [] },
    fill: { lenses, provider, ...(tests ? { owed: owed.map(x => x.finding_id) } : {}) } }
  writeLedger(join(dir, 'ledger.json'), saveRun(emptyLedger(taken.key), taken, result, new Date().toISOString()))
  return r
}

console.log('== a declined step is a gap in one hunt')
await test('the ledger a finished hunt returns is the one it published', withFixture(async f => {
  const r = await hunt(f), { stateDir, key, head } = f.prep
  assert.deepEqual([r.code, isCleanupPublication({ ...readHunt({ stateDir, key, head }), returnedLedger: r.ledger, reportMatches: true })], [0, true])
}))

await test('a declined hunter: its lens is not covered and names who declined it; the others finish and their findings are kept', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], bugs: { logic: [BUG] } })
  assert.deepEqual([r.code, r.ledger.status], [0, 'done'])
  const security = row(r.ledger, 'security')
  assert.deepEqual([security.status, security.declinedBy, security.note, security.assignedTo, security.provider], ['not_covered', 'codex', NOTE, undefined, undefined])
  for (const lens of ['logic', 'regression']) assert.equal(row(r.ledger, lens).status, 'covered')
  assert.equal(r.ledger.findings.length, 1)
  assert.deepEqual(declinedIn(r.ledger), ['hunt: security'])
  assert.deepEqual(ledgerProblems(r.ledger), [])
  assert.equal(new Set(r.sent).size, r.sent.length, 'every step is sent once')
  assert.match(readFileSync(join(f.prep.stateDir, 'report.md'), 'utf8'), /Declined by the provider: hunt: security\./)
  assert.deepEqual(readdirSync(join(f.repo, '.git')).filter(name => name.startsWith('native-hunt')), [], 'no receipt and no lock is left')
  assert.doesNotMatch(r.logs.join('\n'), NO_RETRY)
}))

await test('a test the provider declines in this run is open to the other provider, together with a lens it declined', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security', 'reproduce: F1'], bugs: { logic: [BUG] } })
  assert.deepEqual([r.code, r.sent.filter(label => label === 'reproduce: F1').length], [0, 1])
  const offer = awaitingFill(r.ledger, f.prep.stateDir, [], () => true)
  assert.equal(offer.length, 1)
  assert.match(offer[0], /^HUNT: awaiting security,reproduce on claude \(security,reproduce declined by codex; tests: F1\); .*\/bughunt --fill security,reproduce --base [0-9a-f]+$/)
  if (NO_ISOLATION) return // a machine that cannot run a test takes the lens alone
  assert.deepEqual([status(f).disposition, status(f).open], ['changes_requested', null])
  const started = fill(f, 'claude', 'security', true)
  assert.equal(started.status, 0, started.stderr)
  assert.deepEqual([status(f).disposition, status(f).because, status(f).open], ['changes_requested', ['F1'], ['F1']], 'the lens is covered, and the untested finding still blocks, once')
}))

await test('after the other provider tested a finding, landing its verified repair clears the review; the repair of one that is only like it does not take the proof away', { skip: NO_ISOLATION }, withFixture(async f => {
  await hunt(f, { decline: ['hunt: security', 'reproduce: F1'], bugs: { logic: [BUG] } })
  assert.equal(fill(f, 'claude', 'security', true).status, 0)
  const at = join(f.prep.stateDir, 'ledger.json'), saved = JSON.parse(readFileSync(at, 'utf8')), hunted = f.git('rev-parse', 'HEAD')
  const [finding] = saved.findings, filled = join(f.prep.stateDir, 'fills', `${hunted}-claude`, 'ledger.json'), copies = JSON.parse(readFileSync(filled, 'utf8'))
  const run = { kind: 'repro', timedOut: false, error: null }, mergeBase = saved.target.mergeBase
  const proof = { verification_status: 'reproduced', reproduction_artifact: { written: true, verdict: 'REPRODUCED' },
    test_results: [{ ...run, arm: 'head', sha: hunted, exit: 1, marker: true }, { ...run, arm: 'merge-base', sha: mergeBase, exit: 0, marker: false }] }
  const commit = commitCode(f, 'export const add = (a, b) => { if (a === null) throw new TypeError("null"); return Number(a) + Number(b); };\n')
  const repaired = { ...finding, ...proof, root_cause: 'r', fix_status: 'verified', fix_artifact: { commit }, history: [...finding.history, { field: 'fix_status', from: 'proposed', to: 'verified', why: 'w' }] }
  for (const copy of [finding, { ...finding, ...proof }]) for (const mine of [repaired, { ...repaired, history: [], description: 'found again from scratch' }]) {
    writeLedger(filled, { ...copies, findings: [copy] })
    writeLedger(at, { ...saved, findings: [finding] })
    assert.equal(status(f, hunted).disposition, 'changes_requested')
    writeLedger(at, { ...saved, findings: [mine] })
    const proved = copy !== finding && mine !== repaired ? ['claude:F1'] : []
    assert.deepEqual([status(f, hunted).because, status(f).disposition, status(f).open], [['F1', ...proved], proved.length ? 'changes_requested' : 'pass', proved], `${copy.verification_status}, ${mine.description}`)
  }
}))

await test('a test assigned to the other provider before the hunt is never sent here, on a later hunt at that commit either', withFixture(async f => {
  for (const stamp of ['one', 'two']) {
    prepare(f, stamp)
    const r = await hunt(f, { elsewhere: { reproduce: 'claude' }, bugs: { logic: [BUG] } })
    assert.deepEqual([r.code, r.sent.filter(label => label.startsWith('reproduce'))], [0, []])
    assert.deepEqual(r.ledger.findings.map(x => [x.verification_status, x.reproduction_artifact.assignedTo]), [['confirmed', 'claude']])
    assert.match(awaitingFill(r.ledger, f.prep.stateDir)[0], /^HUNT: awaiting reproduce on claude \(assigned by configuration before the hunt; tests: F1\)/)
    assert.equal(status(f).disposition, 'changes_requested')
  }
}))

await test('a lens nobody covered is not a pass; the other provider fills it with the normal fill, and then it is one', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'] })
  const open = status(f)
  assert.deepEqual([open.hunted, open.blocked, open.disposition, open.because], [true, undefined, 'manual_review',
    ['security not covered (declined by codex; open to another provider)', 'security open to claude: no fill at this head']])
  assert.match(gates(f).merge, /security not covered/)
  assert.match(gates(f).merge, /--fill.* or a full .*on another provider/)
  const offer = installed => awaitingFill(r.ledger, f.prep.stateDir, [], installed)
  assert.match(offer(() => true).join('\n'), /^HUNT: awaiting security on claude \(security declined by codex\); .*\/bughunt --fill security --base [0-9a-f]+$/)
  const nobody = offer(() => false).join('\n')
  assert.match(nobody, /security not covered .*open to any other provider/); assert.doesNotMatch(nobody, /claude/i)
  const refused = fill(f, 'codex')
  assert.equal(refused.status, 1); assert.match(refused.stderr, /no lens is open to codex/)
  assert.equal(fill(f).status, 0)
  const done = status(f)
  assert.deepEqual([done.hunted, done.disposition, done.fills.length], [true, 'pass', 1], JSON.stringify(done))
  assert.deepEqual(gates(f), { create: null, merge: null })
}))

await test('a declined lens is not sent to that provider again at the same commit; at a new commit it is', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  prepare(f, 'again') // sets the first ledger aside: the archive still remembers
  const again = await hunt(f)
  assert.deepEqual([again.code, again.ledger.status, again.sent.includes('hunt: security')], [0, 'done', false])
  for (const label of ['impact map', 'hunt: logic', 'hunt: regression']) assert.ok(again.sent.includes(label), label)
  const security = row(again.ledger, 'security')
  assert.deepEqual([security.status, security.declinedBy, security.assignedTo, again.ledger.routing.assigned], ['not_covered', 'codex', undefined, undefined])
  assert.match(security.note, /earlier at this commit; not sent again/)
  assert.equal(status(f).disposition, 'manual_review')
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  const next = await hunt(f)
  assert.ok(next.sent.includes('hunt: security')); assert.equal(status(f).disposition, 'pass')
}))

await test('a lens configuration assigns elsewhere stays assigned, also when it was declined before', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  prepare(f, 'again')
  const again = await hunt(f, { elsewhere: { security: 'claude' } })
  assert.deepEqual([row(again.ledger, 'security').assignedTo, row(again.ledger, 'security').declinedBy, again.ledger.routing.assigned], ['claude', undefined, { security: 'claude' }])
}))

await test('a declined reproducer: the finding stays confirmed, is not a pass, and is not asked for again; others still are', withFixture(async f => {
  const bugs = { logic: [BUG] }
  const r = await hunt(f, { decline: ['reproduce: F1'], bugs })
  assert.deepEqual([r.code, r.ledger.status], [0, 'done'])
  const [finding] = r.ledger.findings
  assert.equal(finding.verification_status, 'confirmed')
  assert.deepEqual(finding.reproduction_artifact, { written: false, declinedBy: 'codex', reason: 'provider declined' })
  assert.ok(r.ledger.coverage.every(c => c.status === 'covered'))
  assert.match(readFileSync(join(f.prep.stateDir, 'report.md'), 'utf8'), /confirmed, no reproduction: provider declined/)
  assert.deepEqual([status(f).hunted, status(f).disposition], [true, 'changes_requested'])
  assert.match(gates(f).merge, /changes_requested/)
  prepare(f, 'again')
  const again = await hunt(f, { bugs })
  assert.equal(again.sent.some(label => label.startsWith('reproduce: ')), false)
  assert.deepEqual([again.ledger.findings[0].verification_status, again.ledger.findings[0].reproduction_artifact.declinedBy], ['confirmed', 'codex'])
  prepare(f, 'other')
  const far = { ...OTHER, file_path: 'other.mjs', evidence: [{ file: 'other.mjs', line: 1, quote: 'x' }] }
  const other = await hunt(f, { bugs: { logic: [BUG], regression: [far] } })
  assert.equal(other.sent.filter(label => label.startsWith('reproduce: ')).length, 1, 'only the finding that was not declined')
}))

await test('when the run that was declined a reproduction saved no finding for it, no reproduction is asked for again there', withFixture(async f => {
  f.config.maxConcurrentSubagents = 1
  const far = { ...OTHER, file_path: 'other.mjs', evidence: [{ file: 'other.mjs', line: 1, quote: 'x' }] }
  const bugs = { logic: [BUG], regression: [far] }
  const first = await hunt(f, { decline: ['reproduce: F1'], limited: ['reproduce: F2'], bugs })
  assert.deepEqual([first.code, first.ledger.status], [8, 'escalate'])
  prepare(f, 'again')
  const again = await hunt(f, { bugs })
  assert.equal(again.sent.some(label => label.startsWith('reproduce: ')), false)
  assert.equal(status(f).disposition, 'changes_requested')
}))

await test('a declined reproduction is not asked for again at its commit after later commits moved the finding', withFixture(async f => {
  const quote = 'export const add = (a, b) => Number(a) + Number(b);'
  const at = (line, title = BUG.title) => ({ logic: [{ ...BUG, title, line_range: [line, line], evidence: [{ file: 'index.mjs', line, quote }] }] })
  // Prepared by intake alone, as a discover hunt is, so the branch keeps its ledger.
  const discover = async options => {
    f.prep.stateDir = intake({ repo: f.repo, branch: 'feature/test', base: 'main' }, '2026-01-01T00:00:00.000Z').doc.stateDir
    const r = await hunt(f, options)
    return { findings: r.ledger.findings, asked: r.sent.filter(label => label.startsWith('reproduce: ')) }
  }
  const move = line => commitCode(f, `${'// note\n'.repeat(line - 1)}${quote}\n`)
  const first = move(10)
  assert.deepEqual((await discover({ bugs: at(10), decline: ['reproduce: F1'] })).asked, ['reproduce: F1'])
  for (const line of [15, 20]) {
    const head = move(line), { findings, asked } = await discover({ bugs: at(line) })
    assert.deepEqual([findings.map(x => [x.finding_id, x.line_range[0], x.head]), asked], [[['F1', line, head]], ['reproduce: F1']], 'the same finding, moved; a new commit is a new question')
  }
  f.git('reset', '-q', '--hard', first)
  const again = await discover({ bugs: at(10, 'missing operand check accepts an empty argument') })
  assert.deepEqual(again.findings.filter(x => x.head === first).map(x => [x.line_range[0], x.verification_status]), [[10, 'confirmed']])
  assert.deepEqual(again.asked, [], 'codex declined it at this commit')
}))
await test('two declines are both recorded', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security', 'hunt: regression'] })
  assert.deepEqual(declinedIn(r.ledger), ['hunt: regression', 'hunt: security'])
  for (const lens of ['security', 'regression']) assert.equal(row(r.ledger, lens).declinedBy, 'codex')
  assert.equal(row(r.ledger, 'logic').status, 'covered')
}))

console.log('== a declined step the hunt cannot go on without')
for (const [step, options] of [['impact map', {}], ['skeptic: F1', { bugs: { logic: [BUG] } }], ['referee: 1 finding(s)', { bugs: { logic: [BUG] }, verdict: 'uncertain' }]]) {
  await test(`a declined ${step} ends the run as any other failure of it does, and another provider may start at once`, withFixture(async f => {
    const limited = await hunt(f, { limited: [step], ...options }), head = f.git('rev-parse', 'HEAD')
    prepare(f, 'declined')
    const r = await hunt(f, { decline: [step], ...options })
    assert.deepEqual([limited.code, r.code], [8, 12])
    assert.equal(r.sent.at(-1), step); assert.deepEqual(r.sent, limited.sent)
    assert.deepEqual([r.ledger.status, r.ledger.findings, r.ledger.coverage], [limited.ledger.status, limited.ledger.findings, limited.ledger.coverage])
    assert.equal(r.ledger.status, 'escalate')
    assert.deepEqual(declinedIn(r.ledger), [step]); assert.ok(r.ledger.reason.includes(step))
    assert.equal(readHunt({ stateDir: f.prep.stateDir, key: r.ledger.key, head }).finished, false)
    const s = status(f)
    assert.deepEqual([s.hunted, s.blocked], [false, undefined]); assert.match(s.reason, /no finished \/bughunt/)
    assert.match(gates(f).create, /no finished \/bughunt/); assert.match(gates(f).merge, /no finished \/bughunt/)
    // The same provider at the same commit: nothing is sent, and it says who may take it.
    prepare(f, 'again')
    const again = await hunt(f, options)
    assert.deepEqual([again.sent, again.commands, again.code, again.ledger], [[], [], 12, null])
    assert.match(again.logs.join('\n'), /codex already declined .*open to any other provider/); assert.doesNotMatch(again.logs.join('\n'), NO_RETRY)
    // Another provider: intake and the graph input are admitted at once.
    intake({ repo: f.repo, branch: 'feature/test', base: 'main' }, new Date().toISOString())
    const input = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/intake.mjs'), 'graph-input', f.prep.stateDir], { encoding: 'utf8' })
    assert.match(input.stdout, /^GRAPH INPUT: OK /m, input.stderr)
    commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
    assert.ok((await hunt(f)).sent.length, 'a new commit is a new question')
  }))
}

await test('a repair hunt: a declined hunter is the same gap; a declined repair stops only later repair hunts there', withFixture(async f => {
  const gap = await hunt(f, { decline: ['hunt: security'], mode: 'fix' })
  assert.deepEqual([gap.code, gap.ledger.status, row(gap.ledger, 'security').declinedBy], [0, 'done', 'codex'])
  const archive = { runs: [{ head: f.git('rev-parse', 'HEAD'), at: 'x', status: 'escalate', declined: ['repair: F1 #1'] }] }
  put(join(f.repo, '.git/bughunt/old/ledger.json'), archive)
  prepare(f, 'again')
  const fix = await hunt(f, { mode: 'fix' })
  assert.deepEqual([fix.sent, fix.code], [[], 12]); assert.match(fix.logs.join('\n'), /repair: F1 #1/)
  assert.ok((await hunt(f)).sent.includes('impact map'))
}))

await test('when every hunter declines, each lens is a gap: the hunt finishes, is no pass, and the other provider may fill them', withFixture(async f => {
  const first = await hunt(f)
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  const r = await hunt(f, { decline: 'hunters' }), all = r.sent.filter(label => label.startsWith('hunt: ')).sort()
  assert.ok(all.length >= 3 && first.ledger.status === 'done')
  assert.deepEqual([r.code, r.ledger.status, declinedIn(r.ledger)], [0, 'done', all])
  for (const label of all) assert.deepEqual([row(r.ledger, label.slice(6)).status, row(r.ledger, label.slice(6)).declinedBy], ['not_covered', 'codex'], label)
  const report = readFileSync(join(f.prep.stateDir, 'report.md'), 'utf8')
  for (const label of all) assert.ok(report.includes(label), label)
  assert.deepEqual([status(f).hunted, status(f).disposition], [true, 'manual_review'])
  assert.match(awaitingFill(r.ledger, f.prep.stateDir, [], () => true)[0], new RegExp(`awaiting .*${all[0].slice(6)}.* on claude .*--fill`))
}))
await test('when some hunters decline and the rest fail, the hunt is unfinished and the earlier hunt is left as it was', withFixture(async f => {
  const first = await hunt(f, { bugs: { logic: [BUG] } })
  const head = commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  writeFileSync(join(f.prep.stateDir, 'ledger.json'), JSON.stringify(first.ledger)) // a hunt started from the command line keeps it
  const r = await hunt(f, { decline: ['hunt: security'], limited: ['hunt: logic', 'hunt: regression', 'hunt: contract', 'hunt: errors', 'hunt: concurrency'] })
  assert.deepEqual([r.code, r.ledger.status, status(f).hunted, r.ledger.runs.at(-1).head], [8, 'escalate', false, head])
  assert.ok(first.ledger.findings.length)
  assert.deepEqual([r.ledger.target, r.ledger.findings, r.ledger.coverage], [first.ledger.target, first.ledger.findings, first.ledger.coverage])
  assert.equal(r.commands.some(c => / recheck /.test(c)), false, 'reproductions of the earlier head must not run at this one')
}))

console.log('== a decline beside another failure')
await test('what a caller says after an unfinished repair hunt: run it again, unless that provider declined a step the hunt needs there', withFixture(async f => {
  const head = f.git('rev-parse', 'HEAD'), next = (provider, at = head) => afterUnfinishedHunt(f.repo, at, provider, 'run it again')
  assert.equal(next('codex'), 'run it again', 'nothing was declined')
  await hunt(f, { decline: ['hunt: logic'], mode: 'fix' })
  assert.equal(next('codex'), 'run it again', 'a declined lens is only a gap')
  prepare(f, 'again')
  await hunt(f, { decline: ['impact map'], mode: 'fix' })
  assert.match(next('codex'), /^codex already declined impact map at [0-9a-f]{12}, .*open to any other provider/)
  assert.doesNotMatch(next('codex'), NO_RETRY)
  assert.deepEqual([next('claude'), next('codex', 'e'.repeat(40))], ['run it again', 'run it again'], 'another provider or commit is not affected')
}))
await test('another failure after a decline still leaves the hunt unfinished, and no queued step starts', withFixture(async f => {
  f.config.maxConcurrentSubagents = 1
  let declined = false
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: () => { declined = true }, stopped: () => declined })
  assert.deepEqual([r.code, r.ledger.status, r.sent.includes('hunt: logic')], [130, 'escalate', false])
}))
await test('a usage limit keeps its own exit code, with or without a decline, and the reason says both', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], limited: ['hunt: logic', 'hunt: regression'] })
  assert.deepEqual([r.code, r.ledger.status, declinedIn(r.ledger)], [8, 'escalate', ['hunt: security']])
  assert.match(r.ledger.reason, /Declined by the provider: hunt: security.*limit/i)
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  assert.equal((await hunt(f, { limited: ['hunt: security'] })).code, 8)
}))
for (const decline of [['hunt: security'], []]) {
  await test(`a changed checkout outranks a usage limit${decline.length ? ' after a decline' : ''}: exit 4, and the reason says all`, withFixture(async f => {
    f.config.maxConcurrentSubagents = 1
    let moved = false
    const r = await hunt(f, { decline, limited: ['hunt: logic', 'hunt: regression'],
      beforeLimit: () => { if (!moved) { moved = true; f.git('commit', '-q', '--allow-empty', '-m', 'moved') } } })
    assert.equal(r.code, 4)
    assert.match(r.ledger.reason, decline.length ? /Declined by the provider: hunt: security.*changed protected git state or analysis tree: HEAD of the checkout\. .*limit/i : /changed protected git state or analysis tree: HEAD of the checkout\. .*limit/i)
  }))
}
await test('a failed recheck, or a stop after it, leaves the hunt unfinished and names the decline first', withFixture(async f => {
  const failed = await hunt(f, { decline: ['hunt: security'], recheck: 1 })
  assert.deepEqual([failed.code, failed.ledger.status], [12, 'escalate'])
  for (const reason of [failed.ledger.reason, failed.ledger.runs.at(-1).reason]) assert.match(reason, /Declined by the provider: hunt: security.*recheck did not complete/)
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  const native = join(f.prep.stateDir, 'native'), before = new Set(readdirSync(native, { recursive: true }))
  let rechecked = false
  const passed = name => !before.has(name) && /recheck\.jsonl$/.test(name) && /^RECHECK: PASS/m.test(readFileSync(join(native, name), 'utf8'))
  const r = await hunt(f, { decline: ['hunt: security'], stopped: () => rechecked ||= readdirSync(native, { recursive: true }).some(passed) })
  assert.ok(rechecked); assert.deepEqual([r.code, r.ledger.status], [130, 'escalate'])
  for (const reason of [r.ledger.reason, r.ledger.runs.at(-1).reason]) assert.match(reason, /Declined by the provider: hunt: security.*(stopped|recheck)/)
}))

console.log('== the record of a decline')
await test('every decline so far is in the saved ledger before the next step, and an earlier pass stops counting at once', withFixture(async f => {
  await hunt(f)
  assert.equal(status(f).disposition, 'pass')
  const seen = []
  await hunt(f, { decline: ['hunt: security', 'reproduce: F1'], bugs: { logic: [BUG] },
    onStep: label => { if (!['impact map', 'hunt: security'].includes(label)) seen.push([label, JSON.parse(readFileSync(join(f.prep.stateDir, 'ledger.json'))), status(f)]) } })
  assert.ok(seen.length >= 3)
  for (const [label, ledger, s] of seen) {
    assert.deepEqual([ledger.status, declinedIn(ledger).includes('hunt: security'), ledgerProblems(ledger), s.hunted], ['escalate', true, [], false], label)
  }
}))
await test('a ledger changed during the hunt is kept for inspection, not overwritten by a decline', withFixture(async f => {
  const { ledger } = await hunt(f), changed = JSON.stringify({ ...ledger, reason: 'changed by something else' })
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: () => writeFileSync(ledgerAt(f, ledger.key), changed) })
  assert.deepEqual([r.code, r.ledger], [4, null])
  assert.equal(readFileSync(ledgerAt(f, ledger.key), 'utf8'), changed)
  assert.match(r.logs.join('\n'), /the provider declined it, and ledger\.json could not take that .*kept in .*ledger-declined-/)
  assert.doesNotMatch(r.logs.join('\n'), /not sent there again/, 'promised only once the ledger has it')
  prepare(f, 'after')
  const next = await hunt(f)
  assert.ok(ledger.coverage.some(c => c.lens === 'security' && c.status === 'covered') && !next.sent.includes('hunt: security'), 'the decline was kept beside the ledger')
}))
await test('a decline stays in the ledger however many runs come after it', () => {
  const taken = { target: { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) } }, result = { status: 'done', findings: [], coverage: [] }
  let ledger = saveRun(emptyLedger('k'), taken, { ...result, declined: ['hunt: errors'] }, '2026-01-01T00:00:00.000Z')
  for (let i = 0; i < 30; i += 1) ledger = saveRun(ledger, taken, result, '2026-01-02T00:00:00.000Z')
  assert.deepEqual([ledger.runs[0].declined, ledger.runs.length], [['hunt: errors'], 21])
})
await test("a decline that provider's own fill recorded counts too", withFixture(async f => {
  const { ledger, sent } = await hunt(f), at = join(dirname(ledgerAt(f, ledger.key)), 'fills', `${ledger.target.head}-codex`, 'ledger.json')
  put(at, { ...ledger, runs: [{ ...ledger.runs[0], fill: { provider: 'codex', lenses: ['security'] }, declined: ['hunt: security'] }] })
  assert.ok(sent.includes('hunt: security')); assert.ok(!(await hunt(f)).sent.includes('hunt: security'))
}))
await test('setting a ledger aside never overwrites one set aside before', withFixture(async f => {
  const { ledger } = await hunt(f), dir = dirname(ledgerAt(f, ledger.key))
  const earlier = JSON.stringify({ ...ledger, runs: [{ ...ledger.runs[0], head: 'e'.repeat(40), declined: ['hunt: security'] }] })
  writeFileSync(join(dir, 'ledger-same.json'), earlier)
  prepare(f, 'same')
  assert.equal(readFileSync(join(dir, 'ledger-same.json'), 'utf8'), earlier)
  assert.equal(readdirSync(dir).filter(name => /^ledger-.*\.json$/.test(name)).length, 2)
}))
await test('a malformed decline is refused when a run is saved, and no ledger is written', withFixture(async f => {
  const file = name => join(f.repo, '.git', name)
  put(file('intake.json'), { key: 'k', target: { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) } })
  const save = declined => {
    put(file('result.json'), { status: 'done', findings: [], coverage: [], declined })
    return spawnSync(process.execPath, [join(REPO, 'core/skills/findings/findings.mjs'), 'save', file('ledger.json'), file('intake.json'), file('result.json')], { encoding: 'utf8' })
  }
  for (const bad of [{ step: 'hunt: errors' }, {}, 'hunt: errors', '', null, 0, true, [''], [1], ['hunt: errors', null], [['hunt: errors']]]) {
    const r = save(bad)
    assert.deepEqual([r.status, existsSync(file('ledger.json'))], [1, false], JSON.stringify(bad)); assert.match(r.stderr + r.stdout, /declined/)
  }
  assert.equal(save(['hunt: errors', 'hunt: logic']).status, 0)
  assert.deepEqual(JSON.parse(readFileSync(file('ledger.json'), 'utf8')).runs[0].declined, ['hunt: errors', 'hunt: logic'])
}))

console.log('== records an older version left')
await test('a record that cannot be read never stops a hunt or the gate; the hunt says a past decline may not be known', withFixture(async f => {
  const head = f.git('rev-parse', 'HEAD'), dir = join(f.repo, '.git/bughunt/spoiled'), file = join(dir, 'ledger.json'), said = /may not be known: bughunt\/spoiled\/ledger\.json$/m
  const clean = await hunt(f)
  assert.doesNotMatch(clean.logs.join('\n'), said)
  const pipe = () => assert.equal(spawnSync('mkfifo', [file]).status, 0)
  const run = declined => JSON.stringify({ runs: [{ head, declined }] })
  for (const junk of ['', '{', '[]', 'null', '{"runs":{}}', '{"runs":[null]}', run(null), run('hunt: security'), run({}), run([5]), run([{ toString: 1 }]), run(['no such step']),
    JSON.stringify({ runs: [{ head: { toString: 1 }, declined: ['hunt: security'] }] }), pipe, () => mkdirSync(file)]) {
    mkdirSync(dir, { recursive: true })
    if (typeof junk === 'string') writeFileSync(file, junk); else junk()
    const r = await hunt(f)
    assert.deepEqual([r.code, r.ledger.status, r.sent.includes('hunt: security')], [0, 'done', true], String(junk))
    assert.equal(r.logs.filter(line => said.test(line)).length, 1, `${junk}: ${r.logs.join('\n')}`)
    // In a process of its own: a read that waits for a writer would stop this one too.
    const s = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/review-status.mjs'), 'status', '--repo', f.repo, '--head', 'HEAD', '--base', 'main'], { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' })
    assert.equal(s.signal, null, `${junk}: never answered`)
    assert.equal(JSON.parse(s.stdout).disposition, 'pass', String(junk))
    rmSync(dir, { recursive: true })
  }
}))
await test('old receipts, their decisions and an old declined lens stop nothing: gate, intake and a new hunt go on, and the files stay', withFixture(async f => {
  const git = join(f.repo, '.git'), head = f.git('rev-parse', 'HEAD')
  const old = ['native-hunt-refusal.json', `native-hunt-refusal-${'a'.repeat(64)}.json`, `native-resolutions/${'a'.repeat(64)}.json`, 'native-hunt-refusal-damaged.json', 'status-publication-pending']
  for (const name of old) put(join(git, name), name.includes('damaged') ? '{' : { version: 1, kind: 'provider_refusal', retryable: false, target: { head } })
  assert.match(gates(f).create, /no finished \/bughunt/)
  intake({ repo: f.repo, branch: 'feature/test', base: 'main' }, new Date().toISOString())
  const r = await hunt(f)
  assert.deepEqual([r.code, status(f).disposition, gates(f)], [0, 'pass', { create: null, merge: null }])
  for (const name of old) assert.ok(existsSync(join(git, name)), name)
  // A row an older version saved has only the note. It is open to the other provider at once.
  const ledger = structuredClone(r.ledger)
  ledger.runs[0].declined = ['hunt: security']
  ledger.coverage = ledger.coverage.map(c => c.lens === 'security' ? { lens: 'security', status: 'not_covered', areas: 0, note: NOTE } : c)
  put(ledgerAt(f, ledger.key), ledger)
  assert.equal(status(f).disposition, 'manual_review')
  assert.equal(fill(f).status, 0); assert.equal(status(f).disposition, 'pass')
}))

console.log('== what else reads a hunt')
await test('a decline kept beside the ledger is counted once, and a ledger set aside unread does not stop the report', withFixture(async f => {
  const { ledger } = await hunt(f)
  // Runs are told apart by when they started: the hunts before and after the declined one are dated an hour away from it.
  const native = join(f.prep.stateDir, 'native'), move = by => renameSync(join(native, readdirSync(native).sort().at(-1)), join(native, `hunt-${Date.now() + by}`))
  move(-3_600_000)
  await hunt(f, { decline: ['hunt: security'], beforeDecline: () => writeFileSync(ledgerAt(f, ledger.key), '{') })
  const names = () => readdirSync(f.prep.stateDir).filter(name => /^ledger-/.test(name)).map(name => name.split('-')[1])
  assert.deepEqual(names(), ['declined'])
  assert.deepEqual(declineCounts(f), ['security:1'])
  await hunt(f); move(3_600_000)
  assert.deepEqual(names(), ['declined', 'unreadable'])
  assert.deepEqual(declineCounts(f), ['security:1'])
}))
await test('provider-report names every lens declined in a hunt that a usage limit ended, or that lost its result', withFixture(async f => {
  const declines = ['hunt: security', 'hunt: regression']
  const r = await hunt(f, { decline: declines, limited: ['hunt: logic'] })
  assert.deepEqual(declinedIn(r.ledger), [...declines].sort())
  assert.deepEqual(declineCounts(f), ['regression:1', 'security:1'])
  const dir = join(f.prep.stateDir, 'native', readdirSync(join(f.prep.stateDir, 'native'))[0]), result = join(dir, 'result.json')
  const file = ledgerAt(f, r.ledger.key), side = join(f.prep.stateDir, 'ledger-declined-1.json'), full = readFileSync(file, 'utf8'), graph = JSON.parse(readFileSync(result, 'utf8'))
  const edited = change => { const ledger = JSON.parse(full); change(ledger.runs); return ledger }
  put(file, '{'); assert.deepEqual(declineCounts(f), ['regression:1', 'security:1'], 'the result names them without the ledger')
  put(file, full); rmSync(result)
  assert.deepEqual(declineCounts(f), ['regression:1', 'security:1'], 'after a kill the ledger names them')
  const first = edited(runs => { runs[0].declined = ['hunt: security'] })
  for (const [a, b] of [[file, side], [side, file]]) { put(a, first); put(b, full); assert.deepEqual(declineCounts(f), ['regression:1', 'security:1'], 'one record took only the first decline') }
  rmSync(side)
  put(file, edited(runs => { runs.unshift({ ...runs[0], at: '2020-01-01T00:00:00.000Z' }) }))
  assert.deepEqual(declineCounts(f), ['regression:2', 'security:2'], 'a run that started at another time is another hunt')
  put(result, graph); put(file, edited(runs => { runs.unshift({ ...runs[0], head: 'a'.repeat(40) }) }))
  assert.deepEqual(declineCounts(f), ['regression:2', 'security:2'], 'and so is one at another commit')
  put(file, full)
  // The order of the routed lenses settles the third hunter alone; the first one's log is gone.
  put(result, { ...graph, routing: { ...graph.routing, lenses: ['logic', 'security', 'regression'] } })
  assert.deepEqual(declineCounts(f), ['regression:1', 'security:1'])
  rmSync(join(dir, '002-hunter.jsonl')); assert.deepEqual(declineCounts(f), ['regression:1', 'security:1'], 'the saved list still names the one whose log is gone')
  const steps = []
  scanHuntRecords(join(f.repo, '.git'), { step: ({ path, step, outcome }) => { if (outcome === 'declined') steps.push([path.split('/').at(-1), step]) } })
  assert.deepEqual(steps, [['002-hunter.jsonl', 'security'], ['004-hunter.jsonl', 'regression']], 'a hunter known by its place keeps its lens')
}))
await test('provider-report counts each declined step of recorded hunts once', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security', 'reproduce: F1'], bugs: { logic: [BUG] } })
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  await hunt(f, { decline: ['impact map'] })
  const r = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', f.repo, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const declined = JSON.parse(r.stdout).filter(line => line.declined).map(line => [line.provider, line.step, line.declined])
  assert.deepEqual(declined, [['codex', 'impact-mapper', 1], ['codex', 'reproducer', 1], ['codex', 'security', 1]], r.stdout)
}))
await test('a hunt whose intake cannot be read stops with the ordinary error, before any step', withFixture(async f => {
  const stateDir = join(f.repo, '.git', 'prepared'), logs = []
  mkdirSync(stateDir)
  const run = () => runNativeHunt({ repo: f.repo, stateDir, config: f.config, processRunner: () => assert.fail('nothing is sent'), log: m => logs.push(m) })
  await assert.rejects(run(), { code: 'ENOENT', path: join(stateDir, 'intake.json') })
  put(join(stateDir, 'intake.json'), '{'); await assert.rejects(run(), SyntaxError)
  put(join(stateDir, 'intake.json'), { key: 'fixture', target: { kind: 'branch', label: 'x', base: 'main', head: f.git('rev-parse', 'HEAD') } })
}))

await test("the hunt's own ledger cannot be read: it is set aside whole, one line says so, and the hunt goes on", withFixture(async f => {
  const file = join(f.prep.stateDir, 'ledger.json')
  for (const text of ['{', '{"runs":5}']) {
    writeFileSync(file, text)
    const r = await hunt(f), kept = readdirSync(f.prep.stateDir).filter(name => /^ledger-unreadable-/.test(name)).map(name => readFileSync(join(f.prep.stateDir, name), 'utf8'))
    assert.deepEqual([r.code, r.ledger.status, r.ledger.runs.length, kept.includes(text)], [0, 'done', 1, true], text)
    assert.match(r.logs.join('\n'), /ledger\.json is not .*it is kept as .*ledger-unreadable-.*this hunt starts a new ledger/)
  }
}))
await test('one hunt folder that cannot be listed hides no decline in the others', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  const bad = join(f.repo, '.git/bughunt/0-unlistable'); mkdirSync(bad); chmodSync(bad, 0)
  try {
    if (process.getuid?.() === 0) return // root lists it anyway
    const { lenses, unreadable } = earlierDeclines(join(f.repo, '.git'), f.git('rev-parse', 'HEAD'), 'codex')
    assert.deepEqual([lenses, unreadable.includes('bughunt/0-unlistable')], [['security'], true])
  } finally { chmodSync(bad, 0o755) }
}))
await test("a refused hunt sets nothing aside: another provider's pass at that commit still counts", withFixture(async f => {
  await hunt(f, { decline: ['impact map'], mode: 'fix' }); prepare(f, 'other')
  const file = join(f.prep.stateDir, 'ledger.json'), taken = JSON.parse(readFileSync(join(f.prep.stateDir, 'intake.json'), 'utf8'))
  const coverage = taken.lenses.routed.map(lens => ({ lens, status: 'covered', areas: 1, note: '' }))
  const passing = saveRun(emptyLedger(f.prep.key), taken, { status: 'done', mode: 'discover', head: taken.target.head, findings: [], coverage }, new Date().toISOString())
  writeLedger(file, passing)
  assert.equal(status(f).disposition, 'pass', JSON.stringify(status(f)))
  const before = readFileSync(file, 'utf8'), names = () => readdirSync(f.prep.stateDir).sort(), had = names()
  for (const mode of ['fix', 'propose', 'discover']) {
    const r = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/native-cli.mjs'), '--repo', f.repo, '--base', 'main', '--mode', mode, '--codex-bin', '/nonexistent/codex'], { encoding: 'utf8' })
    assert.equal(r.status, 12, r.stderr); assert.match(r.stdout, /codex already declined impact map .*open to any other provider/); assert.doesNotMatch(r.stdout, NO_RETRY)
    assert.deepEqual([readFileSync(file, 'utf8') === before, names(), status(f).disposition], [true, had, 'pass'], mode)
  }
}))
// Another provider's finished hunt at this commit, over the range intake recorded.
function otherHunt(f, status = 'covered') {
  const taken = JSON.parse(readFileSync(join(f.prep.stateDir, 'intake.json'), 'utf8'))
  const coverage = taken.lenses.routed.map(lens => ({ lens, status, areas: 1, note: '' }))
  writeLedger(join(f.prep.stateDir, 'ledger.json'), saveRun(emptyLedger(f.prep.key), taken, { status: 'done', mode: 'discover', head: taken.target.head, findings: [], coverage }, new Date().toISOString()))
}
const before = (f, base = 'main') => {
  const logs = [], r = beforeRepairHunt({ repo: f.repo, head: f.git('rev-parse', 'HEAD'), provider: 'codex', base, log: line => logs.push(line) })
  return { passed: r.passed, refused: r.refused, logs: logs.join('\n') }
}
for (const [step, mode, stops] of [['hunt: security', 'discover', false], ['reproduce: F1', 'discover', false], ['impact map', 'discover', true], ['repair: F1 #1', 'fix', true]]) {
  await test(`before a repair hunt, after codex declined ${step}: a finished pass is used, and without one it says why`, withFixture(async f => {
    if (mode === 'fix') { otherHunt(f); const file = ledgerAt(f, f.prep.key), l = JSON.parse(readFileSync(file, 'utf8')); l.runs.at(-1).declined = [step]; l.runs.at(-1).status = l.status = 'escalate'; put(file, l) }
    else await hunt(f, { decline: [step], bugs: { logic: [BUG] } })
    prepare(f, 'other')
    const none = before(f)
    assert.deepEqual([none.passed, Boolean(none.refused)], [false, stops])
    assert.match(none.refused ?? none.logs, /No passing hunt to use at [0-9a-f]{12}: no finished \/bughunt covers/)
    otherHunt(f, 'not_covered')
    const gap = before(f)
    assert.equal(gap.passed, false, 'an uncovered lens is still no pass'); assert.match(gap.refused ?? gap.logs, /the one there is manual_review \(.*not covered/)
    otherHunt(f)
    assert.deepEqual(before(f), { passed: true, refused: null, logs: '' })
    const missing = before(f, 'nowhere')
    assert.equal(missing.passed, false); assert.match(missing.refused ?? missing.logs, /the base nowhere is not in this clone \(fetch it first\)/)
    commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n')
    assert.deepEqual(before(f), { passed: false, refused: null, logs: '' }, 'neither the decline nor the pass is at the next commit')
  }))
}
await test('before a repair hunt, when git cannot tell whether a hunt passed, nothing starts and it gives git\'s reason', withFixture(async f => {
  otherHunt(f)
  const hunted = f.git('rev-parse', 'HEAD'), kept = JSON.parse(readFileSync(ledgerAt(f, f.prep.key), 'utf8'))
  put(ledgerAt(f, 'other'), { ...kept, key: 'other' })
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); prepare(f, 'next')
  const tree = f.git('rev-parse', `${hunted}^{tree}`), object = join(f.repo, '.git/objects', tree.slice(0, 2), tree.slice(2))
  await hunt(f, { decline: ['hunt: security'] })
  rmSync(object, { force: true })
  const r = before(f)
  assert.equal(r.passed, false); assert.match(r.refused, /^codex declined a step at [0-9a-f]{12}, and whether another hunt passed there cannot be read: listing [0-9a-f]+: .+/)
  rmSync(ledgerAt(f, f.prep.key))
  assert.deepEqual(before(f), { passed: false, refused: null, logs: '' }, 'with no decline the lookup is not made')
}))
await test('before a repair hunt with no decline, a finished pass does not stand in for it', withFixture(async f => {
  otherHunt(f); assert.deepEqual(before(f), { passed: false, refused: null, logs: '' })
}))
await test('the base is the one intake takes: origin/main when it exists, a local main behind it or missing changes nothing', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  f.git('update-ref', 'refs/remotes/origin/main', 'main')
  prepare(f, 'other'); otherHunt(f)
  f.git('branch', '-qD', 'main'); assert.deepEqual([before(f).passed, huntStatus({ ...f.config, bughuntBase: 'main' }).disposition], [true, 'pass'], 'missing')
  f.git('update-ref', 'refs/heads/main', f.git('commit-tree', '-m', 'unrelated', 'HEAD^{tree}')); assert.deepEqual([before(f).passed, huntStatus({ ...f.config, bughuntBase: 'main' }).disposition], [true, 'pass'], 'another commit')
}))
console.log('== a lock an older version kept')
const gone = () => { const { pid } = spawnSync(process.execPath, ['-e', '']); return pid }
const oldLock = (f, owner, marker = true) => {
  const lock = join(f.repo, '.git/native-hunt.lock'); mkdirSync(lock)
  if (owner !== undefined) put(join(lock, 'owner.json'), owner)
  if (marker) writeFileSync(join(lock, 'refusal-persistence-uncertain'), 'x\n')
  return lock
}
await test("a lock with the old version's marker whose process is gone is cleared, with that process's state lock, and it says so", withFixture(async f => {
  const pid = gone(), lock = oldLock(f, { pid, at: 'x' }), state = join(f.prep.stateDir, 'native.lock')
  put(join(state, 'owner.json'), { pid, at: 'x' })
  const r = await hunt(f)
  assert.deepEqual([r.code, existsSync(lock), existsSync(state)], [0, false, false])
  assert.match(r.logs.join('\n'), /Cleared native-hunt\.lock/)
}))
const NO_PROCESS = /names no process, so it is kept/
for (const [why, says, make] of [['its process is alive', /process \d+ may still run, so it is kept/, f => oldLock(f, { pid: process.pid })],
  ['it names no process', NO_PROCESS, f => oldLock(f)], ['its owner cannot be read', NO_PROCESS, f => oldLock(f, '{')],
  ['its pid is no pid', NO_PROCESS, f => oldLock(f, { pid: '1' })], ['its pid is a group', NO_PROCESS, f => oldLock(f, { pid: -1 })],
  ['it has no marker', /inspect retained work and ownership/, f => oldLock(f, { pid: gone() }, false)],
  ['another process claimed it first', /could not be claimed/, f => { const lock = oldLock(f, { pid: gone() }, false); mkdirSync(join(lock, 'refusal-persistence-uncertain')); return lock }]]) {
  await test(`a lock is kept when ${why}: nothing is sent and the refusal is the lock's`, withFixture(async f => {
    const lock = make(f), before = readdirSync(lock).sort()
    const r = await hunt(f)
    assert.deepEqual([r.sent, r.code, r.ledger], [[], 12, null]); assert.deepEqual(readdirSync(lock).sort(), before)
    assert.match(r.logs.join('\n'), /native-hunt\.lock/); assert.match(r.logs.join('\n'), says)
    await assert.rejects(withNativeRepoLock(f.repo, async () => assert.fail('must not run')), { code: 'HUNT_LOCKED' })
  }))
}
await test("another process's state lock is kept when an old lock is cleared", withFixture(async f => {
  const state = join(f.prep.stateDir, 'native.lock')
  oldLock(f, { pid: gone() }); put(join(state, 'owner.json'), { pid: process.pid })
  const r = await hunt(f)
  assert.deepEqual([r.sent, existsSync(join(state, 'owner.json'))], [[], true])
}))
await test('a lock token that was not issued here does not pass for the lock, and is never looked into', withFixture(async f => {
  oldLock(f, { pid: process.pid }, false)
  let hooks = 0
  for (const lockToken of [{}, new Proxy({}, { get() { hooks += 1; return undefined } })]) {
    const r = await hunt(f, { lockToken })
    assert.deepEqual([r.sent, r.code, hooks], [[], 12, 0])
  }
}))

const twice = (sent, lens) => sent.filter(label => label === `hunt: ${lens}`).length
const report = f => JSON.parse(spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', f.repo, '--json'], { encoding: 'utf8' }).stdout)
await test('Codex reads what a hunter left unread in one follow-up step: the hunt passes, and the report counts both steps', withFixture(async f => {
  const got = await hunt(f, { unread: ['logic', 'security'] })
  assert.equal(got.code, 0, got.logs.join('\n'))
  assert.deepEqual([twice(got.sent, 'logic'), twice(got.sent, 'security'), twice(got.sent, 'regression')], [2, 2, 1])
  assert.deepEqual([row(got.ledger, 'logic').status, row(got.ledger, 'logic').provider, status(f).disposition], ['covered', 'codex', 'pass'])
  const steps = Object.fromEntries(report(f).map(line => [line.step, [line.completed, line.unknown]]))
  assert.deepEqual([steps.logic, steps.security, steps.hunter], [[2, 0], [2, 0], undefined])
}))

await test('a declined follow-up is a declined step: its lens is a gap for another provider, and is not sent again', withFixture(async f => {
  const got = await hunt(f, { unread: ['logic'], followUp: 'declined', bugs: { logic: [BUG] } })
  assert.equal(got.code, 0, got.logs.join('\n'))
  assert.equal(twice(got.sent, 'logic'), 2)
  assert.deepEqual(declinedIn(got.ledger), ['hunt: logic'])
  assert.deepEqual([row(got.ledger, 'logic').status, row(got.ledger, 'logic').declinedBy, row(got.ledger, 'logic').note], ['not_covered', 'codex', NOTE])
  assert.equal(got.ledger.findings.length, 1, 'the bug the first step found is kept')
  assert.equal(status(f).disposition === 'pass', false)
  assert.deepEqual(declineCounts(f), ['logic:1'])
  assert.equal(twice((await hunt(f)).sent, 'logic'), 0)
}))

await test('a follow-up that fails on its own leaves its areas unread: the hunt still finishes with what it found', withFixture(async f => {
  for (const followUp of [124, 1, 'invalid', 'late']) {
    const got = await hunt(f, { unread: ['logic'], followUp, bugs: { logic: [BUG] } })
    assert.equal(got.code, 0, got.logs.join('\n'))
    assert.deepEqual([got.ledger.findings[0].verification_status, row(got.ledger, 'logic').status, row(got.ledger, 'logic').note], ['confirmed', 'partial', '1 area(s) not examined'], String(followUp))
    assert.deepEqual([got.ledger.runs.at(-1).declined, twice(got.sent, 'logic')], [undefined, 2])
  }
  for (const [followUp, code] of [[130, 130], ['billing', 9], ['auth', 10]]) assert.equal((await hunt(f, { unread: ['logic'], followUp })).code, code, `${followUp} still ends the hunt`)
  assert.equal((await hunt(f, { failed: ['hunt: logic'] })).code, 12, 'a first step that fails still ends the hunt')
}))

await test('an answer that came after the follow-up timed out is not taken, and the report does not count it as completed', withFixture(async f => {
  assert.equal((await hunt(f, { unread: ['logic'], followUp: 'late' })).code, 0)
  const { completed, ended } = report(f).find(line => line.step === 'logic')
  assert.deepEqual([completed, ended], [1, 1])
}))

await test('all follow-ups together get half of the time the hunt has left', withFixture(async f => {
  f.config.limits.bughuntTimeoutMinutes = 10; f.config.codex.sessionTimeoutMinutes = 20
  const minutes = []
  await hunt(f, { unread: ['logic'], onStep: (label, opts) => { if (label === 'hunt: logic') minutes.push(opts.timeoutMs / 60_000) } })
  assert.ok(minutes[0] > 8 && minutes[0] <= 10 && minutes[1] > 4 && minutes[1] <= 5, String(minutes))
  // Security's follow-up uses up the whole share (the clock is moved on): the next one is not started, and the hunt finishes.
  const clock = Date.now
  let steps = 0
  try {
    const got = await hunt(f, { unread: ['security', 'logic'], onStep: (label, opts) => {
      if (label === 'hunt: security' && ++steps === 2) Date.now = () => clock() + opts.timeoutMs
    } })
    assert.deepEqual([got.code, twice(got.sent, 'security'), twice(got.sent, 'logic')], [0, 2, 1], got.logs.join('\n'))
    assert.ok(got.logs.some(l => l === 'The follow-up of hunt: logic failed (no time left for it): its areas stay unread and the hunt goes on.'))
  } finally { Date.now = clock }
}))

await test('a limit ends the hunt with no follow-up after it', withFixture(async f => {
  const first = await hunt(f, { unread: ['logic'], limited: ['hunt: regression'] })
  assert.deepEqual([first.code, twice(first.sent, 'logic')], [8, 1])
  const second = await hunt(f, { unread: ['logic', 'security'], followUp: 'limited' })
  assert.deepEqual([second.code, twice(second.sent, 'security'), twice(second.sent, 'logic')], [8, 2, 1])
}))
