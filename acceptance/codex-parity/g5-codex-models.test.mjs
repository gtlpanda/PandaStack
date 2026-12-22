// G5.1a (D136, spec/contracts/g5-codex-models.md): native Codex leaves and security-audit take their model and effort
// from agent-config.json's `codex` block by agent type, not from the Claude alias in the workflow literal. The pins
// below passed before and after that change. D140 then changed the shipped models on purpose; the pins name the ids
// shipped since, by agent type, the key the selection itself uses.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, PATHS } from '../native-runtime/nr-02-runtime-support.mjs'

const load = rel => import(pathToFileURL(resolve(ROOT, rel)).href)
const selectionApi = () => load('core/skills/native-runtime/codex-selection.mjs')
const configApi = () => load('scripts/agent-config.mjs')
const auditApi = () => load('graphs/security-audit/skills/security-audit/native-codex.mjs')
// The shipped Codex model of each agent type (D140): the advisor role, the three probe-tier overrides, and the
// subagents role for every other agent.
const SHIPPED_MODEL = agentType => agentType === 'advisor' ? 'gpt-6.3-astra'
  : ['checker', 'runner', 'release-checker'].includes(agentType) ? 'gpt-6-luna' : 'gpt-6.2-sol'
const NODE = /agentType: '([^']+)',\s*model: '([^']+)',\s*effort: '([^']+)'/g
const nodesOf = rel => [...readFileSync(resolve(ROOT, rel), 'utf8').matchAll(NODE)].map(m => ({ agentType: m[1], model: m[2], effort: m[3] }))
const context = (workflowId, agentType, requestedModel = 'sonnet', requestedEffort = 'high') =>
  ({ workflowId, workflowPath: [workflowId], agentType, label: `${agentType}: pin`, phase: 'Pin', requestedModel, requestedEffort })
const shipped = () => JSON.parse(readFileSync(resolve(ROOT, 'agent-config.json'), 'utf8'))
const accepts = fn => { try { return fn() } catch { return null } }

test('pins: every agent node of the six workflows selects its agent type\'s shipped Codex model', async () => {
  const { resolveLeaf, ROLE_PROFILES } = await selectionApi()
  let accepted = 0, nodes = 0
  for (const [workflowId, rel] of Object.entries(PATHS)) {
    for (const n of nodesOf(rel)) {
      nodes++
      const got = accepts(() => resolveLeaf(context(workflowId, n.agentType, n.model, n.effort)))
      if (got === null) continue
      accepted++
      assert.deepEqual(got, { selection: { provider: 'codex', model: SHIPPED_MODEL(n.agentType), effort: n.effort }, profile: ROLE_PROFILES[n.agentType] },
        `${workflowId} ${n.agentType}`)
    }
  }
  // Counted at main before the change: the same nodes are accepted after it.
  assert.deepEqual([nodes, accepted], [39, 29])
})

test('pins: security-audit asks its preflight for, and selects, its audit roles\' shipped Codex models', async () => {
  const { workflowCodexModels, auditLeafSelection } = await auditApi()
  const nodes = nodesOf(PATHS['security-audit-flow'])
  assert.ok(nodes.length > 0)
  assert.deepEqual(workflowCodexModels(), [...new Set(nodes.map(n => SHIPPED_MODEL(n.agentType)))].sort())
  for (const n of nodes) {
    assert.deepEqual(auditLeafSelection(shipped(), context('security-audit-flow', n.agentType, n.model, n.effort), () => true).selection,
      { provider: 'codex', model: SHIPPED_MODEL(n.agentType), effort: n.effort }, n.agentType)
  }
})

test('validation: the codex block is required, and checked like claude with the runtime\'s effort list', async () => {
  const { validateAgentConfig, CODEX_EFFORTS } = await configApi()
  const { DOCTOR_EFFORTS } = await load('core/skills/native-runtime/launch-settings.mjs')
  assert.deepEqual(CODEX_EFFORTS, DOCTOR_EFFORTS)
  assert.doesNotThrow(() => validateAgentConfig(shipped()))
  const without = shipped(); delete without.codex
  assert.throws(() => validateAgentConfig(without), /codex/)
  const edit = change => { const c = shipped(); change(c.codex); return () => validateAgentConfig(c) }
  assert.throws(edit(c => { c.subagents.model = '-bad' }), /codex\.subagents\.model/)
  assert.throws(edit(c => { c.advisor.effort = 'bogus' }), /codex\.advisor\.effort/)
  assert.doesNotThrow(edit(c => { c.advisor.effort = 'ultra' }), 'an effort Codex takes and Claude does not')
  assert.throws(edit(c => { c.agentOverrides.advisor = { model: 'gpt-x' } }), /advisor/)
  assert.throws(edit(c => { c.extra = { model: 'gpt-x', effort: 'high' } }), /codex/)
  assert.throws(edit(c => { delete c.subagents }), /codex/)
  const { renderAgentConfig } = await load('scripts/configure-agents.mjs')
  const stray = shipped(); stray.codex.agentOverrides['no-such-agent'] = { model: 'gpt-x' }
  assert.throws(() => renderAgentConfig(ROOT, stray), /unknown agent override: no-such-agent/)
})

// A config whose codex block differs in every field from the shipped one.
const testConfig = () => {
  const c = shipped()
  c.codex = { orchestrator: { model: 'model-orch' }, advisor: { model: 'model-adv', effort: 'low' }, subagents: { model: 'model-sub', effort: 'medium' },
    probe: { model: 'model-probe' }, agentOverrides: { checker: { model: 'model-chk', effort: 'max' }, reviewer: { effort: 'minimal' } } }
  return c
}

test('it is read: native leaves follow the codex block by agent type, whatever the workflow literal asks', async () => {
  const { createCodexResolveLeaf } = await selectionApi()
  const resolveLeaf = createCodexResolveLeaf(testConfig())
  const pick = (agentType, requested) => resolveLeaf(context('dev-build', agentType, requested)).selection
  assert.deepEqual(pick('advisor', 'haiku'), { provider: 'codex', model: 'model-adv', effort: 'low' })
  assert.deepEqual(pick('planner', 'opus'), { provider: 'codex', model: 'model-sub', effort: 'medium' })
  assert.deepEqual(pick('checker', 'sonnet'), { provider: 'codex', model: 'model-chk', effort: 'max' })
  assert.deepEqual(pick('reviewer', 'claude-unknown-9'), { provider: 'codex', model: 'model-sub', effort: 'minimal' }, 'an override of effort only')
})

test('it is read: security-audit\'s preflight list and resolver follow the codex block', async () => {
  const { workflowCodexModels, auditLeafSelection } = await auditApi()
  const config = testConfig()
  assert.deepEqual(workflowCodexModels(undefined, config), ['model-sub'])
  const ctx = { ...context('security-audit-flow', 'audit-researcher', 'opus', 'xhigh') }
  assert.deepEqual(auditLeafSelection(config, ctx, model => model === 'model-sub'),
    { selection: { provider: 'codex', model: 'model-sub', effort: 'medium' }, profile: 'audit-source-only' })
  assert.throws(() => auditLeafSelection(config, ctx, () => false), { code: 'INVALID_SELECTION' }, 'a model the preflight did not pass')
  assert.throws(() => auditLeafSelection(config, { ...ctx, workflowId: 'dev-build' }, () => true), { code: 'INVALID_SELECTION' })
})

test('the codex block does not touch Claude: configure-agents writes the same files whatever it holds', async () => {
  const { renderAgentConfig } = await load('scripts/configure-agents.mjs')
  const a = renderAgentConfig(ROOT, shipped()), b = renderAgentConfig(ROOT, testConfig())
  assert.deepEqual([...b.keys()], [...a.keys()])
  for (const [file, text] of a) assert.equal(b.get(file), text, file)
})

test('read once: the exported resolveLeaf reads agent-config.json once per process', () => {
  // A fresh process counts real reads of agent-config.json across two resolveLeaf calls.
  const script = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    let reads = 0
    const real = fs.readFileSync
    fs.readFileSync = (file, ...rest) => { if (String(file).endsWith('agent-config.json')) reads++; return real(file, ...rest) }
    syncBuiltinESMExports()
    const { resolveLeaf } = await import(${JSON.stringify(pathToFileURL(resolve(ROOT, 'core/skills/native-runtime/codex-selection.mjs')).href)})
    const ctx = { workflowId: 'dev-build', workflowPath: ['dev-build'], agentType: 'planner', label: 'x', phase: 'P', requestedModel: 'sonnet', requestedEffort: 'high' }
    resolveLeaf(ctx); resolveLeaf(ctx)
    process.stdout.write(String(reads))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '1')
})
