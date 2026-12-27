// A step the provider declines is a recorded outcome of a discover hunt: the other steps still run and their
// results are kept, the declined request is never sent again, and the hunt never reads as a pass.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { disposition, emptyLedger, ledgerProblems, renderReport, saveRun } from '../../../core/skills/findings/findings.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const NOTE = 'not reviewed (provider declined)'
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }

function fixture() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'declined-step-')))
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
  return { repo, prep, config, close: () => rmSync(repo, { recursive: true, force: true }) }
}

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// Runs one hunt with a scripted provider. `decline` lists the step labels it declines; `bugs` maps a lens to its findings.
async function hunt(f, { decline = [], bugs = {}, mode = 'discover', beforeDecline = () => {}, elsewhere = {}, ...options } = {}) {
  const sent = [], logs = []
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    sent.push(label)
    writeFileSync(`${opts.logFile}.stderr`, '')
    if (decline.includes(label)) {
      beforeDecline(dirname(opts.logFile))
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } }) + '\n')
      return 1
    }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'impact-mapper') result.lenses = [{ lens: 'security', relevant: true, why: 'scripted', focus: [] }]
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      result = { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: bugs[lens] ?? [] }
    }
    if (role === 'skeptic') Object.assign(result, { verdict: 'confirmed', introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  const run = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config,
    mode, fixBranch: f.prep.branch, processRunner, elsewhere, log: line => logs.push(line), isolationProbe: () => ({ pidns: true }), ...options })
  return { ...run, sent, logs }
}
const withFixture = fn => async () => { const f = fixture(); try { await fn(f) } finally { f.close() } }
const row = (ledger, lens) => ledger.coverage.find(c => c.lens === lens)

await test('a declined hunter is recorded, the other lenses finish and their findings are kept', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], bugs: { logic: [BUG] } })
  assert.equal(r.ledger.status, 'done')
  assert.deepEqual([row(r.ledger, 'security').status, row(r.ledger, 'security').note], ['not_covered', NOTE])
  for (const lens of ['logic', 'regression']) assert.equal(row(r.ledger, lens).status, 'covered')
  assert.deepEqual(r.ledger.findings.map(x => [x.title, x.verification_status]), [[BUG.title, 'confirmed']])
  assert.deepEqual(r.ledger.declined, ['hunt: security'])
  assert.match(readFileSync(join(f.prep.stateDir, 'report.md'), 'utf8'), /security: not_covered[^\n]*not reviewed \(provider declined\)/)
  assert.equal(r.outcome.kind, 'provider_refusal')
  assert.equal(r.code, 12, 'a caller that reads only the exit code must not take this for a pass')
}))

await test('a declined request is sent once, and a later hunt at the same head sends nothing', withFixture(async f => {
  const first = await hunt(f, { decline: ['hunt: security'] })
  assert.equal(first.sent.filter(label => label === 'hunt: security').length, 1)
  const again = await hunt(f)
  assert.deepEqual(again.sent, [])
  assert.deepEqual([again.code, again.ledger, again.outcome.kind], [12, null, 'provider_refusal'])
}))

await test('a declined reproducer leaves its finding confirmed and the hunt finishes', withFixture(async f => {
  const r = await hunt(f, { decline: ['reproduce: F1'], bugs: { logic: [BUG] } })
  assert.equal(r.ledger.status, 'done')
  const [finding] = r.ledger.findings
  assert.equal(finding.verification_status, 'confirmed')
  assert.deepEqual([finding.reproduction_artifact.written, finding.reproduction_artifact.reason], [false, NOTE])
  assert.deepEqual(r.ledger.declined, ['reproduce: F1'])
  assert.ok(r.ledger.coverage.every(c => c.status === 'covered'))
}))

await test('two declines are both recorded', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security', 'hunt: regression'] })
  assert.deepEqual([...r.ledger.declined].sort(), ['hunt: regression', 'hunt: security'])
  for (const lens of ['security', 'regression']) assert.equal(row(r.ledger, lens).note, NOTE)
  assert.equal(row(r.ledger, 'logic').status, 'covered')
  const status = JSON.parse(readFileSync(r.outcome.statusFile, 'utf8'))
  assert.deepEqual(status.leaves.filter(l => l.state === 'blocked').map(l => l.label).sort(), ['hunt: regression', 'hunt: security'])
}))

await test('a hunt with a declined step never reads as a pass, even when only a LOW finding is left', withFixture(async f => {
  const low = { ...BUG, severity: 'LOW' }
  const r = await hunt(f, { decline: ['reproduce: F1'], bugs: { logic: [low] } })
  const finding = { ...r.ledger.findings[0], severity: 'LOW' }
  const got = disposition({ ...r.ledger, findings: [finding] })
  assert.deepEqual([got.disposition, got.because], ['manual_review', [`reproduce: F1 ${NOTE}: a person decides`]])
  const gate = reviewStatus(f.repo, 'HEAD', { base: 'main' })
  assert.deepEqual([gate.hunted, gate.blocked], [false, true])
}))

await test('a declined impact map still stops the hunt', withFixture(async f => {
  const r = await hunt(f, { decline: ['impact map'] })
  assert.deepEqual(r.sent, ['impact map'])
  assert.deepEqual([r.code, r.ledger.status, r.outcome.kind], [12, 'escalate', 'provider_refusal'])
}))

await test('a declined skeptic stops the hunt, and no referee or reproducer is asked about that finding', withFixture(async f => {
  const r = await hunt(f, { decline: ['skeptic: F1'], bugs: { logic: [BUG] } })
  assert.equal(r.sent.at(-1), 'skeptic: F1')
  assert.deepEqual([r.code, r.ledger.status], [12, 'escalate'])
  const saved = JSON.parse(readFileSync(r.outcome.statusFile, 'utf8')).provisionalFindings
  assert.deepEqual(saved.map(x => x.verificationStatus), ['contested'])
}))

await test('a decline whose receipt cannot be saved stops everything and keeps the locks', withFixture(async f => {
  const receipt = join(f.repo, '.git', 'native-hunt-refusal.json')
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: () => mkdirSync(receipt) })
  assert.deepEqual(r.sent, ['impact map', 'hunt: security'])
  assert.equal(r.code, 12)
  assert.notEqual(r.ledger?.status, 'done')
  assert.ok(existsSync(join(f.repo, '.git', 'native-hunt.lock')))
}))

await test('a recorded decline whose status cannot be saved stops the other steps and keeps the locks', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: runDir => mkdirSync(join(runDir, 'status.json')) })
  assert.ok(existsSync(join(f.repo, '.git', 'native-hunt-refusal.json')), 'the receipt itself was saved')
  assert.deepEqual(r.sent, ['impact map', 'hunt: security'])
  assert.deepEqual([r.code, r.ledger.status, r.outcome.kind], [12, 'escalate', 'provider_refusal'])
  assert.ok(existsSync(join(f.repo, '.git', 'native-hunt.lock')))
}))

await test('a repair hunt still stops at a declined hunter', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], mode: 'fix' })
  assert.deepEqual(r.sent, ['impact map', 'hunt: security'])
  assert.deepEqual([r.code, r.ledger.status], [12, 'escalate'])
}))

await test('another failure after a decline still leaves the hunt unfinished', withFixture(async f => {
  f.config.maxConcurrentSubagents = 1
  let declined = false
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: () => { declined = true }, stopped: () => declined })
  assert.deepEqual([r.ledger.status, r.outcome.kind], ['escalate', 'provider_refusal'])
  assert.notEqual(r.code, 0)
  assert.equal(r.sent.includes('hunt: logic'), false)
}))

await test('the ledger keeps declines only from the run that made them, and rejects a malformed list', () => {
  const intake = { target: { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) } }
  const result = { status: 'done', findings: [], coverage: [], declined: ['hunt: errors'] }
  const first = saveRun(emptyLedger('k'), intake, result, '2026-01-01T00:00:00.000Z')
  assert.deepEqual(first.declined, ['hunt: errors'])
  assert.equal(disposition(first).disposition, 'manual_review')
  const second = saveRun(first, intake, { ...result, declined: undefined }, '2026-01-02T00:00:00.000Z')
  assert.equal('declined' in second, false)
  for (const bad of ['hunt: errors', null, [], [1], [''], {}]) {
    assert.ok(ledgerProblems({ ...emptyLedger('k'), declined: bad }).some(p => p.startsWith('declined')), JSON.stringify(bad))
  }
})
