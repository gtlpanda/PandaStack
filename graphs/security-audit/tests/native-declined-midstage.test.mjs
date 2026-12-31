// A step another audit of the same commit sees declined while this one's stage is running: asked right before each leaf, so an agent that is still waiting is not sent. No model is called.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, REPO, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { init, meta } from './audit-fixtures.mjs'
import './native-state-home.mjs'
import { newInit } from './stage-fixtures.mjs'
import { decisions, good, toValidate } from './verdict-fixtures.mjs'
import { loadOfferingCatalog } from '../../../core/skills/native-runtime/catalog.mjs'
import { loadWorkflowRegistry } from '../../../core/skills/native-runtime/registry.mjs'
import { readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { publishPartialReport } from '../skills/security-audit/audit-report.mjs'
import { openAuditJournal, readAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'
import { createAuditCheckpoints } from '../skills/security-audit/native-checkpoints.mjs'
import { isDeclinedLeaf } from '../skills/security-audit/native-declines.mjs'
import { nativeRunFile, recordNativeRun } from '../skills/security-audit/native-runs.mjs'
import { runNativeAuditStage } from '../skills/security-audit/native-stage.mjs'

const linux = { skip: NO_LINUX_STORES }
const SELECTION = { provider: 'codex', model: 'fixture', effort: 'high' }
const registry = () => loadWorkflowRegistry({ installationRoot: REPO,
  workflowHashes: Object.fromEntries(loadOfferingCatalog({ installationRoot: REPO }).workflows.map(w => [/\/([a-z0-9-]+)\.js$/.exec(w.source)[1], w.sha256])) })

// Another recorded run of the repository, in which Codex declined the agent `label`; `candidate` is what a validator of that name was given.
async function declinedRun(repo, label, candidate) {
  const { runDir } = init([repo, '--full']), invocationId = createHash('sha256').update(label).digest('hex')
  mkdirSync(join(runDir, 'native-codex'), { mode: 0o700 })
  writeFileSync(nativeRunFile(runDir), JSON.stringify({ version: 1 }))
  recordNativeRun(runDir)
  if (candidate) {
    const stage = join(runDir, 'stages', '01-validate')
    mkdirSync(stage, { recursive: true })
    writeFileSync(join(stage, 'native-capture.json'), JSON.stringify({ invocation_id: invocationId }))
    writeFileSync(join(stage, 'input.json'), JSON.stringify({ candidates: [{ agent_id: label, fingerprint: candidate }] }))
  }
  const journal = openAuditJournal({ runDir, invocationLimit: 1 })
  try {
    journal.prepare({ id: 'leaf-1', input: { label, invocationId, selection: SELECTION } })
    await journal.execute('leaf-1', async () => ({ outcome: 'returned', result: { outcome: 'failed', code: 'PROVIDER_REFUSAL', usage: null, receipt: null } }))
  } finally { journal.close() }
}

await test('a validator that still waits for its turn is not sent once another audit saw its candidate declined', linux, async () => {
  const { repo, runDir } = toValidate([{ name: 'a', candidates: ['fp-a'] }, { name: 'b', candidates: ['fp-b'] }])
  const sent = [], journal = openAuditJournal({ runDir, invocationLimit: 8 })
  try {
    journal.initControl({ initialGrant: 8 })
    await runNativeAuditStage({ runDir, journal, registry: registry(), maxConcurrentSubagents: 1, deadlineMs: Date.now() + 60000,
      resolveLeaf: () => ({ selection: SELECTION, profile: 'audit-source-only' }),
      provider: { async runLeaf(req) {
        sent.push(req.label)
        await declinedRun(repo, 'v09', 'fp-b')
        return { outcome: 'returned', wire: { json: JSON.stringify(good({ fingerprint: 'fp-a' })) }, usage: null, receipt: { ...req.selection, invocationId: req.callId } }
      } } })
  } finally { journal.close() }
  assert.deepEqual(sent, ['v01'])
  assert.deepEqual(decisions(runDir).entries.map(e => [e.fingerprint, e.state, e.unresolved ?? null]), [['fp-a', 'decided', null], ['fp-b', 'unvalidated', 'declined by codex']])
  assert.deepEqual(readDeclined(runDir).gaps, ['validate:fp-b'])
  assert.equal(meta(runDir).agents_spent, 1)
})

await test('a leaf that was prepared and never sent, because the run was killed in between, is taken back when its step was declined meanwhile; one of another step is sent', linux, async () => {
  const { repo, runDir } = newInit()
  const journal = openAuditJournal({ runDir, invocationLimit: 8 })
  try {
    journal.initControl({ initialGrant: 8 })
    const checkpoints = createAuditCheckpoints({ runDir, journal })
    const bindings = ['recon-1a', 'recon-1b'].map(label => ({ callId: `call-${label}`, label, invocationId: 'c'.repeat(64), selection: SELECTION }))
    const publish = () => { publishPartialReport(runDir); journal.acknowledgeReport({ expectedRevision: journal.getControl().revision }) }
    publish()
    for (const b of bindings) journal.prepare({ id: b.callId, input: b })
    publish()
    await declinedRun(repo, 'recon-1a')
    const [declined, other] = [await checkpoints.reserve(bindings[0]), await checkpoints.reserve(bindings[1])]
    assert.deepEqual([declined.state, declined.completion.outcome, declined.completion.code], ['completed', 'failed', 'DECLINED_BEFORE'])
    assert.deepEqual(other, { state: 'dispatch' })
    assert.deepEqual(readAuditJournal(runDir).rows.map(r => r.id), ['call-recon-1b'])
    await checkpoints.settle('call-recon-1b', { outcome: 'failed', code: 'TRANSIENT', usage: null, receipt: { ...SELECTION, invocationId: 'call-recon-1b' } })
    await checkpoints.close()
  } finally { journal.close() }
})

await test('a hunter is left out for any one of its units, and only for its own', linux, async () => {
  const { runDir } = newInit(), invocationId = 'd'.repeat(64), stage = join(runDir, 'stages', '01-hunt')
  mkdirSync(stage, { recursive: true })
  writeFileSync(join(stage, 'native-capture.json'), JSON.stringify({ invocation_id: invocationId }))
  const units = (...ids) => ids.map(coverage_id => ({ coverage_id }))
  writeFileSync(join(stage, 'input.json'), JSON.stringify({ hunters: [{ agent_id: 'h1-01', units: units('one', 'two') }, { agent_id: 'h1-02', units: units('three') }] }))
  const journal = openAuditJournal({ runDir, invocationLimit: 1 })
  try {
    const left = () => ['h1-01', 'h1-02'].map(label => isDeclinedLeaf(runDir, { label, invocationId }))
    assert.deepEqual(left(), [false, false])
    recordKnown(runDir, { provider: 'codex', own: [], known: ['unit:two'], unreadable: [] })
    assert.deepEqual(left(), [true, false])
  } finally { journal.close() }
})
