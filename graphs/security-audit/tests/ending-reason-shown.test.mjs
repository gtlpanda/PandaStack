// A run with a dispatch journal that stopped hunting still has candidates to verify, and can only end incomplete. Whoever reads it before its report, with `audit-run.mjs status` or in the
// partial report, is told why it stopped. No model is called.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { mergeWave, planWave } from '../skills/security-audit/audit-ledger.mjs'
import { partialReportContext, publishPartialReport } from '../skills/security-audit/audit-report.mjs'
import { advanceState, loadRun, nextStep, recordSpend } from '../skills/security-audit/audit-run.mjs'
import { finishRun } from '../skills/security-audit/audit-findings.mjs'
import { recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { openAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'
import { audit } from './audit-fixtures.mjs'
import { assignments, candidateOf, hunterResult, hunterUnit, readJsonFile, seeded, unitInput } from './ledger-fixtures.mjs'
import { fakeAudit } from './native-fake-audit.mjs'
import { stage } from './stage-fixtures.mjs'

const linux = { skip: NO_LINUX_STORES }
const BUDGET = 40
const REASON = 'critic_budget_exhausted'

// One unit, hunted, with one candidate that waits for its verifier. The budget is gone when the critic is due, so its gate stops the hunt. No unit is left to defer, so no unit carries the reason.
function stoppedWithCandidate() {
  const { runDir } = seeded([unitInput('a')], { args: ['--budget', String(BUDGET)] })
  openAuditJournal({ runDir, invocationLimit: BUDGET }).close()
  planWave(runDir)
  advanceState(runDir, 'hunt')
  mergeWave(runDir, Object.fromEntries(Object.entries(assignments(runDir)).map(([agent, ids]) => [agent,
    hunterResult(ids.map(id => hunterUnit(id, agent, { disposition: 'candidate', candidate_fingerprints: ['fp-a'] })), { candidates: [candidateOf('fp-a')] })])))
  recordSpend(runDir, 'earlier-stages', BUDGET)
  assert.match(stage(['plan', runDir]).stdout, new RegExp(REASON), 'the critic\'s gate stops the hunt')
  assert.deepEqual(readJsonFile(runDir, 'candidates.json').map(c => c.fingerprint), ['fp-a'])
  return runDir
}

await test('status says why a run that still has candidates to verify stopped hunting', linux, () => {
  const status = audit(['status', stoppedWithCandidate()])
  assert.equal(status.status, 0, status.stdout + status.stderr)
  assert.ok(status.stdout.includes(REASON), `status leaves out the recorded reason ${REASON}:\n${status.stdout}`)
})

await test('the partial report says why a run that still has candidates to verify stopped hunting', linux, () => {
  const published = publishPartialReport(stoppedWithCandidate())
  assert.equal(published.status, 'published', JSON.stringify(published))
  const head = readFileSync(published.currentPath, 'utf8').split('\n## ')[0].replaceAll('\\', '')   // the report escapes the reason's underscores
  assert.ok(head.includes(REASON), `the partial report leaves out the recorded reason ${REASON}:\n${head}`)
})

// The file of a progress report is named after its inputs and its renderer. The renderer before this one wrote "(none)" from the same inputs, so with its name publishing would meet a file with other
// words and fail as CORRUPT.
await test('a progress report that said no reason is not taken for the one that says it', linux, () => {
  assert.notEqual(partialReportContext(stoppedWithCandidate()).binding.rendererVersion, 'partial-report-v2')
})

await test('a decline that stops no hunt still decides how the run ends, and status says so from then on, and the sources of the progress report stay fresh', linux, () => {
  const { runDir } = seeded([unitInput('a')])
  openAuditJournal({ runDir, invocationLimit: 5 }).close()
  const before = partialReportContext(runDir).generationKey
  recordKnown(runDir, { provider: 'codex', own: [], known: ['critic'], unreadable: [] })
  assert.match(audit(['status', runDir]).stdout.split('\n')[0], /, in_progress$/, 'one that another run saw is no gap of this one yet')
  recordKnown(runDir, { provider: 'codex', own: ['recon:1b'], known: [], unreadable: [] })
  assert.equal(partialReportContext(runDir).generationKey, before, 'a run is not held up as stale by a decline')
  assert.match(audit(['status', runDir]).stdout.split('\n')[0], /, in_progress, will end incomplete \(provider_declined\)$/)
  assert.equal(nextStep(loadRun(runDir)).step, 'plan-wave', 'the hunt goes on')
  assert.match(finishRun(runDir).message, /provider_declined/)
  assert.match(audit(['status', runDir]).stdout.split('\n')[0], /, incomplete \(provider_declined\)$/)
})

await test('an audit that is paused after its hunt was stopped says how it will end', linux, async () => {
  const run = await fakeAudit('ending-paused', { decline: '^c2$', interrupt: '^synth-cons$' }).run()
  assert.equal(run.code, 3, run.lines.join('\n'))
  assert.match(run.lines.at(-1), /^AUDIT: PAUSED .* \(the run will end incomplete: provider_declined\)$/)
})

await test('status still answers for a run whose declined.json is damaged, and says that it is', () => {
  const { runDir } = seeded([unitInput('a')])
  writeFileSync(join(runDir, 'declined.json'), '{}')
  const status = audit(['status', runDir])
  assert.equal(status.status, 0, status.stdout + status.stderr)
  assert.match(status.stdout, /^last step: seed, wave 0$/m)
  assert.match(status.stdout, /^declined steps: FAIL declined\.json is not what the audit wrote/m)
})

await test('an audit that is paused for its budget says how it will end too', linux, async () => {
  const run = await fakeAudit('ending-grant', { decline: '^recon-1b$' }).pausedAfter(12)
  assert.equal(run.code, 3, run.lines.join('\n'))
  assert.match(run.lines.at(-1), /^AUDIT: PAUSED blockers=paused_budget.* \(the run will end incomplete: provider_declined\)$/)
})
