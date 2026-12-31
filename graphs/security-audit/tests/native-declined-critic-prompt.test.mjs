// What the coverage critic is told of the wave before it, when no hunter was sent in it (the provider had declined every unit, or there was nothing to hunt): never that a wave was hunted,
// and that another critic has looked only when one has.
// Offline: an in-process provider answers the critic's leaves and keeps their prompts; nothing here is a model.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, REPO, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import './native-state-home.mjs'
import { assignments, coverAll, readLedger, refsOf, seeded, unitInput } from './ledger-fixtures.mjs'
import { asProfile, critic } from './profile-support.mjs'
import { applyCritic, mergeWave, planWave } from '../skills/security-audit/audit-ledger.mjs'
import { advanceState, loadRun, nextStep, recordSpend } from '../skills/security-audit/audit-run.mjs'
import { STEPS, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { openAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'
import { criticInput } from '../skills/security-audit/audit-stage.mjs'
import { runNativeAuditStage } from '../skills/security-audit/native-stage.mjs'
import { loadWorkflowRegistry } from '../../../core/skills/native-runtime/registry.mjs'

const WORKFLOWS = { 'blueprint-design': 'blueprint', 'bughunt-flow': 'hunt', 'dev-build': 'dev', 'harness-repair': 'qa', 'release-flow': 'release', 'security-audit-flow': 'security-audit' }
const sha = s => createHash('sha256').update(s).digest('hex')
const registry = () => loadWorkflowRegistry({ installationRoot: REPO, workflowHashes: Object.fromEntries(Object.entries(WORKFLOWS).map(([id, dir]) => [id, sha(readFileSync(join(REPO, 'graphs', dir, 'workflows', `${id}.js`)))])) })
const CRITIC = { missing_units: [], reassign_ids: [], resolved_prior_leads: [], stop: true }

// Runs the next native stage and returns every leaf it sent: { label, prompt }.
const granted = new Set()
async function sentByNextStage(runDir) {
  const journal = openAuditJournal({ runDir, invocationLimit: 16 }), sent = []
  if (!granted.has(runDir)) journal.initControl({ initialGrant: 16 })
  granted.add(runDir)
  try {
    await runNativeAuditStage({ runDir, journal, registry: registry(), maxConcurrentSubagents: 1, deadlineMs: Date.now() + 60000,
      resolveLeaf: () => ({ selection: { provider: 'codex', model: 'fixture', effort: 'high' }, profile: 'audit-source-only' }),
      provider: { async runLeaf(req) {
        sent.push({ label: req.label, prompt: req.prompt })
        return { outcome: 'returned', wire: { json: JSON.stringify(CRITIC) }, usage: null, receipt: { ...req.selection, invocationId: req.callId } }
      } } })
  } finally { journal.close() }
  return sent
}

const units = names => names.map(name => unitInput(name, { canonical_refs: refsOf(name, { subsystem: name }) }))
const seen = (runDir, ids) => recordKnown(runDir, { provider: 'codex', own: [], known: ids.map(STEPS.unit), unreadable: [] })
const NO_HUNTER = /no hunter ran in this wave/, OTHER_LOOKED = /a different critic has already looked/, NONE_LOOKED = /so no other critic has looked at it/

// The sentence that tells the critic its place, in the prompts a native run sends.
async function toldTo(runDir, kind) {
  const next = nextStep(loadRun(runDir))
  assert.deepEqual([next.step, next.kind], ['critic', kind])
  const sent = await sentByNextStage(runDir)
  assert.ok(sent.length > 0, 'the critic was sent')
  const lines = new Set(sent.map(s => s.prompt.split('\n').find(line => line.startsWith('You are ')).replace(/ \(agent ID .*/, '')))
  assert.equal(lines.size, 1, 'every partition and the reconciliation are told the same')
  return [...lines][0]
}
// The first wave, hunted: every unit it was given is covered.
function huntedWave(runDir) {
  planWave(runDir)
  const assigned = assignments(runDir)
  recordSpend(runDir, '03-hunt-w1', Object.keys(assigned).length)
  advanceState(runDir, 'hunt')
  mergeWave(runDir, coverAll(assigned))
}

const linux = { skip: NO_LINUX_STORES }
await test('a wave that was hunted: the prompts are what they were', linux, async () => {
  const { runDir } = seeded(units(['one']))
  huntedWave(runDir)
  assert.equal(await toldTo(runDir, 'post-wave'), 'You are the post-wave coverage critic of wave 1')
  advanceState(runDir, 'mint')
  applyCritic(runDir, critic(), { units: [] })
  assert.equal(await toldTo(runDir, 'final-clean'), 'You are the distinct final-clean coverage critic after wave 1; a different critic has already looked at this wave, and you are the independent second look')
})

await test('every unit of the first wave was already declined: no wave was hunted and no critic came before', linux, async () => {
  const { runDir, ids } = seeded(units(['one', 'two']))
  seen(runDir, ids)
  assert.match(planWave(runDir).summary, /hunters=0 assigned=0 deferred=2/)
  assert.ok(readLedger(runDir).every(u => u.status === 'deferred' && u.agent_id === null), 'no unit was given to a hunter')
  const told = await toldTo(runDir, 'final-clean')
  assert.match(told, NO_HUNTER)
  assert.match(told, NONE_LOOKED)
  assert.doesNotMatch(told, OTHER_LOOKED)
})

await test('the same when plan-wave was cut off after it deferred them and before it saved its step', linux, async () => {
  const { runDir, ids } = seeded(units(['one'])), state = join(runDir, 'stage-state.json')
  seen(runDir, ids)
  const before = readFileSync(state)
  planWave(runDir)
  writeFileSync(state, before)
  const told = await toldTo(runDir, 'final-clean')
  assert.match(told, NO_HUNTER)
  assert.doesNotMatch(told, /had no hunter work/)
})

await test('the same in the quick profile, whose one critic is a post-wave one', linux, async () => {
  const { runDir, ids } = seeded(units(['one']))
  asProfile(runDir, 'quick')
  seen(runDir, ids)
  planWave(runDir)
  const told = await toldTo(runDir, 'post-wave')
  assert.match(told, NO_HUNTER)
  assert.match(told, NONE_LOOKED)
})

await test('every hunter of the wave held back once it was planned: the post-wave critic is told that none ran, and the final one that another critic has looked', linux, async () => {
  const { runDir, ids } = seeded(units(['one', 'two']))
  planWave(runDir)
  const hunters = Object.keys(assignments(runDir))
  recordSpend(runDir, '03-hunt-w1', 0)
  advanceState(runDir, 'hunt')
  seen(runDir, ids)
  mergeWave(runDir, Object.fromEntries(hunters.map(h => [h, null])))
  const first = await toldTo(runDir, 'post-wave')
  assert.match(first, NO_HUNTER)
  assert.match(first, NONE_LOOKED)
  advanceState(runDir, 'mint')
  applyCritic(runDir, critic(), { units: [] })
  const second = await toldTo(runDir, 'final-clean')
  assert.match(second, NO_HUNTER)
  assert.match(second, OTHER_LOOKED)
  assert.doesNotMatch(second, NONE_LOOKED)
})

await test('a later wave with nobody to hunt it: the first wave was hunted and its critic has looked, and neither is claimed of this one', linux, async () => {
  const { runDir, ids } = seeded(units(['one']))
  huntedWave(runDir)
  advanceState(runDir, 'critic', { critic_kind: 'post-wave' })
  advanceState(runDir, 'mint')
  applyCritic(runDir, critic({ reassign_ids: ids }), { units: [] })
  seen(runDir, ids)
  assert.match(planWave(runDir).summary, /wave=2 hunters=0/)
  const told = await toldTo(runDir, 'final-clean')
  assert.match(told, /wave 2/)
  assert.match(told, NO_HUNTER)
  assert.match(told, OTHER_LOOKED)
  assert.doesNotMatch(told, /looked at this wave/)
})

await test('hunters that ran and returned nothing usable did run', linux, async () => {
  const { runDir } = seeded(units(['one']))
  planWave(runDir)
  const hunters = Object.keys(assignments(runDir))
  recordSpend(runDir, '03-hunt-w1', 1)
  advanceState(runDir, 'hunt')
  mergeWave(runDir, Object.fromEntries(hunters.map(h => [h, null])))
  assert.equal(await toldTo(runDir, 'post-wave'), 'You are the post-wave coverage critic of wave 1')
})

await test('a native run whose ledger has nothing to hunt: its critic is sent, and told so', linux, async () => {
  const { runDir } = seeded(units(['one']).map(u => ({ ...u, status: 'deferred', reason: 'budget_cannot_reserve_critics_and_validation' })))
  recordKnown(runDir, { provider: 'codex', own: [STEPS.recon('1b')], known: [], unreadable: [] })   // a gap of the reconnaissance says nothing of a wave
  const told = await toldTo(runDir, 'final-clean')
  assert.match(told, /no hunting wave ran, because the seeded ledger had no hunter work, so no other critic has looked at it/)
})

await test('a run on Claude whose budget paid for no hunter: the input of its critic says so too', () => {
  const { runDir } = seeded(units(['one']))
  asProfile(runDir, 'standard', { budget: 40, agents_spent: 36, stage_spend: { earlier: 36 } })
  assert.match(planWave(runDir).summary, /hunters=0 .* reason=budget_cannot_reserve_critics_and_validation/)
  const run = loadRun(runDir)
  const input = criticInput(runDir, run, nextStep(run))
  assert.deepEqual([input.hunted, input.idle_wave], [false, { planned: true, critic_before: false }])
})
