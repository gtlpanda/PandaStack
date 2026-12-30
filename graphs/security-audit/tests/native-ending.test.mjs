// A Codex run that cannot be complete still finishes what it has: its journal takes no call once the run is marked incomplete, so a gate that stops a part of the run while
// other leaves are still needed must not end it there. Whole runs on the fake `codex`, through audit-native.mjs; no model is called.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { fakeAudit } from './native-fake-audit.mjs'
import { seeded, unitInput } from './ledger-fixtures.mjs'
import { finishRun } from '../skills/security-audit/audit-findings.mjs'
import { stopHunting } from '../skills/security-audit/audit-ledger.mjs'
import { advanceState, loadRun, markIncomplete, nextStep } from '../skills/security-audit/audit-run.mjs'

await test('a budget that funds only some verifiers: they run, the report is written and the run ends incomplete', { skip: NO_LINUX_STORES }, async () => {
  const f = fakeAudit('ending-budget')
  const run = await f.run(['--budget', '22'])
  assert.equal(run.code, 5, run.lines.join('\n'))
  assert.match(run.lines.at(-1), /^AUDIT: DONE status=incomplete /)
  assert.ok(run.sent.some(l => /^v\d+$/.test(l)) && run.sent.some(l => /^r\d+$/.test(l)), 'the funded candidate was validated and verified')
  assert.equal(meta(run.dir).incomplete_reason, 'validation_budget_exhausted')
  assert.match(readFileSync(join(run.dir, 'REPORT.md'), 'utf8'), /INCOMPLETE\*\* \(`validation_budget_exhausted`\)/)
})

await test('a verifier whose result is unusable twice does not end the run before the other records are verified', { skip: NO_LINUX_STORES }, async () => {
  const f = fakeAudit('ending-unusable', { fail: '^v01' })
  const run = await f.run()
  assert.equal(run.code, 5, run.lines.join('\n'))
  assert.deepEqual(run.sent.filter(l => l.startsWith('v01')), ['v01', 'v01-t2'])
  assert.deepEqual(run.sent.filter(l => l.startsWith('r')).filter(l => !l.startsWith('recon')).sort(), ['r02', 'r03', 'r04'])
  assert.equal(meta(run.dir).run_status, 'incomplete')
  assert.ok(existsSync(join(run.dir, 'REPORT.md')))
})

await test('a Codex run that stopped hunting goes on to its candidates, and ends incomplete even with nothing left unresolved', () => {
  const run = seeded([unitInput('a'), unitInput('b')])
  mkdirSync(join(run.runDir, 'native-dispatch'))
  advanceState(run.runDir, 'merge-wave', { wave: 1 })
  assert.equal(stopHunting(run.runDir, 'stopped_here'), 2)
  assert.deepEqual([meta(run.runDir).run_status, meta(run.runDir).incomplete_reason], ['in_progress', null], 'the journal still takes the verifiers')
  assert.equal(nextStep(loadRun(run.runDir)).step, 'write-findings', 'not another critic')
  markIncomplete(run.runDir, 'a_later_reason')
  const file = join(import.meta.dirname, '..', 'skills', 'security-audit', 'audit-findings.mjs')
  assert.equal(spawnSync(process.execPath, [file, 'write', run.runDir], { encoding: 'utf8' }).status, 0)
  assert.deepEqual([meta(run.runDir).run_status, meta(run.runDir).incomplete_reason], ['incomplete', 'stopped_here'], 'the first reason stands')
  assert.equal(finishRun(run.runDir).status, 'incomplete')
})

await test('stopped straight after seed, for any reason: a Codex run still validates the records an earlier run left it; with none, or without a journal, it goes to its report', () => {
  const state = { version: 1, last: 'seed', wave: 0, critic_kind: null }
  const carried = [{ status: 'planned', prior_status: 'prior_needs_validation' }, { status: 'planned', prior_status: 'prior_confirmed_same_source' }]
  const codex = { run_status: 'in_progress', profile: 'standard', ending_reason: 'stopped_here' }
  const report = { step: 'report', reason: 'stopped_here' }
  assert.deepEqual(nextStep({ meta: codex, state, ledger: carried }), { step: 'consolidate' })
  assert.deepEqual(nextStep({ meta: codex, state, ledger: carried.slice(1) }), { step: 'validate' })
  assert.deepEqual(nextStep({ meta: codex, state, ledger: [{ status: 'deferred' }] }), report)
  assert.deepEqual(nextStep({ meta: { run_status: 'incomplete', profile: 'standard', incomplete_reason: 'stopped_here' }, state, ledger: carried }), report)
})

await test('a Codex run whose findings could not be written goes to its report, which says why', () => {
  const state = { version: 1, last: 'write-findings', wave: 1, critic_kind: 'final-clean', write_failed: true }
  const meta = { run_status: 'in_progress', profile: 'standard', ending_reason: 'findings_validation_failed' }
  assert.deepEqual(nextStep({ meta, state, ledger: [], findings: undefined }), { step: 'report', reason: 'findings_validation_failed' })
  assert.throws(() => nextStep({ meta: { ...meta, ending_reason: undefined }, state, ledger: [], findings: undefined }), /findings\.json is missing/)
})
