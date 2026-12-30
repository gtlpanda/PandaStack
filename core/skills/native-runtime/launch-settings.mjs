// The managed-launch part of a project's configuration (G8): which provider, which models and where each came
// from, which binary, the Codex session settings, and subagent concurrency; and the settings snapshot with
// provenance (resolveSettings) that run records and the native preflight use. One copy: autobuild's resolver
// (graphs/autobuild/tool/lib/config.mjs) adds its own gate, CI and evidence checks on top of it, and its doctor
// (graphs/autobuild/tool/lib/doctor.mjs) checks a project file against both.
import { CODEX_EFFORTS, validateAgentConfig, validateConcurrency } from '../../../scripts/agent-config.mjs'
import { sanitizeSettings } from '../run-records/records.mjs'
import { codexModel } from './codex-models.mjs'

const providers = new Map([
  ['claude', Object.freeze({
    binKey: 'claudeBin',
    loginStatusArgs: Object.freeze(['auth', 'status']),
    launchProtocol: 'claude-cli',
    resultFormat: 'stream-json'
  })],
  ['codex', Object.freeze({
    binKey: 'codexBin',
    loginStatusArgs: Object.freeze(['login', 'status']),
    launchProtocol: 'codex-cli',
    resultFormat: 'exec-jsonl',
    installLayout: 'codex-cli'
  })]
])

// An explicit default preserves the caller's existing selection for older inputs.
export function providerDetails(backend, defaultBackend) {
  return providers.get(backend) ?? providers.get(defaultBackend)
}

// The launch defaults; autobuild's DEFAULTS carry the same values.
export const MANAGED_LAUNCH_DEFAULTS = Object.freeze({
  backend: 'claude',
  claudeBin: 'claude',
  codexBin: 'codex',
  probeModel: 'claude-haiku-5-5',
  codex: Object.freeze({ reasoningEffort: 'medium', sessionTimeoutMinutes: 90 }),
})

// Shared launch precedence with provenance for read-only configuration inspection.
export function resolveManagedModels({ backend, central, project = {}, env = {}, overrides = {} }) {
  const values = {}, sources = {}
  const choose = (key, candidates) => {
    const [value, source] = candidates.find(([value]) => value !== undefined)
    // Launch roles require identifiers; null remains valid only in observational
    // records. Match agent-config's grammar before provider mapping can coerce it.
    if (typeof value !== 'string' || !/^[A-Za-z0-9]/.test(value) || /[^A-Za-z0-9._:/-]/.test(value)) {
      throw new Error(`${key} must be a nonempty model identifier`)
    }
    values[key] = backend === 'codex' ? codexModel(value, central) : value
    sources[key] = source
  }
  choose('model', [
    [overrides.model || undefined, 'cli'], [env.AUTOBUILD_MODEL || env.MODEL || undefined, 'env'],
    [project.model, 'project'], [backend === 'codex' ? central.codex.orchestrator.model : central.claude.orchestrator.model, 'central'],
  ])
  choose('subagentModel', [
    [env.AUTOBUILD_SUBAGENT_MODEL || env.SUBAGENT_MODEL || undefined, 'env'], [project.subagentModel, 'project'],
    [backend === 'codex' ? central.codex.subagents.model : central.claude.subagents.model, 'central'],
  ])
  // Codex's probe model is the codex block's (D137); Claude's stays the launch default.
  choose('probeModel', [[env.AUTOBUILD_PROBE_MODEL || undefined, 'env'], [project.probeModel, 'project'],
    backend === 'codex' ? [central.codex.probe.model, 'central'] : [MANAGED_LAUNCH_DEFAULTS.probeModel, 'default']])
  return { values, sources }
}

/**
 * The launch settings a managed run uses, refusing anything a launch would refuse. `merged` is the project's
 * settings already merged over the defaults (it supplies the binaries, `codex` and `maxConcurrentSubagents`);
 * `project` is the raw project file, read for precedence. Returns { backend, model, subagentModel, probeModel,
 * claudeBin, codexBin }.
 */
export function resolveManagedLaunch({ merged, project = {}, env = {}, overrides = {}, central }) {
  // Backend precedence: --backend > AUTOBUILD_BACKEND > the project's "backend" > the host app the user is in
  // (overrides.defaultBackend, see host-backend.mjs) > the default.
  const backend = overrides.backend || env.AUTOBUILD_BACKEND || project.backend || overrides.defaultBackend || merged.backend
  if (!['claude', 'codex'].includes(backend)) throw new Error('backend must be "claude" or "codex"')
  const launch = {
    backend,
    ...resolveManagedModels({ backend, central, project, env, overrides }).values,
    claudeBin: env.AUTOBUILD_CLAUDE_BIN || merged.claudeBin,
    codexBin: env.AUTOBUILD_CODEX_BIN || merged.codexBin,
  }
  const bin = launch[`${backend}Bin`]
  if (typeof bin !== 'string' || !bin.trim() || /[\x00-\x1f\x7f]/.test(bin)) throw new Error('Invalid managed provider binary')
  if (backend === 'codex') {
    const { sessionTimeoutMinutes, reasoningEffort } = merged.codex
    if (!Number.isFinite(sessionTimeoutMinutes) || sessionTimeoutMinutes <= 0) throw new Error('codex.sessionTimeoutMinutes must be positive')
    // The shared launcher passes only a lowercase word (core codex-exec.mjs); refuse anything else here, at load.
    if (typeof reasoningEffort !== 'string' || !/^[a-z]+$/.test(reasoningEffort)) throw new Error(`codex.reasoningEffort must be a lowercase word such as "medium"; got ${JSON.stringify(reasoningEffort)}`)
  }
  validateConcurrency(merged.maxConcurrentSubagents)
  return launch
}

/** The launch keys of a project's settings merged over the defaults, the way autobuild's resolver merges them. */
export function mergeLaunchSettings(project, central) {
  return { ...MANAGED_LAUNCH_DEFAULTS, maxConcurrentSubagents: central.maxConcurrentSubagents, ...project,
    codex: { ...MANAGED_LAUNCH_DEFAULTS.codex, ...(project.codex ?? {}) } }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// The effort values a managed launch accepts. Shared with the Codex leaf selection.
// The Codex efforts, defined beside the codex block they validate (scripts/agent-config.mjs, D136).
export const DOCTOR_EFFORTS = CODEX_EFFORTS
const efforts = new Set(DOCTOR_EFFORTS)
function validateProject(project, env, overrides) {
  if (![project, env, overrides].every(object) || Object.keys(overrides).some(k => k !== 'model')) throw Error('Invalid configuration')
  // Model validation belongs to the shared resolver after precedence selection;
  // shadowed project/environment values are not managed launch inputs.
  for (const key of ['maxConcurrentSubagents', 'subagentModelForce']) {
    if (Object.hasOwn(project, key)) sanitizeSettings({ [key]: project[key] })
  }
  if (project.codex !== undefined && !object(project.codex)) throw Error('Invalid configuration')
  if (project.codex && Object.hasOwn(project.codex, 'reasoningEffort') && !efforts.has(project.codex.reasoningEffort)) throw Error('Invalid configuration')
  if (project.env !== undefined) {
    if (!object(project.env) || (project.env.vars !== undefined && !object(project.env.vars))) throw Error('Invalid configuration')
    if (Object.values(project.env.vars ?? {}).some(v => typeof v !== 'string')) throw Error('Invalid configuration')
    for (const key of ['pathPrepend', 'ldLibraryPath']) {
      if (project.env[key] !== undefined && (!Array.isArray(project.env[key]) || project.env[key].some(v => typeof v !== 'string'))) throw Error('Invalid configuration')
    }
  }
}

/**
 * The managed settings a launch would use, with where each came from, as { values, sources }. Throws on an
 * invalid central or project configuration or on anything resolveManagedLaunch refuses. Settings that only
 * autobuild reads (gate, CI, evidence, dollar caps) are not checked here: autobuild's doctor checks those.
 */
export function resolveSettings({ backend, central, project = {}, env = {}, overrides = {} }) {
  if (!['claude', 'codex'].includes(backend)) throw Error('Invalid backend')
  validateAgentConfig(central)
  validateProject(project, env, overrides)
  resolveManagedLaunch({ merged: mergeLaunchSettings(project, central), project, env, overrides: { ...overrides, backend }, central })
  const { values, sources } = resolveManagedModels({ backend, central, project, env, overrides })
  const set = (key, value, source) => { values[key] = value; sources[key] = source }
  set('maxConcurrentSubagents', project.maxConcurrentSubagents ?? central.maxConcurrentSubagents,
    project.maxConcurrentSubagents === undefined ? 'central' : 'project')
  set('subagentModelForce', project.subagentModelForce ?? false, project.subagentModelForce === undefined ? 'default' : 'project')
  if (backend === 'codex') {
    set('effort', project.codex?.reasoningEffort ?? 'medium', project.codex?.reasoningEffort === undefined ? 'default' : 'project')
    // The advisor runs the codex block's advisor model, whatever overrides the orchestrator (codexRole, D140).
    set('advisorModel', central.codex.advisor.model, 'central')
    set('advisorEffort', values.effort, sources.effort)
    set('subagentEffort', null, 'unknown')
    set('probeEffort', 'high', 'default')
  } else {
    const effort = project.env?.vars?.CLAUDE_CODE_EFFORT_LEVEL
    set('effort', effort === undefined ? central.claude.orchestrator.effort : efforts.has(effort) ? effort : null,
      effort === undefined ? 'central' : efforts.has(effort) ? 'project' : 'unknown')
    set('advisorModel', values.subagentModelForce ? values.subagentModel : central.claude.advisor.model,
      values.subagentModelForce ? sources.subagentModel : 'central')
    set('advisorEffort', central.claude.advisor.effort, 'central')
    set('subagentEffort', central.claude.subagents.effort, 'central')
    set('probeEffort', values.effort, sources.effort)
  }
  return { values: sanitizeSettings(values), sources }
}
