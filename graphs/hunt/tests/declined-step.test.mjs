// A step the provider declines is a recorded outcome of a discover hunt: the other steps still run and their
// results are kept, the declined request is never sent again, and the hunt never reads as a pass.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'
import { prepareHunt, readHunt } from '../skills/bughunt/land.mjs'
import { intake } from '../skills/bughunt/intake.mjs'
import { refusalInventory } from '../skills/bughunt/refusal-resolution.mjs'
import { resolveIncident } from './owner-terminal.mjs'
import { automationBlock, commitOf, reviewStatus } from '../skills/bughunt/review-status.mjs'
import { publishAdditionalNativeRefusal } from '../skills/bughunt/native-status.mjs'
import { disposition, emptyLedger, ledgerProblems, renderReport, saveRun } from '../../../core/skills/findings/findings.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const NOTE = 'not reviewed (provider declined)'
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }

// The owner-terminal helper only resolves receipts in a repository named like this.
function fixture() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'decision-')))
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

// Runs one hunt with a scripted provider. `decline` lists the step labels it declines; `bugs` maps a lens to its findings.
async function hunt(f, { decline = [], limited = [], bugs = {}, mode = 'discover', beforeDecline = () => {}, beforeLimit = () => {}, onStep = () => {}, recheck = null, elsewhere = {}, ...options } = {}) {
  const sent = [], logs = [], commands = []
  const declines = label => decline === 'hunters' ? label.startsWith('hunt: ') : decline.includes(label)
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') {
      commands.push(argv.join(' '))
      if (recheck === null || argv[1] !== 'recheck') return runNativeProcess(bin, argv, opts)
      writeFileSync(opts.logFile, 'RECHECK: FAIL\n'); writeFileSync(`${opts.logFile}.stderr`, '')
      return recheck
    }
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    sent.push(label)
    onStep(label)
    writeFileSync(`${opts.logFile}.stderr`, '')
    if (limited.includes(label)) {
      beforeLimit()
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }) + '\n')
      return 1
    }
    if (declines(label)) {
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
  return { ...run, sent, logs, commands }
}
const withFixture = fn => async () => { const f = fixture(); try { await fn(f) } finally { f.close() } }
const dropReceipts = f => {
  const common = join(f.repo, '.git')
  for (const name of readdirSync(common)) if (name.startsWith('native-hunt-refusal')) rmSync(join(common, name), { recursive: true })
}
const declinedIn = ledger => [...(ledger.runs.at(-1).declined ?? [])].sort()
const row = (ledger, lens) => ledger.coverage.find(c => c.lens === lens)

await test('a declined hunter is recorded, the other lenses finish and their findings are kept', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], bugs: { logic: [BUG] } })
  assert.equal(r.ledger.status, 'done')
  assert.deepEqual([row(r.ledger, 'security').status, row(r.ledger, 'security').note], ['not_covered', NOTE])
  for (const lens of ['logic', 'regression']) assert.equal(row(r.ledger, lens).status, 'covered')
  assert.deepEqual(r.ledger.findings.map(x => [x.title, x.verification_status]), [[BUG.title, 'confirmed']])
  assert.deepEqual(declinedIn(r.ledger), ['hunt: security'])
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
  assert.deepEqual(declinedIn(r.ledger), ['reproduce: F1'])
  assert.ok(r.ledger.coverage.every(c => c.status === 'covered'))
}))

await test('two declines are both recorded', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security', 'hunt: regression'] })
  assert.deepEqual(declinedIn(r.ledger), ['hunt: regression', 'hunt: security'])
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

// The gate reads the receipt before the ledgers, so a ledger published in between must not count by itself.
await test('a hunt with a declined step does not cover its head or a docs commit after it, even with no receipt to be found', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'] })
  assert.equal(r.ledger.status, 'done')
  dropReceipts(f)
  const unreviewed = () => {
    const got = reviewStatus(f.repo, 'HEAD', { base: 'main' })
    assert.deepEqual([got.hunted, got.disposition], [false, undefined])
    assert.match(got.reason, /the provider declined hunt: security/)
  }
  unreviewed()
  writeFileSync(join(f.repo, 'notes.md'), '# notes\n'); f.git('add', '.'); f.git('commit', '-qm', 'docs')
  unreviewed()
}))

await test('a usage limit after a decline keeps the refusal exit code and says both', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], limited: ['hunt: logic', 'hunt: regression'] })
  assert.deepEqual([r.code, r.ledger.status, r.outcome.kind], [12, 'escalate', 'provider_refusal'])
  assert.deepEqual(declinedIn(r.ledger), ['hunt: security'])
  assert.match(r.ledger.reason, /declined/); assert.match(r.ledger.reason, /limit/i)
}))

await test('a usage limit without a decline keeps its own exit code', withFixture(async f => {
  const r = await hunt(f, { limited: ['hunt: security'] })
  assert.notEqual(r.code, 12); assert.notEqual(r.code, 0)
  assert.equal(r.outcome, undefined)
}))

await test('when every hunter declines, the ledger and the report name each one', withFixture(async f => {
  const r = await hunt(f, { decline: 'hunters' })
  const all = r.sent.filter(label => label.startsWith('hunt: ')).sort()
  assert.ok(all.length >= 3)
  assert.deepEqual([r.code, r.ledger.status], [12, 'escalate'])
  assert.deepEqual(declinedIn(r.ledger), all)
  const report = readFileSync(join(f.prep.stateDir, 'report.md'), 'utf8')
  for (const text of [r.ledger.reason, report]) for (const label of all) assert.ok(text.includes(label), `${label} in: ${text}`)
}))

await test('when every hunter declines at a new head, the earlier hunt is left as it was', withFixture(async f => {
  const first = await hunt(f, { bugs: { logic: [BUG] } })
  assert.equal(first.ledger.status, 'done')
  writeFileSync(join(f.repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); f.git('add', '.'); f.git('commit', '-qm', 'next')
  const head = f.git('rev-parse', 'HEAD')
  f.prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp: 'next' })
  assert.ok(f.prep.stateDir, JSON.stringify(f.prep))
  // prepareHunt sets the earlier ledger aside; a hunt started from the command line keeps it.
  writeFileSync(join(f.prep.stateDir, 'ledger.json'), JSON.stringify(first.ledger))
  const r = await hunt(f, { decline: 'hunters' })
  assert.equal(r.ledger.status, 'escalate')
  assert.equal(r.commands.some(c => / recheck /.test(c)), false, 'reproductions of the earlier head must not run at this one')
  assert.deepEqual([r.ledger.target, r.ledger.findings, r.ledger.coverage], [first.ledger.target, first.ledger.findings, first.ledger.coverage])
  assert.equal(r.ledger.runs.at(-1).head, head)
  assert.ok(declinedIn(r.ledger).length >= 3)
  assert.equal(declinedIn({ runs: [r.ledger.runs[0]] }).length, 0)
}))

await test('a declined step that stops the hunt is named in the ledger too', withFixture(async f => {
  const r = await hunt(f, { decline: ['impact map'] })
  assert.deepEqual(declinedIn(r.ledger), ['impact map'])
}))

await test('a run records its declines whether or not it finished, and a malformed list is rejected', () => {
  const intake = { target: { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) } }
  const result = { status: 'done', findings: [], coverage: [], declined: ['hunt: errors'] }
  const first = saveRun(emptyLedger('k'), intake, result, '2026-01-01T00:00:00.000Z')
  assert.deepEqual(first.runs[0].declined, ['hunt: errors'])
  assert.equal(disposition(first).disposition, 'manual_review')
  const second = saveRun(first, intake, { ...result, declined: undefined }, '2026-01-02T00:00:00.000Z')
  assert.equal('declined' in second.runs[1], false)
  const third = saveRun(second, intake, { ...result, status: 'escalate' }, '2026-01-03T00:00:00.000Z')
  assert.deepEqual(third.runs[2].declined, ['hunt: errors'])
  for (const bad of ['hunt: errors', null, [], [1], [''], {}]) {
    assert.ok(ledgerProblems({ ...first, runs: [{ ...first.runs[0], declined: bad }] }).some(p => p.includes('declined')), JSON.stringify(bad))
  }
})

await test('a malformed decline is refused when a run is saved, and the saved ledger is left alone', withFixture(async f => {
  const intake = { key: 'k', target: { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) } }
  const result = { status: 'done', findings: [], coverage: [] }
  const file = name => join(f.repo, '.git', name)
  writeFileSync(file('intake.json'), JSON.stringify(intake))
  const save = value => {
    writeFileSync(file('result.json'), JSON.stringify(value))
    return spawnSync(process.execPath, [join(REPO, 'core/skills/findings/findings.mjs'), 'save', file('ledger.json'), file('intake.json'), file('result.json')], { encoding: 'utf8' })
  }
  for (const bad of [{ step: 'hunt: errors' }, {}, 'hunt: errors', '', null, 0, 1, true, false, [''], [1], ['hunt: errors', null], [['hunt: errors']]]) {
    assert.throws(() => saveRun(emptyLedger('k'), intake, { ...result, declined: bad }, '2026-01-01T00:00:00.000Z'), /declined/, JSON.stringify(bad))
    const r = save({ ...result, declined: bad })
    assert.deepEqual([r.status, existsSync(file('ledger.json'))], [1, false], JSON.stringify(bad))
  }
  assert.equal(save({ ...result, declined: ['hunt: errors', 'hunt: logic'] }).status, 0)
  assert.deepEqual(JSON.parse(readFileSync(file('ledger.json'), 'utf8')).runs[0].declined, ['hunt: errors', 'hunt: logic'])
  assert.equal('declined' in saveRun(emptyLedger('k'), intake, { ...result, declined: [] }, '2026-01-01T00:00:00.000Z').runs[0], false)
}))

// Both PR gates, for the checked-out branch, as PR 7 into main.
function gates(f) {
  const gh = join(f.repo, '.git', 'fake-gh'), head = f.git('rev-parse', 'HEAD')
  writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify({ number: 7, headRefOid: head, baseRefName: 'main' })}'\n`); chmodSync(gh, 0o755)
  f.git('update-ref', 'refs/remotes/origin/main', 'main')
  const env = { ...process.env, PANDASTACK_GATE_GH: gh }
  return ['gh pr create --base main --title x --body y', 'gh pr merge 7 --squash'].map(cmd => gateDecision(cmd, f.repo, { env }))
}
await test('with its receipts, a declined hunt names every declined step and says a person decides, at both PR gates too', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security', 'hunt: regression'] })
  // A decline at another head is not this one's.
  const other = join(f.repo, '.git', 'bughunt', 'other')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, 'ledger.json'), JSON.stringify({ runs: [{ head: 'f'.repeat(40), at: '2026-12-27T00:00:00Z', declined: ['hunt: logic'] }] }))
  for (const said of [reviewStatus(f.repo, 'HEAD', { base: 'main' }).reason, ...gates(f)]) {
    assert.match(said, /the provider declined (hunt: security, hunt: regression|hunt: regression, hunt: security)\. A person decides/)
    assert.doesNotMatch(said, /Run `|no finished/)
  }
  // Without the ledgers, the receipt still names its own step.
  rmSync(join(f.prep.stateDir, 'ledger.json'))
  assert.match(reviewStatus(f.repo, 'HEAD', { base: 'main' }).reason, /the provider declined hunt: (security|regression)\. A person decides/)
}))
// Values JSON can hold that throw when they are made into text or a number.
const NO_TEXT = { toString: 1, valueOf: 1 }
await test('a malformed decline in a ledger never hides a receipt, and holds the PR by itself', withFixture(async f => {
  const spoil = join(f.repo, '.git', 'bughunt', 'spoiled'), head = commitOf(f.repo, 'HEAD')
  const save = (run, target) => writeFileSync(join(spoil, 'ledger.json'), JSON.stringify({ target, runs: [{ head, at: '2026-12-27T00:00:00Z', declined: ['hunt: logic'], ...run }] }))
  const shapes = [[{ declined: [NO_TEXT] }], [{ declined: ['hunt: logic', NO_TEXT, 5, null, ''] }], [{ declined: NO_TEXT }], [{ declined: null }],
    [{ head: NO_TEXT }], [{ head: null }], [{ at: NO_TEXT }], [{}, { pr: NO_TEXT }]]
  const held = (why, asked) => {
    for (const [run, target] of shapes) {
      save(run, target)
      const s = reviewStatus(f.repo, 'HEAD', { base: 'main', ...asked })
      assert.deepEqual([s.hunted, s.blocked, s.retryable], [false, true, false], `${JSON.stringify(run)}: ${JSON.stringify(s)}`)
      const said = `${JSON.stringify(run)}: ${s.reason}`
      if (run.head !== undefined && !asked?.receipt) assert.match(s.reason, /no readable commit.*hunt: logic/, said)
      assert.match(s.reason, why, said); assert.match(s.reason, /A person decides/, said)
      assert.doesNotMatch(s.reason, /object|undefined|null|, ,/, said)
    }
  }
  mkdirSync(spoil, { recursive: true })
  held(/hunt: logic|a step it does not name|no readable commit/, { pr: 7 })
  rmSync(join(spoil, 'ledger.json')) // a recorded decline stops the next hunt
  await hunt(f, { decline: ['hunt: security'] })
  held(/^Provider refusal at .* declined hunt: security/, { receipt: true })
}))
for (const [what, decline] of [['finished', ['hunt: security']], ['unfinished', ['impact map']]]) {
  await test(`with no receipt, both PR gates send a declined, ${what} hunt to a person and never ask for another hunt`, withFixture(async f => {
    await hunt(f, { decline })
    dropReceipts(f)
    for (const said of gates(f)) {
      assert.match(said, new RegExp(`the provider declined ${decline[0]}.*A person decides`))
      assert.doesNotMatch(said, /Run `|no finished/)
    }
    const s = reviewStatus(f.repo, 'HEAD', { base: 'main' })
    assert.deepEqual([s.hunted, s.blocked, s.retryable], [false, true, false], 'the callers that start hunts stop on these')
  }))
}
await test('a declined hunt of a branch already in the base says nothing about later branches', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  dropReceipts(f)
  f.git('switch', '-q', 'main'); f.git('merge', '-q', '--ff-only', 'feature/test'); f.git('switch', '-qc', 'feature/later')
  writeFileSync(join(f.repo, 'later.mjs'), 'export const later = 1;\n'); f.git('add', '.'); f.git('commit', '-qm', 'later')
  const s = reviewStatus(f.repo, 'HEAD', { base: 'main' })
  assert.deepEqual([s.hunted, s.blocked], [false, undefined])
  assert.match(s.reason, /no finished \/bughunt/)
}))

await test('a changed checkout outranks a usage limit after a decline: exit 4, and the reason says all three', withFixture(async f => {
  f.config.maxConcurrentSubagents = 1
  let moved = false
  const r = await hunt(f, { decline: ['hunt: security'], limited: ['hunt: logic', 'hunt: regression'],
    beforeLimit: () => { if (!moved) { moved = true; f.git('commit', '-q', '--allow-empty', '-m', 'moved') } } })
  assert.equal(r.code, 4)
  assert.match(r.ledger.reason, /Declined: hunt: security.*changed protected git state.*limit/i)
}))
await test('a changed checkout outranks a usage limit with no decline too', withFixture(async f => {
  const r = await hunt(f, { limited: ['hunt: security'], beforeLimit: () => f.git('commit', '-q', '--allow-empty', '-m', 'moved') })
  assert.equal(r.code, 4)
  assert.match(r.ledger.reason, /changed protected git state.*limit/i)
}))

await test('when the final refusal status cannot be saved, the earlier review is left as it was', withFixture(async f => {
  const first = await hunt(f, { bugs: { logic: [BUG] } })
  writeFileSync(join(f.repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b) + 0;\n'); f.git('add', '.'); f.git('commit', '-qm', 'next')
  f.prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp: 'next' })
  assert.ok(f.prep.stateDir, JSON.stringify(f.prep))
  writeFileSync(join(f.prep.stateDir, 'ledger.json'), JSON.stringify(first.ledger))
  let statusFile = null, blocked = false
  // Blocks the status file only once every hunter has ended and its status was saved.
  const blockAtEnd = () => {
    if (blocked || !statusFile || !existsSync(statusFile)) return false
    const hunters = JSON.parse(readFileSync(statusFile, 'utf8')).leaves.filter(l => l.role === 'hunter')
    if (hunters.length < 3 || hunters.some(l => ['active', 'pending'].includes(l.state))) return false
    rmSync(statusFile); mkdirSync(statusFile); blocked = true
    return false
  }
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: dir => { statusFile = join(dir, 'status.json') }, stopped: blockAtEnd })
  assert.ok(blocked)
  assert.ok(r.sent.includes('hunt: logic') && r.sent.includes('hunt: regression'))
  assert.deepEqual([r.code, r.ledger.status, r.ledger.runs.at(-1).status], [12, 'escalate', 'escalate'])
  assert.deepEqual([r.ledger.target, r.ledger.findings, r.ledger.coverage], [first.ledger.target, first.ledger.findings, first.ledger.coverage])
  assert.match(r.ledger.reason, /Declined: hunt: security.*status could not be saved/)
  assert.equal(r.commands.some(c => / recheck /.test(c)), false)
  assert.ok(existsSync(join(f.repo, '.git', 'native-hunt.lock')))
}))

await test('a failed recheck after a decline: both ledger reasons name the decline first, then the recheck', withFixture(async f => {
  const r = await hunt(f, { decline: ['hunt: security'], recheck: 1 })
  assert.deepEqual([r.code, r.ledger.status], [12, 'escalate'])
  for (const reason of [r.ledger.reason, r.ledger.runs.at(-1).reason]) assert.match(reason, /Declined: hunt: security.*recheck did not complete/)
}))
await test('a stop after the recheck names the decline first in both ledger reasons too', withFixture(async f => {
  let rechecked = false
  const native = join(f.prep.stateDir, 'native')
  const passed = name => /recheck\.jsonl$/.test(name) && /^RECHECK: PASS/m.test(readFileSync(join(native, name), 'utf8'))
  const r = await hunt(f, { decline: ['hunt: security'], stopped: () => rechecked ||= existsSync(native) && readdirSync(native, { recursive: true }).some(passed) })
  assert.ok(rechecked)
  assert.equal(r.code, 12)
  for (const reason of [r.ledger.reason, r.ledger.runs.at(-1).reason]) assert.match(reason, /Declined: hunt: security.*stopped|Declined: hunt: security.*recheck/)
}))

// Every reader below runs with the receipt deleted: the saved ledger alone must be enough to remember a decline.
const ledgerAt = (f, key) => join(f.repo, '.git', 'bughunt', key, 'ledger.json')
const saveLedger = (f, key, ledger) => { mkdirSync(join(ledgerAt(f, key), '..'), { recursive: true }); writeFileSync(ledgerAt(f, key), JSON.stringify({ ...ledger, key })) }
const commitCode = (f, text) => { writeFileSync(join(f.repo, 'index.mjs'), text); f.git('add', '.'); f.git('commit', '-qm', 'next'); return f.git('rev-parse', 'HEAD') }
const byAPerson = /the provider declined .*A person decides/
async function declinedWithNoReceipt(f, options = {}) {
  const r = await hunt(f, { decline: ['hunt: security'], ...options })
  assert.equal(r.outcome.kind, 'provider_refusal')
  dropReceipts(f)
  return r
}

await test('ledger only: a passing hunt under another key does not override a decline at the same head', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f)
  const clean = structuredClone(ledger)
  delete clean.runs[0].declined
  clean.coverage = clean.coverage.map(c => ({ ...c, status: 'covered', note: '' }))
  for (const key of ['aaa', 'zzz']) saveLedger(f, key, clean)
  for (const said of gates(f)) assert.match(said, byAPerson)
  const s = reviewStatus(f.repo, 'HEAD', { base: 'main' })
  assert.deepEqual([s.hunted, s.blocked, s.retryable, s.disposition], [false, true, false, undefined])
}))

await test('ledger only: a declined reproduction is never sent again, at that head or a later one', withFixture(async f => {
  const first = await declinedWithNoReceipt(f, { decline: ['reproduce: F1'], bugs: { logic: [BUG] } })
  assert.ok(first.sent.includes('reproduce: F1'))
  const before = readFileSync(ledgerAt(f, first.ledger.key), 'utf8')
  const again = await hunt(f)
  assert.deepEqual([again.sent, again.commands, again.code, again.ledger, again.refusalCode], [[], [], 12, null, 'REFUSAL_STATE_INVALID'])
  assert.match(again.logs.join('\n'), byAPerson)
  commitCode(f, 'export const add = (a, b) => Number(a) + Number(b) + 0;\n')
  const prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp: 'later' })
  assert.match(String(prep.detail ?? prep.error), byAPerson)
  assert.equal(readFileSync(ledgerAt(f, first.ledger.key), 'utf8'), before)
}))

await test('ledger only: intake, a fill and the build driver all stop at the decline', withFixture(async f => {
  await declinedWithNoReceipt(f)
  assert.throws(() => intake({ repo: f.repo, branch: 'feature/test', base: 'main' }, new Date().toISOString()), byAPerson)
  const r = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/intake.mjs'), 'graph-input', f.prep.stateDir], { encoding: 'utf8' })
  assert.equal(r.status, 1); assert.match(r.stderr, byAPerson)
  const stop = automationBlock(f.repo, f.git('rev-parse', 'HEAD'))
  assert.deepEqual([stop?.blocked, stop?.retryable], [true, false]); assert.match(stop.reason, byAPerson)
}))

await test('a hunt with a declined step is not a finished hunt to land or clean up after', withFixture(async f => {
  const r = await declinedWithNoReceipt(f)
  assert.equal(r.ledger.status, 'done')
  assert.equal(readHunt({ stateDir: f.prep.stateDir, key: r.ledger.key, head: f.git('rev-parse', 'HEAD') }).finished, false)
}))

await test('ledger only: a later clean run in the same ledger, or a ledger set aside, does not hide the decline', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f)
  const head = f.git('rev-parse', 'HEAD'), key = ledger.key
  const clean = { ...ledger.runs[0], head: 'e'.repeat(40) }
  delete clean.declined
  saveLedger(f, key, { ...ledger, runs: [...ledger.runs, clean] })
  assert.match(reviewStatus(f.repo, head, { base: 'main' }).reason, byAPerson)
  saveLedger(f, key, ledger)
  renameSync(ledgerAt(f, key), join(ledgerAt(f, key), '..', 'ledger-20261226T000000Z.json'))
  assert.match(reviewStatus(f.repo, head, { base: 'main' }).reason, byAPerson)
  assert.equal((await hunt(f)).sent.length, 0)
}))

await test('ledger only: a rewritten PR is still held by its decline; another PR is not', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f)
  saveLedger(f, ledger.key, { ...ledger, target: { ...ledger.target, kind: 'pr', label: 'PR #7', pr: 7 } })
  f.git('switch', '-qC', 'feature/test', 'main')
  const head = commitCode(f, 'export const add = (a, b) => a + b + 1;\n')
  assert.match(reviewStatus(f.repo, head, { base: 'main', pr: 7 }).reason, byAPerson)
  assert.equal(reviewStatus(f.repo, head, { base: 'main', pr: 8 }).blocked, undefined)
}))

await test('once the owner resolves the receipt, a new full hunt at that head runs and can pass', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  const [entry] = refusalInventory(join(f.repo, '.git'))
  resolveIncident(f.repo, entry.digest, 'Reviewed by the owner')
  await new Promise(done => setTimeout(done, 5))
  f.prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp: 'fresh' })
  assert.ok(f.prep.stateDir, JSON.stringify(f.prep))
  const r = await hunt(f)
  assert.deepEqual([r.code, r.ledger.status], [0, 'done'])
  const s = reviewStatus(f.repo, 'HEAD', { base: 'main' })
  assert.deepEqual([s.hunted, s.disposition], [true, 'pass'], s.reason)
}))

await test('a decline stays in the ledger however many runs come after it', () => {
  const intake = { target: { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) } }, result = { status: 'done', findings: [], coverage: [] }
  let ledger = saveRun(emptyLedger('k'), intake, { ...result, declined: ['hunt: errors'] }, '2026-01-01T00:00:00.000Z')
  for (let i = 0; i < 30; i += 1) ledger = saveRun(ledger, intake, result, '2026-01-02T00:00:00.000Z')
  assert.deepEqual([ledger.runs[0].declined, ledger.runs.length], [['hunt: errors'], 21])
})

// A reader overlapping a writer: `change` runs once, right after the reader's first fs call `name` on a path that matches.
function during(name, matches, change, read) {
  const real = fs[name]
  let changed = false
  fs[name] = (path, ...rest) => {
    const value = real(path, ...rest)
    if (!changed && matches(String(path))) { changed = true; change() }
    return value
  }
  syncBuiltinESMExports()
  try { const answer = read(); assert.ok(changed, 'the change never ran'); return answer }
  finally { fs[name] = real; syncBuiltinESMExports() }
}
// Moves the receipts out of the Git directory and returns the function that puts them back.
function setReceiptsAside(f) {
  const common = join(f.repo, '.git'), aside = mkdtempSync(join(tmpdir(), 'receipts-'))
  const names = readdirSync(common).filter(name => name.startsWith('native-hunt-refusal'))
  assert.ok(names.length)
  for (const name of names) renameSync(join(common, name), join(aside, name))
  return () => { for (const name of names) renameSync(join(aside, name), join(common, name)); rmSync(aside, { recursive: true }) }
}
const cleanCopy = ledger => {
  const clean = structuredClone(ledger)
  for (const r of clean.runs) delete r.declined
  clean.coverage = clean.coverage.map(c => ({ ...c, status: 'covered', note: '' }))
  return clean
}
const status = (f, head = 'HEAD', options = { base: 'main' }) => reviewStatus(f.repo, head, options)

await test('a ledger archived while a review reads the records still blocks it, with or without a new ledger in its place', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f), live = ledgerAt(f, ledger.key), clean = cleanCopy(ledger)
  saveLedger(f, 'zzz', clean)
  for (const replace of [false, true]) {
    const archived = join(dirname(live), `ledger-${replace}.json`)
    const s = during('readdirSync', path => path === dirname(live), () => {
      renameSync(live, archived)
      if (replace) saveLedger(f, ledger.key, clean)
    }, () => status(f))
    assert.deepEqual([s.hunted, s.blocked, s.retryable], [false, true, false]); assert.match(s.reason, byAPerson)
    renameSync(archived, live)
  }
}))

await test('records that never stop moving block the review', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f), live = ledgerAt(f, ledger.key), dir = dirname(live)
  saveLedger(f, 'zzz', cleanCopy(ledger)); rmSync(live)
  const real = fs.readdirSync
  let n = 0
  fs.readdirSync = (path, ...rest) => { if (String(path) === dir) writeFileSync(join(dir, `ledger-${n += 1}.json`), JSON.stringify(cleanCopy(ledger))); return real(path, ...rest) }
  syncBuiltinESMExports()
  try { const s = status(f); assert.deepEqual([s.hunted, s.blocked], [false, true]); assert.match(s.reason, /kept changing.*A person decides/) }
  finally { fs.readdirSync = real; syncBuiltinESMExports() }
}))

await test('setting a ledger aside never overwrites one set aside before', withFixture(async f => {
  const { ledger } = await hunt(f), dir = dirname(ledgerAt(f, ledger.key))
  const earlier = JSON.stringify({ ...ledger, runs: [{ ...ledger.runs[0], head: 'e'.repeat(40), declined: ['hunt: security'] }] })
  writeFileSync(join(dir, 'ledger-same.json'), earlier)
  const prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp: 'same' })
  assert.ok(prep.stateDir, JSON.stringify(prep))
  assert.equal(readFileSync(join(dir, 'ledger-same.json'), 'utf8'), earlier)
  assert.equal(readdirSync(dir).filter(name => /^ledger-.*\.json$/.test(name)).length, 2)
}))

await test('from the moment of a decline, while the hunt goes on, an earlier pass no longer counts, even with no receipt', withFixture(async f => {
  await hunt(f)
  assert.equal(status(f).disposition, 'pass')
  const seen = []
  const r = await hunt(f, { decline: ['hunt: security'], onStep: label => {
    if (!label.startsWith('hunt: ') || label === 'hunt: security') return
    const restore = setReceiptsAside(f)
    try { seen.push(status(f), ...gates(f)) } finally { restore() }
  } })
  assert.ok(seen.length >= 3)
  for (const s of seen) assert.match(typeof s === 'string' ? s : s.reason, byAPerson)
  assert.deepEqual([r.ledger.status, r.ledger.runs.length, declinedIn(r.ledger)], ['done', 2, ['hunt: security']])
}))

await test('every decline so far is in the saved ledger before the next step, and a killed hunt leaves it there', withFixture(async f => {
  const seen = []
  const read = () => JSON.parse(readFileSync(ledgerAt(f, JSON.parse(readFileSync(join(f.prep.stateDir, 'intake.json'))).key)))
  await hunt(f, { decline: ['hunt: security', 'reproduce: F1'], bugs: { logic: [BUG], regression: [{ ...BUG, line_range: [1, 1], title: 'another defect', bug_category: 'regression', failure_scenario: { ...BUG.failure_scenario, observable: 'other' } }] },
    onStep: label => { if (!['impact map', 'hunt: security'].includes(label)) seen.push([label, read()]) } })
  assert.ok(seen.length)
  for (const [label, ledger] of seen) {
    assert.deepEqual([ledger.status, ledger.runs.length], ['escalate', 1], label)
    assert.ok(declinedIn(ledger).includes('hunt: security'), label)
    assert.deepEqual(ledgerProblems(ledger), [])
  }
}))

await test('a receipt published after a review read the receipts, but before it answers, blocks it', withFixture(async f => {
  const { ledger } = await hunt(f), passing = readFileSync(ledgerAt(f, ledger.key), 'utf8')
  await hunt(f, { decline: ['hunt: security'] })
  const publish = setReceiptsAside(f)
  writeFileSync(ledgerAt(f, ledger.key), passing)
  assert.equal(status(f).disposition, 'pass')
  const s = during('readFileSync', path => path === ledgerAt(f, ledger.key), publish, () => status(f))
  assert.deepEqual([s.hunted, s.blocked, s.retryable, s.kind], [false, true, false, 'provider_refusal'])
}))

await test('a shallow history does not prove a head independent of a decline; a complete one does', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f)
  const head = commitCode(f, 'export const add = (a, b) => a + b + 2;\n')
  const clean = cleanCopy(ledger)
  clean.runs[0].head = clean.target.head = head
  const shallow = realpathSync(mkdtempSync(join(tmpdir(), 'shallow-')))
  try {
    assert.equal(spawnSync('git', ['clone', '-q', '--depth', '1', `file://${f.repo}`, shallow]).status, 0)
    const s = { repo: shallow }
    saveLedger(s, 'aaa', clean)
    assert.equal(status(s, head, {}).disposition, 'pass')
    saveLedger(s, ledger.key, ledger)
    const held = status(s, head, {})
    assert.deepEqual([held.hunted, held.blocked], [false, true]); assert.match(held.reason, byAPerson)
    assert.match(automationBlock(shallow, head)?.reason ?? '', byAPerson)
  } finally { rmSync(shallow, { recursive: true, force: true }) }
  // In the complete clone, a decline at a commit it does not have, or on another branch, holds nothing here.
  f.git('switch', '-qc', 'other', 'main')
  const other = commitCode(f, 'export const add = (a, b) => b + a;\n')
  for (const at of [ledger.runs[0].head, 'e'.repeat(40)]) {
    saveLedger(f, ledger.key, { ...ledger, runs: [{ ...ledger.runs[0], head: at }] })
    assert.equal(status(f, other).blocked, undefined, at)
  }
}))

await test('a decline in a ledger that is unsound, cut off or a fill still blocks, and so does a ledger that cannot be read', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f), live = ledgerAt(f, ledger.key), clean = cleanCopy(ledger), text = JSON.stringify(ledger)
  saveLedger(f, 'aaa', clean); rmSync(live)
  assert.equal(status(f).disposition, 'pass')
  const pipe = () => assert.equal(spawnSync('mkfifo', [live]).status, 0)
  for (const junk of ['', '{', '[]', 'null', '{"version":9}', '{"runs":{}}', '{"runs":[null]}', '{"runs":[5]}', pipe, () => mkdirSync(live)]) {
    if (typeof junk === 'string') writeFileSync(live, junk); else junk()
    // In a process of its own: a read that waits for a writer would stop this one too.
    const r = spawnSync(process.execPath, [join(REPO, 'graphs/hunt/skills/bughunt/review-status.mjs'), 'status', '--repo', f.repo, '--head', 'HEAD', '--base', 'main'], { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' })
    assert.equal(r.signal, null, `${junk}: never answered`)
    const s = JSON.parse(r.stdout)
    assert.deepEqual([s.hunted, s.blocked, s.retryable], [false, true, false], String(junk)); assert.match(s.reason, /ledger.*A person decides/)
    rmSync(live, { recursive: true })
  }
  for (const damaged of [JSON.stringify({ ...ledger, version: 9 }), text.slice(0, text.indexOf('"declined"') + 14)]) {
    writeFileSync(live, damaged)
    const s = status(f)
    assert.deepEqual([s.hunted, s.blocked], [false, true], damaged.slice(-40)); assert.match(s.reason, /A person decides/)
  }
  rmSync(live)
  const fill = join(dirname(ledgerAt(f, 'other')), 'fills', `${ledger.runs[0].head}-claude`)
  mkdirSync(fill, { recursive: true }); writeFileSync(join(fill, 'ledger.json'), text)
  assert.match(status(f).reason ?? '', byAPerson)
}))

await test('a pass found by branch is held by a decline of the pull request its ledger names', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f)
  const pr = { ...ledger.target, kind: 'pr', label: 'PR #7', pr: 7 }
  saveLedger(f, ledger.key, { ...ledger, target: pr, runs: [{ ...ledger.runs[0], head: 'e'.repeat(40) }] })
  saveLedger(f, 'zzz', { ...cleanCopy(ledger), target: { ...pr, pr: 8, label: 'PR #8' } })
  assert.equal(status(f).disposition, 'pass')
  saveLedger(f, 'zzz', { ...cleanCopy(ledger), target: pr })
  assert.match(status(f).reason ?? '', byAPerson)
}))

await test('a decline whose pull request cannot be read may be of this one: it holds after a rewrite too', withFixture(async f => {
  const { ledger } = await declinedWithNoReceipt(f), old = ledger.runs[0].head, pr = { ...ledger.target, kind: 'pr', label: 'PR #7', pr: 7 }
  f.git('switch', '-qc', 'rewritten', 'main')
  const head = commitCode(f, 'export const add = (a, b) => b + a;\n'), clean = cleanCopy(ledger)
  clean.runs[0].head = clean.target.head = head
  saveLedger(f, 'zzz', clean)
  const ask = target => { saveLedger(f, ledger.key, { ...ledger, target, runs: [{ ...ledger.runs[0], head: old }] }); return status(f, 'HEAD', { base: 'main', pr: 7 }) }
  for (const known of [{ ...pr, pr: 8 }, { ...pr, pr: '8' }, { ...pr, kind: 'branch', pr: null }]) assert.equal(ask(known).disposition, 'pass', JSON.stringify(known))
  for (const damaged of [{ a: 1 }, [7], true, 0, -7, 1.5, '', 'x', '#7', null]) assert.equal(ask({ ...pr, pr: damaged }).blocked, true, JSON.stringify(damaged))
  for (const target of [undefined, null, 5, 'x']) assert.equal(ask(target).blocked, true, String(target))
}))

await test('a ledger changed during the hunt is kept for inspection, not overwritten by a decline', withFixture(async f => {
  const { ledger } = await hunt(f), changed = JSON.stringify({ ...ledger, reason: 'changed by something else' })
  const r = await hunt(f, { decline: ['hunt: security'], beforeDecline: () => writeFileSync(ledgerAt(f, ledger.key), changed) })
  assert.deepEqual([r.code, r.ledger, r.outcome.kind], [4, null, 'provider_refusal'])
  assert.equal(readFileSync(ledgerAt(f, ledger.key), 'utf8'), changed)
  assert.equal(status(f).blocked, true)
}))

const refusals = (f, script = 'scripts/pandastack.mjs', args = ['refusal', 'list']) => {
  const r = spawnSync(process.execPath, [join(REPO, script), ...args, '--repo', f.repo], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}
await test('a decline whose receipt was moved is still listed, with where the receipt is and the name that puts it back', withFixture(async f => {
  const common = join(f.repo, '.git'), primary = join(common, 'native-hunt-refusal.json'), incidents = join(common, 'bughunt/incidents')
  assert.deepEqual(refusals(f), [])
  const { ledger } = await hunt(f, { decline: ['hunt: security', 'hunt: regression'] }), head = ledger.runs[0].head
  const [{ digest }, ...more] = refusals(f)
  assert.deepEqual(more, [], 'a receipt in its place covers every step declined at that commit')
  assert.doesNotMatch(status(f).reason, /receipt is missing/)
  mkdirSync(incidents)
  renameSync(primary, join(incidents, 'moved.json'))
  const row = { state: 'receipt_missing', head, steps: ledger.runs[0].declined, ledgers: [`bughunt/${ledger.key}/ledger.json`] }
  const found = { ...row, digest, archived: 'bughunt/incidents/moved.json', putBackAs: 'native-hunt-refusal.json' }
  for (const got of [refusals(f), refusals(f, 'graphs/hunt/skills/bughunt/refusal-cli.mjs', ['list'])]) assert.deepEqual(got, [found])
  for (const said of [status(f).reason, ...gates(f)]) {
    // The command it prints works from any folder, for the repository that is held.
    const command = /A person decides\. Its receipt is missing: see `(.+)`/.exec(said)?.[1]
    const r = spawnSync('/bin/sh', ['-c', command], { cwd: '/', encoding: 'utf8' })
    assert.deepEqual(JSON.parse(r.stdout), [found], said + r.stderr)
  }
  // A second hunt's receipt takes the first place, so this one goes back under its own hash.
  const bytes = readFileSync(join(incidents, 'moved.json'))
  f.git('switch', '-qc', 'other', 'main'); commitCode(f, 'export const add = (a, b) => b + a;\n')
  f.prep = prepareHunt({ repo: f.repo, target: 'other', base: 'main', stamp: 'other' })
  await hunt(f, { decline: ['hunt: security'] })
  const beside = refusals(f)
  assert.deepEqual(beside.map(r => r.state), ['active', 'receipt_missing']); assert.equal(beside[1].putBackAs, `native-hunt-refusal-${digest}.json`)
  writeFileSync(join(common, beside[1].putBackAs), bytes, { mode: 0o600 })
  assert.deepEqual(refusals(f).map(r => r.state), ['active', 'active'])
  // Both moved: the names offered work together. An altered file, a link or a pipe is never offered.
  renameSync(primary, join(incidents, 'second.json')); rmSync(join(common, beside[1].putBackAs))
  const both = refusals(f)
  assert.equal(new Set(both.map(r => r.putBackAs)).size, 2); assert.ok(both.some(r => r.putBackAs === 'native-hunt-refusal.json'))
  for (const r of both) writeFileSync(join(common, r.putBackAs), readFileSync(join(common, r.archived)), { mode: 0o600 })
  assert.deepEqual(refusals(f).map(r => r.digest).sort(), both.map(r => r.digest).sort())
  dropReceipts(f); rmSync(join(incidents, 'second.json')); writeFileSync(join(incidents, 'moved.json'), `${bytes} `)
  fs.symlinkSync('moved.json', join(incidents, 'link.json')); assert.equal(spawnSync('mkfifo', [join(incidents, 'pipe.json')]).status, 0)
  assert.deepEqual(refusals(f).map(r => [r.state, r.archived, r.putBackAs]), [['receipt_missing', null, null], ['receipt_missing', null, null]])
}))
await test('a resolved decline is not listed as missing its receipt; a damaged ledger is listed as what it is', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  resolveIncident(f.repo, refusals(f)[0].digest, 'Reviewed by the owner')
  assert.deepEqual(refusals(f).map(r => r.state), ['resolved_with_limitation'])
  mkdirSync(join(f.repo, '.git/bughunt/broken')); writeFileSync(join(f.repo, '.git/bughunt/broken/ledger.json'), '{')
  const [, damaged] = refusals(f)
  assert.deepEqual([damaged.state, damaged.ledgers], ['record_unreadable', ['bughunt/broken/ledger.json']]); assert.match(damaged.problem, /damaged ledger/)
}))
await test('hunt records that cannot be listed do not hide the receipts that can', withFixture(async f => {
  await hunt(f, { decline: ['hunt: security'] })
  const closed = join(f.repo, '.git/bughunt/closed')
  mkdirSync(closed, { mode: 0o000 })
  try {
    const [receipt, unread] = refusals(f)
    assert.deepEqual([receipt.state, unread.state], ['active', 'record_unreadable']); assert.match(unread.problem, /EACCES/)
  } finally { fs.chmodSync(closed, 0o700) }
}))
await test('a receipt already in its place, resolved, is never offered again for a later decline', withFixture(async f => {
  const common = join(f.repo, '.git'), incidents = join(common, 'bughunt/incidents')
  await hunt(f, { decline: ['hunt: security'] })
  mkdirSync(incidents); fs.copyFileSync(join(common, 'native-hunt-refusal.json'), join(incidents, 'first.json'))
  resolveIncident(f.repo, refusals(f)[0].digest, 'Reviewed by the owner')
  f.prep = prepareHunt({ repo: f.repo, target: 'feature/test', base: 'main', stamp: 'again' })
  await hunt(f, { decline: ['hunt: security'] })
  const [, second] = refusals(f), name = `native-hunt-refusal-${second.digest}.json`
  renameSync(join(common, name), join(common, 'kept'))
  assert.deepEqual(refusals(f).map(r => [r.state, r.archived ?? null]), [['resolved_with_limitation', null], ['receipt_missing', null]])
  // An additional receipt has no status file: the hash in its own name shows that it is unchanged.
  renameSync(join(common, 'kept'), join(incidents, name))
  const [, missing] = refusals(f)
  assert.deepEqual([missing.digest, missing.archived, missing.putBackAs], [second.digest, `bughunt/incidents/${name}`, name])
  writeFileSync(join(common, name), readFileSync(join(common, missing.archived)), { mode: 0o600 })
  assert.deepEqual(refusals(f).map(r => r.state), ['resolved_with_limitation', 'active'])
}))
await test('two ledgers with the same declined commit are one row, and a file name with spaces is found', withFixture(async f => {
  const common = join(f.repo, '.git')
  const { ledger } = await hunt(f, { decline: ['hunt: security'] })
  saveLedger(f, 'copy', ledger)
  mkdirSync(join(common, 'bughunt/incidents')); renameSync(join(common, 'native-hunt-refusal.json'), join(common, 'bughunt/incidents/receipt (1).json'))
  const [row, ...more] = refusals(f)
  assert.deepEqual([more, row.ledgers.length, row.archived, row.putBackAs], [[], 2, 'bughunt/incidents/receipt (1).json', 'native-hunt-refusal.json'])
}))
await test("a pull request's additional receipt is never offered under the first receipt's name, where it is not valid", withFixture(async f => {
  const common = join(f.repo, '.git'), incidents = join(common, 'bughunt/incidents')
  const { ledger } = await hunt(f, { decline: ['hunt: security'] }), head = ledger.runs[0].head
  const first = JSON.parse(readFileSync(join(common, 'native-hunt-refusal.json'), 'utf8'))
  const { digest } = publishAdditionalNativeRefusal({ common, runDir: join(common, first.run.directory), leaf: first.leaf, protocol: first.protocol,
    intake: { target: { kind: 'pr', label: 'PR #7', pr: 7, base: 'main', head, url: 'https://github.com/o/r/pull/7' } } })
  mkdirSync(incidents); renameSync(join(common, `native-hunt-refusal-${digest}.json`), join(incidents, `native-hunt-refusal-${digest}.json`))
  rmSync(join(common, 'native-hunt-refusal.json'))
  assert.deepEqual(refusals(f).map(r => [r.digest, r.putBackAs]), [[digest, null]])
}))
await test('importing the command never runs it or fails, whatever the first argument is', () => {
  const url = new URL('../skills/bughunt/refusal-cli.mjs', import.meta.url).href
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)}); console.log('imported')`, 'list'], { encoding: 'utf8' })
  assert.deepEqual([r.status, r.stdout], [0, 'imported\n'], r.stderr)
})
