// A declined step in the findings ledger: an ordinary gap in one hunt, with one rule for who may take it.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DECLINED_NOTE, declinedSteps, disposition, emptyLedger, ledgerProblems, readLedger, renderReport, saveRun, takerOf } from '../../../core/skills/findings/findings.mjs'
import { awaitingFill, fillableProblem } from '../skills/bughunt/lens-providers.mjs'

const HEAD = 'a'.repeat(40), MB = 'b'.repeat(40)
const covered = lens => ({ lens, status: 'covered', areas: 1, note: '' })
const gap = extra => ({ lens: 'security', status: 'not_covered', areas: 0, note: DECLINED_NOTE, ...extra })
const ledgerWith = (coverage, run = {}, extra = {}) => ({ ...emptyLedger('pr-7'), target: { head: HEAD, mergeBase: MB }, status: 'done', coverage,
  runs: [{ head: HEAD, status: 'done', ...run }], ...extra })
const finding = (severity, artifact) => ({ finding_id: 'F1', title: 'a bug', severity, file_path: 'a.mjs', line_range: [1, 1], bug_category: 'logic',
  failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a', evidence: [], confidence: 75, sources: ['logic'],
  verification_status: 'confirmed', fix_status: 'none', head: HEAD, history: [], test_results: [], reproduction_artifact: artifact })

await test('one rule names who may take an uncovered lens: its assignment, else the provider that did not decline it', () => {
  assert.equal(takerOf(gap({ declinedBy: 'codex' })), 'claude')
  assert.equal(takerOf(gap({ declinedBy: 'claude' })), 'codex')
  assert.equal(takerOf(gap()), 'claude', 'a row an older version saved names no provider: only codex recorded declines')
  assert.equal(takerOf({ lens: 'security', status: 'not_covered', assignedTo: 'codex' }), 'codex')
  for (const row of [null, undefined, 5, 'x', [], {}, covered('security'), { ...gap(), status: 'covered' }, { ...gap(), note: 'the hunter returned nothing' }]) {
    assert.equal(takerOf(row), null, JSON.stringify(row))
  }
})

await test('a declined lens is offered to the other provider and to nobody else, like an assigned one', () => {
  const ledger = ledgerWith([gap({ declinedBy: 'codex' }), covered('logic')], { declined: ['hunt: security'] })
  const intake = { target: { head: HEAD, mergeBase: MB } }, dir = mkdtempSync(join(tmpdir(), 'declined-ledger-'))
  try {
    assert.equal(fillableProblem(ledger, intake, { lenses: ['security'], provider: 'claude' }, dir), null)
    assert.match(fillableProblem(ledger, intake, { lenses: ['security'], provider: 'codex' }, dir), /no lens is open to codex/)
    assert.match(awaitingFill(ledger, dir).join('\n'), /security .*declined by codex/)
  } finally { rmSync(dir, { recursive: true }) }
})

await test('a lens nobody covered is not a pass, and the reason says who declined it', () => {
  const got = disposition(ledgerWith([gap({ declinedBy: 'codex' }), covered('logic')], { declined: ['hunt: security'] }))
  assert.deepEqual(got, { disposition: 'manual_review', because: ['security not covered (declined by codex; open to another provider)'] })
})

await test('a declined reproduction leaves its finding confirmed, and it weighs like any other', () => {
  const declined = { written: false, declinedBy: 'codex', reason: 'provider declined' }
  const at = severity => ledgerWith([covered('logic')], { declined: ['reproduce: F1'] }, { findings: [finding(severity, declined)] })
  for (const severity of ['CRITICAL', 'HIGH', 'MEDIUM']) assert.equal(disposition(at(severity)).disposition, 'changes_requested', severity)
  assert.equal(disposition(at('LOW')).disposition, 'pass')
  assert.equal(disposition(ledgerWith([covered('logic')], {}, { findings: [finding('LOW', null)] })).disposition, 'pass', 'the same as with no decline')
  assert.match(renderReport(at('MEDIUM')), /\*\*Reproduction:\*\* confirmed, no reproduction: provider declined/)
})

await test('the report names every declined step', () => {
  const report = renderReport(ledgerWith([gap({ declinedBy: 'codex' })], { declined: ['hunt: security', 'reproduce: F2'] }))
  assert.match(report, /Declined by the provider: hunt: security, reproduce: F2\./)
  assert.doesNotMatch(renderReport(ledgerWith([covered('logic')])), /Declined by/)
})

await test('a malformed declined list in a saved ledger crashes no reader and blocks nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'declined-ledger-')), file = join(dir, 'ledger.json')
  try {
    for (const declined of [null, 0, '', 'hunt: security', {}, [], [1], [null], [['x']], [{ toString: 1 }], ['hunt: security', 5]]) {
      writeFileSync(file, JSON.stringify(ledgerWith([covered('logic')], { declined })))
      const ledger = readLedger(file, 'pr-7')
      assert.deepEqual(declinedSteps(ledger), Array.isArray(declined) ? declined.filter(x => typeof x === 'string' && x) : [], JSON.stringify(declined))
      assert.equal(disposition(ledger).disposition, 'pass', JSON.stringify(declined))
      assert.equal(typeof renderReport(ledger), 'string')
    }
  } finally { rmSync(dir, { recursive: true }) }
})

await test('declinedBy names a provider and stands only on an uncovered lens; a run still refuses a malformed list', () => {
  assert.deepEqual(ledgerProblems(ledgerWith([gap({ declinedBy: 'codex' })])), [])
  for (const bad of [null, 0, '', 'someone', [], {}]) assert.match(ledgerProblems(ledgerWith([gap({ declinedBy: bad })])).join(), /declinedBy must be one of/, JSON.stringify(bad))
  assert.match(ledgerProblems(ledgerWith([{ ...covered('logic'), declinedBy: 'codex' }])).join(), /only a not_covered row can be declined/)
  for (const declined of [null, 'x', [1], [''], {}]) {
    assert.throws(() => saveRun(emptyLedger('k'), { target: { head: HEAD, mergeBase: MB } }, { status: 'done', findings: [], coverage: [], declined }, '2026-01-01T00:00:00Z'), /declined/)
  }
})
