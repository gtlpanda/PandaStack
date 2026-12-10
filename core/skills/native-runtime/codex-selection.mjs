// Codex leaf selection (spec/contracts/codex-parity-cp-02c.md): the `resolveLeaf`
// a native host hands to createNativeRuntime for Codex. It maps a graph role to a
// runtime profile, and the agent type to its Codex model and effort from
// agent-config.json's `codex` block (G5.1, D136), and refuses every leaf Codex must
// not run in wave 1. The workflow literal's model and effort are Claude's pins and
// are not read. createCodexResolveLeaf is pure; the exported resolveLeaf reads the
// config once per process.
import { types } from 'node:util'
import { cachedAgentConfig, codexRole } from '../../../scripts/agent-config.mjs'
import { DOCTOR_EFFORTS } from './launch-settings.mjs'
import { codexExecArgs } from './codex-exec.mjs'
import { CODEX_PROVIDER, sandboxForProfile } from './codex-provider.mjs'
import { codexEndpoint } from './codex-endpoints.mjs'
import { exact, fail, fields, nonempty } from './boundary.mjs'

const CODE = 'INVALID_SELECTION'
const CONTEXT_KEYS = ['workflowId', 'workflowPath', 'agentType', 'label', 'phase', 'requestedModel', 'requestedEffort']
const check = ok => { if (!ok) fail(CODE) }

// Static data, checked against the role files and catalog workflow rows by the
// CP-02c acceptance test. Rules, first match wins: runner is not a model leaf;
// Edit or Write is build-workspace; checker runs verify, which writes; then the
// security-audit and release graph roles; every other role (Bash alone included)
// is source-review.
const GROUPS = {
  'build-workspace': ['checker', 'fix-verifier', 'fixer', 'implementer', 'repairer', 'reproducer', 'scribe'],
  'source-review': ['acceptance-auditor', 'advisor', 'architect', 'extractor', 'hunter', 'impact-mapper', 'planner',
    'qa-auditor', 'questioner', 'reviewer', 'scout', 'skeptic', 'slicer'],
  'audit-source-only': ['audit-analyst', 'audit-researcher', 'audit-synthesizer'],
  'release-controlled': ['deploy-watcher', 'merger', 'release-checker'],
}
const byName = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0

/** Role name to runtime profile, or null for a role that is not a model leaf. Keys sorted. */
export const ROLE_PROFILES = Object.freeze(Object.fromEntries([
  ...Object.entries(GROUPS).flatMap(([profile, roles]) => roles.map(role => [role, profile])),
  ['runner', null],
].sort(byName)))

/** No leaf of these workflows runs on Codex, whatever its role. release-flow left this list at CP-08. */
export const CODEX_REFUSED_WORKFLOWS = Object.freeze(['security-audit-flow'])

/**
 * The Codex `{selection, profile}` for one leaf context, or a throw of
 * INVALID_SELECTION with a fixed message that never echoes the context. With
 * `endpointName` (G5.2, D138), every leaf takes that endpoint's roles and its
 * `codex@…` provider. The endpoint is resolved here, once: an unknown one throws
 * ENDPOINT_UNKNOWN before any leaf.
 */
export function createCodexResolveLeaf(config, endpointName) {
  const endpoint = endpointName === undefined ? null : codexEndpoint(config, endpointName)
  return context => {
    // Every failure below is replaced by the one fixed refusal.
    try { return select(config, context, endpoint) }
    catch { fail(CODE) }
  }
}

// agent-config.json from the code tree, read once per process: a host that waits out a
// usage limit (D135) keeps the config it started with, so no resume switches a model.
export const codexConfig = cachedAgentConfig

export function resolveLeaf(context) {
  let current
  try { current = codexConfig() } catch { fail(CODE) } // an unreadable config refuses like any other failure
  return createCodexResolveLeaf(current)(context)
}

// A detached copy read through own data descriptors: a hole, getter, proxy or own
// method override on the caller's array never runs or slips past a check.
function stringList(value) {
  check(Array.isArray(value) && !types.isProxy(value) && value.length > 0)
  const list = []
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i)
    check(d !== undefined && Object.hasOwn(d, 'value') && nonempty(d.value))
    list.push(d.value)
  }
  return list
}

function select(config, context, endpoint) {
  const c = fields(context, CODE)
  exact(c, CONTEXT_KEYS, CODE)
  check(['workflowId', 'agentType', 'label', 'phase', 'requestedModel', 'requestedEffort'].every(key => nonempty(c[key])))
  const workflowPath = stringList(c.workflowPath)
  check(workflowPath.at(-1) === c.workflowId)

  check(!workflowPath.some(id => CODEX_REFUSED_WORKFLOWS.includes(id)))

  check(Object.hasOwn(ROLE_PROFILES, c.agentType))
  const profile = ROLE_PROFILES[c.agentType]
  check(profile !== null)
  // The network-capable release profile exists for release-flow's own leaves only.
  check(profile !== 'release-controlled' || (c.workflowId === 'release-flow' && workflowPath.length === 1))
  const sandbox = sandboxForProfile(profile)
  check(sandbox !== null)

  const { model, effort } = codexRole(config, c.agentType, endpoint?.name)
  check(DOCTOR_EFFORTS.includes(effort))
  // The launcher's own argument checks, run before any reserve rather than at dispatch.
  codexExecArgs({ sandbox, model, reasoningEffort: effort })

  return { selection: { provider: endpoint?.provider ?? CODEX_PROVIDER, model, effort }, profile }
}
