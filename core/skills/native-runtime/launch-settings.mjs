// The managed-launch part of a project's configuration (G8): which provider, which models and where each came
// from, which binary, the Codex session settings, and subagent concurrency. One copy: autobuild's resolver
// (graphs/autobuild/tool/lib/config.mjs) adds its own gate, CI and evidence checks on top of it.
import { validateConcurrency } from '../../../scripts/agent-config.mjs'
import { codexModel } from './codex-models.mjs'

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
    values[key] = backend === 'codex' ? codexModel(value) : value
    sources[key] = source
  }
  choose('model', [
    [overrides.model || undefined, 'cli'], [env.AUTOBUILD_MODEL || env.MODEL || undefined, 'env'],
    [project.model, 'project'], [backend === 'codex' ? 'opus' : central.claude.orchestrator.model, backend === 'codex' ? 'default' : 'central'],
  ])
  choose('subagentModel', [
    [env.AUTOBUILD_SUBAGENT_MODEL || env.SUBAGENT_MODEL || undefined, 'env'], [project.subagentModel, 'project'],
    [backend === 'codex' ? 'sonnet' : central.claude.subagents.model, backend === 'codex' ? 'default' : 'central'],
  ])
  choose('probeModel', [[env.AUTOBUILD_PROBE_MODEL || undefined, 'env'], [project.probeModel, 'project'], [MANAGED_LAUNCH_DEFAULTS.probeModel, 'default']])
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
