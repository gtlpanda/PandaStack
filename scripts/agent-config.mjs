// Shared defaults for installed workflows and the two autobuild backends.
import { readFileSync } from 'node:fs'
export const CONFIG_URL = new URL('../agent-config.json', import.meta.url)
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
// The efforts a Codex role may take: the native runtime's list (launch-settings re-exports it as DOCTOR_EFFORTS).
export const CODEX_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'minimal', 'none'])
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
function keys(value, allowed, label) {
  if (!object(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new Error(`${label}: expected an object with keys ${allowed.join(', ')}`)
}
// One role: {model, effort}, both required unless `partial` (an override may set either).
function validateRole(value, label, efforts, partial = false) {
  keys(value, ['model', 'effort'], label)
  if ((!partial || value.model !== undefined) && (typeof value.model !== 'string' || !MODEL_ID.test(value.model))) throw new Error(`${label}.model must be a nonempty model identifier`)
  if ((!partial || value.effort !== undefined) && !efforts.includes(value.effort)) throw new Error(`${label}.effort must be ${efforts.join('|')}`)
}
function validateOverrides(overrides, label, efforts) {
  if (!object(overrides)) throw new Error(`${label}.agentOverrides must be an object`)
  for (const [name, value] of Object.entries(overrides)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'advisor') throw new Error(`invalid agent override: ${name}`)
    validateRole(value, `${label}.agentOverrides.${name}`, efforts, true)
  }
}
export function validateAgentConfig(config) {
  keys(config, ['maxConcurrentSubagents', 'claude', 'codex'], 'agent-config')
  validateConcurrency(config.maxConcurrentSubagents)
  keys(config.claude, ['orchestrator', 'advisor', 'subagents', 'agentOverrides'], 'claude')
  for (const name of ['orchestrator', 'advisor', 'subagents']) validateRole(config.claude[name], `claude.${name}`, EFFORTS)
  validateOverrides(config.claude.agentOverrides, 'claude', EFFORTS)
  // G5.1 (D136, D137): Codex's own roles, read at run time; never derived from the claude block. Native leaves use
  // advisor, subagents and the overrides (model and effort); autobuild, /build-app and the hunt use orchestrator and
  // probe, whose effort is a launch setting (codex.reasoningEffort; the probe's is fixed), so they carry a model only.
  const CODEX_KEYS = ['orchestrator', 'advisor', 'subagents', 'probe', 'agentOverrides']
  if (!object(config.codex)) throw new Error(`agent-config: codex must be an object with keys ${CODEX_KEYS.join(', ')}`)
  keys(config.codex, CODEX_KEYS, 'codex')
  for (const name of ['advisor', 'subagents']) validateRole(config.codex[name], `codex.${name}`, CODEX_EFFORTS)
  for (const name of ['orchestrator', 'probe']) {
    keys(config.codex[name], ['model'], `codex.${name}`)
    validateRole(config.codex[name], `codex.${name}`, CODEX_EFFORTS, true)
    if (config.codex[name].model === undefined) throw new Error(`codex.${name}.model must be a nonempty model identifier`)
  }
  validateOverrides(config.codex.agentOverrides, 'codex', CODEX_EFFORTS)
  // After the structure checks (hunt F1), so a malformed block keeps its own error. A Codex model is a model id, never a Claude name, which typed-name mapping would read back through this block.
  const roles = [...['orchestrator', 'advisor', 'subagents', 'probe'].map(n => [n, config.codex[n]]), ...Object.entries(config.codex.agentOverrides)]
  for (const [name, role] of roles) {
    if (typeof role.model === 'string' && (/^claude-/i.test(role.model) || /^(?:opus|sonnet|haiku)(?:-|$)/i.test(role.model) || role.model === 'fable')) {
      throw new Error(`codex ${name} model must be a Codex model id, not a Claude name: ${role.model}`)
    }
  }
  return config
}
export function validateConcurrency(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('maxConcurrentSubagents must be a positive safe integer')
  return value
}
export function readAgentConfig(file = CONFIG_URL) {
  return validateAgentConfig(JSON.parse(readFileSync(file, 'utf8')))
}
// The code tree's agent-config.json, read once per process (a failed read is not kept, so a fixed file is read next
// time). Codex selection and typed-name mapping use it, so a host waiting out a usage limit keeps its config (D136).
let cached = null
export function cachedAgentConfig() {
  cached ??= readAgentConfig()
  return cached
}
export function agentRole(config, name) {
  return name === 'advisor' ? config.claude.advisor : { ...config.claude.subagents, ...config.claude.agentOverrides[name] }
}
// The Codex model and effort for an agent type, by the same rule as agentRole (G5.1, D136).
export function codexRole(config, name) {
  return name === 'advisor' ? config.codex.advisor : { ...config.codex.subagents, ...config.codex.agentOverrides[name] }
}
export function claudeAgentSettings(config = readAgentConfig()) {
  validateAgentConfig(config)
  return {
    model: config.claude.orchestrator.model,
    advisorModel: config.claude.advisor.model,
    effortLevel: config.claude.orchestrator.effort,
    env: {
      CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(config.maxConcurrentSubagents),
      CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: String(config.maxConcurrentSubagents),
      CLAUDE_CODE_SUBAGENT_MODEL: config.claude.subagents.model,
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '0',
      CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: '',
      CLAUDE_CODE_SUBAGENT_EFFORT: config.claude.subagents.effort,
    },
  }
}
export function codexConcurrencyArgs(value) {
  return ['-c', `agents.max_concurrent_threads_per_session=${validateConcurrency(value)}`]
}
