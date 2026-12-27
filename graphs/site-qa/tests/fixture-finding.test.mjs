import test from 'node:test'
import assert from 'node:assert/strict'
import { ledgerProblems, REPRODUCED_CONFIDENCE, UNREPRODUCED_CAP } from '../../../core/skills/findings/findings.mjs'
import { validateFixtureSnapshots } from '../optional/site-qa/fixture-evidence.mjs'
import { confirmFixtureRegression, promoteFixtureFinding } from '../optional/site-qa/fixture-finding.mjs'

const headLine = "export default (_request, response) => response.writeHead(404, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel=\"icon\" href=\"data:,\"><p>Not found</p>')"
const baseLine = "export default (_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel=\"icon\" href=\"data:,\"><p>Help</p>')"
const target = { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40) }
const expected = { ...target, testFile: 'tests/help.test.mjs' }
const agreement = { verdict: 'confirmed', introduced_by_change: 'yes' }
const agree = () => agreement
const ready = helpStatus => ({ ready: true, path: '/help', homeStatus: 200, helpStatus })

function confirmationInput({ head, mergeBase } = target) {
  return {
    head, mergeBase,
    headSamples: [ready(404), ready(404)], baseSamples: [ready(200), ready(200)],
    sources: { head: headLine + '\n', mergeBase: baseLine + '\n' },
    diff: { head, mergeBase, files: [
      { path: 'README.md', status: 'M' },
      { path: 'help.mjs', status: 'M', addedLines: [[1, headLine]], removedLines: [[1, baseLine]] }
    ] }
  }
}

function snapshots({ head, mergeBase, testFile } = expected) {
  return [100, 200].map((time, index) => ({
    startedAt: time, completedAt: time,
    record: {
      finding_id: 'F1', head, test_file: testFile, verdict: 'REPRODUCED',
      reason: index ? 'Synthetic recheck' : 'Synthetic repro', at: new Date(time).toISOString(),
      runs: ['head', 'merge-base'].map((arm, i) => ({
        kind: 'repro', arm, sha: i ? mergeBase : head, exit: i ? 0 : index + 1, marker: !i,
        timedOut: false, error: null, network: 'blocked, loopback up', processes: 'own PID namespace',
        log: { path: `evidence/logs/run-${index}${i}/${arm}.out`, sha256: 'e'.repeat(64), bytes: 40, complete: true }
      }))
    }
  }))
}

test('confirmation rejects ambiguous observations and inexact source or diff evidence before invoking the skeptic', async () => {
  const cases = [
    ['absent input', () => null],
    ['absent head samples', input => { delete input.headSamples }],
    ['missing repetition', input => { input.baseSamples.pop() }],
    ['extra repetition', input => { input.headSamples.push(ready(404)) }],
    ['sparse observations', input => { delete input.headSamples[1] }],
    ...[0, 1].map(i => [`mixed head at sample ${i + 1}`, input => { input.headSamples[i] = ready(200) }]),
    ['healthy head', input => { input.headSamples = [ready(200), ready(200)] }],
    ...[0, 1].map(i => [`bad base at sample ${i + 1}`, input => { input.baseSamples[i] = ready(404) }]),
    ['failed setup', input => { input.headSamples[1] = { ready: false, error: 'private setup error' } }],
    ['not ready', input => { input.headSamples[1].ready = 'true' }],
    ['bad home', input => { input.headSamples[1].homeStatus = 404 }],
    ['wrong path', input => { input.baseSamples[1].path = '/elsewhere' }],
    ['same commit', input => { input.head = input.diff.head = input.mergeBase }],
    ['mixed commit formats', input => { input.head = input.diff.head = 'a'.repeat(64) }],
    ['abbreviated commit', input => { input.head = input.diff.head = 'abc' }],
    ['uppercase commit', input => { input.mergeBase = input.diff.mergeBase = 'B'.repeat(40) }],
    ['extra handler text', input => { input.sources.head += '// extra\n' }],
    ['absent final LF', input => { input.sources.mergeBase = baseLine }],
    ['wrong handler change', input => { input.sources.head = baseLine + '\n' }],
    ['former empty 404', input => { const empty = 'export default (_request, response) => response.writeHead(404).end()';
      input.sources.head = empty + '\n'; input.diff.files[1].addedLines = [[1, empty]] }],
    ['wrong head range', input => { input.diff.head = 'c'.repeat(40) }],
    ['wrong base range', input => { input.diff.mergeBase = 'c'.repeat(40) }],
    ['unrelated change', input => { input.diff.files.pop() }],
    ['duplicate handler entries', input => { input.diff.files.push(input.diff.files[1]) }],
    ['rename', input => { input.diff.files[1].status = 'R' }],
    ['wrong added line', input => { input.diff.files[1].addedLines = [[2, headLine]] }],
    ['wrong removed text', input => { input.diff.files[1].removedLines = [[1, headLine]] }],
    ['extra tuple', input => { input.diff.files[1].addedLines.push([2, '// extra']) }]
  ]
  let calls = 0
  for (const [label, change] of cases) {
    const input = confirmationInput()
    const changed = change(input)
    assert.equal(await confirmFixtureRegression(changed === null ? null : input, () => { calls++; return agreement }), null, label)
    assert.equal(calls, 0, label)
  }
})

test('confirmation sends only the blind claim and records one capped F1 for an agreeing skeptic', async () => {
  const claim = { file: 'help.mjs', line: 1, path: '/help', expected: 200, actual: 404, quote: headLine }
  const input = confirmationInput()
  input.headSamples[0].reasoning = 'private observation detail'
  input.reasoning = 'private analysis'
  for (const [label, skeptic] of [
    ['missing callback', undefined], ['malformed callback', agreement],
    ['missing verdict', () => undefined], ['malformed result', () => [agreement]],
    ['missing attribution', () => ({ verdict: 'confirmed' })],
    ['refuted', () => ({ ...agreement, verdict: 'refuted' })],
    ['uncertain', () => ({ ...agreement, verdict: 'uncertain' })],
    ['disagreement', () => ({ ...agreement, introduced_by_change: 'no' })],
    ['unsure attribution', () => ({ ...agreement, introduced_by_change: 'unsure' })],
    ['thrown', () => { throw Error('private skeptic detail') }],
    ['rejected', async () => { throw Error('private skeptic detail') }]
  ]) assert.equal(await confirmFixtureRegression(input, skeptic), null, label)

  const claims = []
  for (const length of [40, 64]) {
    const pair = { head: 'a'.repeat(length), mergeBase: 'b'.repeat(length) }
    const ledger = await confirmFixtureRegression(length === 40 ? input : confirmationInput(pair), async (...args) => {
      claims.push(args)
      return { ...agreement, execution_path: 'private skeptic detail' }
    })
    assert.deepEqual(claims.at(-1), [claim])
    assert.ok(ledger, 'a matching fixture and skeptic produce a ledger')
    assert.deepEqual(ledgerProblems(ledger), [])
    assert.deepEqual(ledger.target, pair)
    assert.equal(ledger.findings.length, 1)
    const [finding] = ledger.findings
    assert.equal(finding.finding_id, 'F1')
    assert.equal(finding.head, pair.head)
    assert.equal(finding.file_path, claim.file)
    assert.deepEqual(finding.line_range, [1, 1])
    assert.deepEqual(finding.evidence, [{ file: claim.file, line: claim.line, quote: claim.quote }])
    assert.equal(finding.verification_status, 'confirmed')
    assert.equal(finding.confidence, UNREPRODUCED_CAP)
    assert.deepEqual(finding.test_results, [])
    assert.equal(finding.reproduction_artifact, null)
    assert.deepEqual(historyMoves(finding), [['verification_status', 'candidate', 'confirmed']])
    assert.equal(finding.history[0].why, 'The blind fixture skeptic agreed.')
    assert.doesNotMatch(JSON.stringify(ledger), /private/)
  }
  assert.equal(claims.length, 2)
})

const historyMoves = finding => finding.history.map(({ field, from, to }) => [field, from, to])

test('promotion reconciles a copy from the recheck record after both snapshots pass', async () => {
  const before = await confirmFixtureRegression(confirmationInput(), agree)
  const original = structuredClone(before)
  const pair = snapshots()
  const after = promoteFixtureFinding(before, expected, pair)
  assert.notEqual(after, before)
  assert.deepEqual(ledgerProblems(after), [])
  assert.deepEqual(after.target, target)
  const [finding] = after.findings
  assert.equal(finding.verification_status, 'reproduced')
  assert.equal(finding.confidence, REPRODUCED_CONFIDENCE)
  assert.deepEqual(finding.test_results, [
    { kind: 'repro', arm: 'head', sha: target.head, exit: 2, timedOut: false, marker: true, error: null },
    { kind: 'repro', arm: 'merge-base', sha: target.mergeBase, exit: 0, timedOut: false, marker: false, error: null }
  ])
  assert.deepEqual(finding.reproduction_artifact, { verdict: 'REPRODUCED', reason: pair[1].record.reason })
  assert.deepEqual(historyMoves(finding), [
    ['verification_status', 'candidate', 'confirmed'],
    ['verification_status', 'confirmed', 'reproduced']
  ])
  assert.deepEqual(finding.history.map(h => h.why), ['The blind fixture skeptic agreed.', 'evidence recheck: Synthetic recheck'])
  assert.deepEqual(before, original)
})

test('promotion rejects invalid findings, stale evidence, and internally valid evidence for a different base', async () => {
  const ledger = await confirmFixtureRegression(confirmationInput(), agree)
  const original = structuredClone(ledger)
  const substituted = { ...expected, mergeBase: 'c'.repeat(40) }
  const substitutedPair = snapshots(substituted)
  assert.doesNotThrow(() => validateFixtureSnapshots(substituted, substitutedPair))
  const stale = snapshots()
  stale[1].record.at = new Date(stale[1].startedAt - 1).toISOString()
  const reused = snapshots()
  reused[1].record.runs[0].log.path = reused[0].record.runs[0].log.path
  const badMarker = snapshots()
  badMarker[1].record.runs[0].marker = false
  const [confirmed] = ledger.findings
  for (const [label, input, commits, pair, error] of [
    ['missing snapshots', ledger, expected, undefined],
    ['one snapshot', ledger, expected, snapshots().slice(0, 1)],
    ['missing marker', ledger, expected, badMarker],
    ['reused capture', ledger, expected, reused],
    ['stale recheck with fresh capture paths', ledger, expected, stale],
    ['substituted merge-base', ledger, substituted, substitutedPair],
    ['missing target', { ...ledger, target: null }, expected, snapshots()],
    ['unserializable ledger version', { ...ledger, version: 1n }, expected, snapshots(), { message: 'Invalid confirmed fixture target' }],
    ['no F1', { ...ledger, findings: [] }, expected, snapshots()],
    ['another finding', { ...ledger, findings: [confirmed, { ...confirmed, finding_id: 'F2' }] }, expected, snapshots()],
    ['unconfirmed F1', { ...ledger, findings: [{ ...confirmed, verification_status: 'candidate' }] }, expected, snapshots()],
    ['wrong finding head', { ...ledger, findings: [{ ...confirmed, head: target.mergeBase }] }, expected, snapshots()]
  ]) {
    const before = structuredClone(input)
    assert.throws(() => promoteFixtureFinding(input, commits, pair), error, label)
    assert.deepEqual(input, before, label)
  }
  assert.deepEqual(ledger, original)
  assert.equal(ledger.findings[0].verification_status, 'confirmed')
})
