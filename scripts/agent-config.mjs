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
const CODEX_ROLE_KEYS = ['orchestrator', 'advisor', 'subagents', 'probe', 'agentOverrides']
// The Codex roles of the codex block or of one endpoint (`label` names which).
function validateCodexRoles(block, label) {
  for (const name of ['advisor', 'subagents']) validateRole(block[name], `${label}.${name}`, CODEX_EFFORTS)
  for (const name of ['orchestrator', 'probe']) {
    keys(block[name], ['model'], `${label}.${name}`)
    validateRole(block[name], `${label}.${name}`, CODEX_EFFORTS, true)
    if (block[name].model === undefined) throw new Error(`${label}.${name}.model must be a nonempty model identifier`)
  }
  validateOverrides(block.agentOverrides, label, CODEX_EFFORTS)
  // After the structure checks (hunt F1), so a malformed block keeps its own error. A Codex model is a model id, never a Claude name, which typed-name mapping would read back through this block.
  const roles = [...['orchestrator', 'advisor', 'subagents', 'probe'].map(n => [n, block[n]]), ...Object.entries(block.agentOverrides)]
  for (const [name, role] of roles) {
    if (typeof role.model === 'string' && (/^claude-/i.test(role.model) || /^(?:opus|sonnet|haiku)(?:-|$)/i.test(role.model) || role.model === 'fable')) {
      throw new Error(`${label} ${name} model must be a Codex model id, not a Claude name: ${role.model}`)
    }
  }
}
// G5.2 (D138): an endpoint name, and the base URLs an endpoint may use. https may reach any host; plain http only
// loopback, so prompts never cross a network in clear. The value must be exactly URL's own form of itself, so the text
// checked is the text Codex is given, and holds no credentials (they would land in argv and logs), query or fragment.
// No trailing slash: Codex appends /responses to it. So an origin with no path (hunt F1) is written without the slash
// URL would add, and is otherwise exactly URL's form.
export const ENDPOINT_NAME = /^[a-z][a-z0-9-]{0,31}$/
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]']
export function endpointUrlOk(value) {
  // Printable ASCII with no quote or backslash, so the value needs no escaping as a TOML string (URL allows " in a host).
  if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value) || /["\\?#]/.test(value) || value.endsWith('/')) return false
  let url
  try { url = new URL(value) } catch { return false }
  const exact = url.href === value || (url.pathname === '/' && url.href === `${value}/`)
  if (!exact || url.username !== '' || url.password !== '') return false
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname))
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
  if (!object(config.codex)) throw new Error(`agent-config: codex must be an object with keys ${[...CODEX_ROLE_KEYS, 'endpoints'].join(', ')}`)
  keys(config.codex, [...CODEX_ROLE_KEYS, 'endpoints'], 'codex')
  validateCodexRoles(config.codex, 'codex')
  // G5.2 (D138): optional named endpoints, each with its own base URL and the same roles. A run names one to use it.
  if (config.codex.endpoints !== undefined) {
    if (!object(config.codex.endpoints)) throw new Error('codex.endpoints must be an object')
    for (const [name, endpoint] of Object.entries(config.codex.endpoints)) {
      if (!ENDPOINT_NAME.test(name)) throw new Error(`invalid codex endpoint name: ${name}`)
      const label = `codex.endpoints.${name}`
      keys(endpoint, ['baseUrl', ...CODEX_ROLE_KEYS], label)
      if (!endpointUrlOk(endpoint.baseUrl)) throw new Error(`${label}.baseUrl must be https, or http to 127.0.0.1, localhost or [::1], written as URL writes it, with no credentials, query, fragment or trailing slash (an origin is written without its slash)`)
      validateCodexRoles(endpoint, label)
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
// With `endpoint`, that named endpoint's roles instead of the codex block's own (G5.2, D138).
export function codexRole(config, name, endpoint) {
  if (endpoint !== undefined && !Object.hasOwn(config.codex.endpoints ?? {}, endpoint)) throw new Error(`codexRole: no codex endpoint named ${String(endpoint)}`)
  const block = endpoint === undefined ? config.codex : config.codex.endpoints[endpoint]
  return name === 'advisor' ? block.advisor : { ...block.subagents, ...block.agentOverrides[name] }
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
