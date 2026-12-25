import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest, load, run, REPO } from '../../../scripts/workflow-harness.mjs'
import { disposition, emptyLedger, saveRun } from '../../../core/skills/findings/findings.mjs'

const test = pathToFileURL(realpathSync(process.argv[1] ?? '/')).href === import.meta.url ? nodeTest : workflowTest
const workflow = join(REPO, 'graphs/hunt/workflows/bughunt-flow.js')
const { fn } = load(workflow)
const [head, otherHead] = ['a'.repeat(40), 'b'.repeat(64)]
const intake = { key: 'pr-7', target: { head, mergeBase: 'c'.repeat(40), label: 'PR #7' }, files: [], lenses: { routed: ['logic'] } }
const finding = (finding_id, severity) => ({
  finding_id, severity, head, verification_status: 'confirmed', fix_status: 'none', stale: false,
  confidence: 75, file_path: `${finding_id}.js`, line_range: [1, 1], bug_category: 'logic',
  title: `Fixture ${finding_id}`, description: 'A fixture displays the wrong label',
  expected_behavior: 'first label', actual_behavior: 'second label',
  failure_scenario: { trigger: 'load fixture', path: 'choose label', observable: 'second label' },
  evidence: [{ file: `${finding_id}.js`, line: 1, quote: 'choose label' }], history: [], test_results: [],
})
const findings = [finding('F1', 'HIGH'), finding('F2', 'MEDIUM')]
const at = '2026-12-01T00:00:00.000Z'
const tuple = { role: 'reproducer', finding_id: 'F1', run: at, head }
const limited = { at, head, mode: 'fix', status: 'done', calls: 3, limitations: [tuple] }
const ledger = (runs = [limited], prior = findings) => ({ ...emptyLedger(intake.key), target: intake.target, findings: prior, runs })
const cli = (file, ...args) => spawnSync(process.execPath, [join(REPO, 'core/skills', file), ...args], { encoding: 'utf8' })
const write = (path, value) => writeFileSync(path, JSON.stringify(value))
const read = path => JSON.parse(readFileSync(path, 'utf8'))

async function fixture(work) {
  const dir = mkdtempSync(join(tmpdir(), 'refusal-flow-'))
  const [saved, state, input, script] = ['ledger.json', 'intake.json', 'input.json', 'flow.js'].map(name => join(dir, name))
  const args = { repo: dir, tree: dir, configDir: dir, stateDir: dir, mode: 'fix', fixBranch: 'fixture' }
  const inputCli = (l, runIntake = intake) => {
    write(state, runIntake)
    if (l !== undefined) write(saved, l)
    return cli('findings/findings.mjs', 'input', saved, state, input)
  }
  const fromCli = (l, runIntake) => {
    const r = inputCli(l, runIntake)
    assert.equal(r.status, 0, r.stderr)
    return read(input)
  }
  const fromNative = async l => {
    const { nativeGraphInput } = await import('../skills/bughunt/native-runner.mjs')
    return nativeGraphInput(l, { ...args, intake })
  }
  const inject = () => {
    const r = cli('workflow-state/run-script.mjs', 'INJECTED_INPUT', input, workflow, script)
    assert.equal(r.status, 0, r.stderr + r.stdout)
    return load(script).fn
  }
  try { return await work({ args, input, inputCli, fromCli, fromNative, inject }) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

await test('both input boundaries preserve the entire same-head prior and deduplicate exclusions', () => fixture(async f => {
  const later = '2026-12-02T00:00:00.000Z'
  const repeated = { ...limited, at: later, limitations: [{ ...tuple, run: later }] }
  for (const saved of [ledger(), ledger([limited, repeated])]) {
    for (const readInput of [f.fromCli, f.fromNative]) {
      const input = await readInput(saved)
      assert.deepEqual(input.intake, intake)
      assert.deepEqual(input.prior, findings)
      assert.deepEqual(input.dispatchExcluded, ['F1'])
    }
  }
}))

async function fix(graph, args, id) {
  const gate = (word, verdict, extra = '') => ({ output: `${word}: ${verdict} ${id}${extra}`, exit_code: 0 })
  const outcome = await run(graph, {
    'impact-mapper': [{ callers: [], protections: [], lenses: [] }],
    hunter: [{ lens_token: 'logic-q4m7', findings: [], coverage: [{ status: 'clean', area: 'labels' }] }],
    reproducer: [{ written: true, test_file: 'labels.test.js', how_it_fails: 'wrong label' }],
    runner: [gate('EVIDENCE', 'REPRODUCED'), gate('FIX', 'PASS'), gate('ADVERSARIAL', 'PASS'), gate('COMMIT', 'DONE', ` ${head}`)],
    repairer: [{ root_cause: 'wrong label selected' }],
    'fix-verifier': [{ verdict: 'accept', root_cause_addressed: true, callers_preserved: true, unrelated_changes: [], remaining_risks: [] }],
  }, { ...args, maxRepros: 1, maxRepairAttempts: 1 }, { allowLeftover: true })
  const dispatched = outcome.calls.filter(c => ['reproducer', 'runner', 'repairer', 'fix-verifier'].includes(c.agentType))
  assert.deepEqual(dispatched.map(c => c.label), [
    `reproduce: ${id}`, `run: ${id}`, `repair: ${id} #1`, `fix: ${id}`, `verify fix: ${id} #1`, `adversarial: ${id}`, `commit: ${id}`,
  ])
  assert.equal(outcome.result.status, 'done')
  assert.equal(outcome.result.findings.find(f => f.finding_id === id).fix_status, 'verified')
  return outcome
}

await test('approved limited findings stay open while ordinary findings take the reproduction slot', () => fixture(async f => {
  f.fromCli(ledger())
  for (const graph of [f.inject(), fn]) {
    const input = graph === fn ? await f.fromNative(ledger()) : { ...f.args, dispatchExcluded: [] }
    const { result, logs } = await fix(graph, { ...input, approve: ['F1'] }, 'F2')
    const first = result.findings.find(item => item.finding_id === 'F1')
    assert.deepEqual([first.stale, first.verification_status, first.fix_status], [false, 'confirmed', 'none'])
    const verdict = disposition(result)
    assert.equal(verdict.disposition, 'changes_requested')
    assert.ok(verdict.because.includes('F1'))
    assert.ok(logs.some(line => /approve: F1 .*limitation.*skipped/.test(line)))
    assert.ok(!logs.some(line => /most severe of/.test(line)))
  }
}))

await test('ordinary saves keep original limitations through history rollover', () => fixture(async f => {
  let l = ledger()
  const original = structuredClone(limited), stamps = []
  for (let i = 1; i <= 21; i += 1) {
    stamps.push(new Date(Date.parse(at) + i * 1000).toISOString())
    l = saveRun(l, intake, { status: 'done', findings, limitations: [tuple] }, stamps.at(-1))
    assert.ok(l.runs.slice(1).every(row => !Object.hasOwn(row, 'limitations')))
    if (i === 1 || i === 21) {
      assert.deepEqual(l.runs[0], original)
      assert.deepEqual(l.runs.map(row => row.at), [at, ...stamps.slice(-20)])
      assert.deepEqual(f.fromCli(l).dispatchExcluded, ['F1'])
      assert.deepEqual((await f.fromNative(l)).dispatchExcluded, ['F1'])
    }
  }
  for (const limitations of [[], [tuple]]) {
    const originalRow = { ...limited, limitations }
    const saved = { ...ledger([originalRow]), coverage: 'obsolete coverage' }
    const next = saveRun(saved, intake, { status: 'done', findings }, stamps[0])
    assert.deepEqual(next.coverage, [])
    assert.deepEqual(next.runs[0], originalRow)
  }
}))

await test('both boundaries fail closed on malformed saved rows before producing graph input', () => fixture(async f => {
  const cases = [
    ['non-array', { limitations: {} }], ['null entry', { limitations: [null] }],
    ...[{ finding_id: 'F1', run: at, head }, { ...tuple, extra: true }, { ...tuple, role: 'hunter' },
      { ...tuple, finding_id: 'F01' }, { ...tuple, finding_id: 'F99' },
      { ...tuple, run: 'not a timestamp' }, { ...tuple, run: '2026-12-02T00:00:00.000Z' },
      { ...tuple, head: 'abc' }, { ...tuple, head: otherHead }].map(entry => [JSON.stringify(entry), { limitations: [entry] }]),
    ['noncanonical at', { at: at.replace('.000', ''), limitations: [{ ...tuple, run: at.replace('.000', '') }] }],
    ['invalid head', { head: 'A'.repeat(40), limitations: [{ ...tuple, head: 'A'.repeat(40) }] }],
    ['duplicate', { limitations: [tuple, tuple] }], ['incomplete', { status: 'escalate' }],
    ['other head malformed', { head: otherHead, limitations: [{ ...tuple, head: otherHead, role: 'hunter' }] }],
  ]
  const unsound = /not a sound findings ledger|unsound ledger/
  for (const [name, fields] of cases) {
    const saved = ledger([{ ...limited, ...fields }])
    rmSync(f.input, { force: true })
    for (const existing of [false, true]) {
      const original = Buffer.from([0, 255, 10])
      if (existing) writeFileSync(f.input, original)
      const r = f.inputCli(saved)
      assert.equal(r.status, 1, `${name}: ${r.stderr || r.stdout}`)
      assert.match(r.stderr, unsound, name)
      if (existing) assert.deepEqual(readFileSync(f.input), original, name)
      else assert.ok(!existsSync(f.input), name)
    }
    await assert.rejects(() => f.fromNative(saved), unsound, name)
    const old = { ...saved, runs: [...saved.runs, ...Array(20).fill({ at })] }
    assert.throws(() => saveRun(old, intake, { status: 'done', findings }, at), unsound, name)
  }
}))

await test('only matching saved limitations create exclusions, and raw args cannot manufacture one', () => fixture(async f => {
  for (const key of [intake.key, undefined, 'invalid key']) {
    const runIntake = { ...intake, key }
    if (key === undefined) delete runIntake.key
    assert.deepEqual(f.fromCli(undefined, runIntake), { intake: runIntake, prior: [] })
  }
  const lookalikes = [{ ...findings[0], dispatchExcluded: true, limitations: [tuple], reproduction_artifact: { reason: 'F1 limited' } }, findings[1]]
  const result = { status: 'done', findings: lookalikes, limitations: [tuple], dispatchExcluded: ['F1'] }
  const ordinary = saveRun(ledger([], lookalikes), intake, result, at)
  const offHead = { ...limited, head: otherHead, limitations: [{ ...tuple, head: otherHead }] }
  for (const saved of [emptyLedger(intake.key), ledger([{ at: 'legacy' }]), ledger([offHead]), ledger([{ limitations: [] }]), ordinary]) {
    assert.deepEqual(f.fromCli(saved), { intake, prior: saved.findings })
    const { intake: targetInput, prior, ...hostArgs } = await f.fromNative(saved)
    assert.deepEqual(hostArgs, f.args)
    assert.deepEqual({ intake: targetInput, prior }, { intake, prior: saved.findings })
  }
  await fix(f.inject(), { ...f.args, dispatchExcluded: ['F1'] }, 'F1')
}))

await test('malformed selected exclusions escalate and log before the first agent call', () => fixture(async f => {
  const input = f.fromCli(ledger())
  const reason = 'dispatchExcluded must be a list of unique prior finding IDs'
  for (const value of [null, 'F1', ['F1', 'F1'], ['F99'], [1]]) {
    const selected = { ...input, dispatchExcluded: value }
    write(f.input, selected)
    for (const [graph, args] of [[fn, { ...f.args, ...selected }], [f.inject(), { ...f.args, dispatchExcluded: [] }]]) {
      await assert.doesNotReject(async () => {
        const { result, logs, calls } = await run(graph, {}, args)
        assert.equal(result.status, 'escalate')
        assert.equal(result.reason, reason)
        assert.ok(logs.includes(`escalate: ${reason}`))
        assert.deepEqual(calls, [])
      })
    }
  }
}))

await test('saveRun rejects an unsound limitation even when the row would age out', async () => {
  const { priorRunInput } = await import('../../../core/skills/findings/findings.mjs')
  const invalid = { ...limited, limitations: [{ ...tuple, run: 'wrong' }] }
  const ordinary = Array.from({ length: 20 }, (_, i) => ({
    at: new Date(Date.parse(at) + 1000 * (i + 1)).toISOString(), head, status: 'done',
  }))
  const saved = ledger([invalid, ...ordinary])
  const error = { name: 'Error', message: /^unsound ledger: runs\[0\]\.limitations must bind/ }
  assert.throws(() => priorRunInput(saved, intake), error)
  assert.throws(() => saveRun(saved, intake, { status: 'done', findings }, '2026-12-02T00:00:00.000Z'), error)
  assert.equal(saved.runs[0], invalid)
})

const claims = () => findings.map(f => ({ ...f, confidence: 97, verification_status: 'reproduced',
  reproduction_artifact: { written: true }, test_results: [{ verdict: 'PASS' }],
  fix_status: 'verified', fix_artifact: { commit: f.finding_id === 'F1' ? head : otherHead } }))
await test('dispatch exclusions leave static verdicts and stored claims unchanged', () => fixture(async f => {
  const { readLedger } = await import('../../../core/skills/findings/findings.mjs')
  const saved = ledger([limited], claims())
  const refuted = [{ ...findings[0], verification_status: 'refuted' }, findings[1]]
  const next = saveRun(saved, intake, { status: 'done', findings: refuted }, at)
  assert.deepEqual(next.findings, refuted)
  assert.equal(disposition(next).because.includes('F1'), false)
  for (const input of [f.fromCli(saved), await f.fromNative(saved)]) {
    assert.deepEqual(input.prior, claims())
    assert.deepEqual(input.dispatchExcluded, ['F1'])
  }
  assert.deepEqual(readLedger(join(f.args.stateDir, 'ledger.json'), intake.key), saved)
}))

await test('host recheck skips both limited claims and checks an ordinary missing artifact', () => fixture(async f => {
  const { recheck } = await import('../skills/bughunt/evidence.mjs')
  const dir = f.args.stateDir
  const ordinary = { ...findings[1], reproduction_artifact: { written: true } }
  f.fromCli(ledger([limited], [claims()[0], ordinary]), { ...intake, repo: dir })
  const result = recheck(dir)
  assert.equal(result.checked, 1)
  assert.doesNotMatch(result.lines.join('\n'), /F1/)
  assert.match(result.lines.join('\n'), /F2/)
  assert.deepEqual(read(join(dir, 'ledger.json')).findings[0], claims()[0])
}))

await test('direct commands deny limited IDs before evidence access, even with stale flags', () => fixture(async f => {
  const evidence = await import('../skills/bughunt/evidence.mjs')
  const dir = f.args.stateDir
  f.fromCli(ledger([limited], claims()), { ...intake, repo: dir })
  for (const name of ['repro', 'fix', 'adversarial', 'commit']) {
    assert.throws(() => evidence[name](dir, 'F1'), /saved limitation/, name)
    assert.ok(!existsSync(join(dir, 'evidence')))
  }
  write(join(dir, 'ledger.json'), ledger([{ ...limited, limitations: [null] }]))
  assert.throws(() => evidence.repro(dir, 'F2'), /limitations/)
}))
