// How a replayed step reaches a model, and how its answer is read. One entry per command-line tool; a named endpoint
// from agent-config.json uses the Codex entry. The hunt runner always sees the Codex event log it expects.
import { readFileSync, writeFileSync } from 'node:fs'
import { claudeExecArgs } from '../../core/skills/native-runtime/claude-exec.mjs'
import { readClaudeResult } from '../../core/skills/native-runtime/claude-result.mjs'
import { codexEndpoint } from '../../core/skills/native-runtime/codex-endpoints.mjs'
import { endpointProviderArgs } from '../../core/skills/native-runtime/codex-exec.mjs'
import { readCodexResult } from '../../core/skills/native-runtime/codex-result.mjs'
import { classifyOutcome, errorResult } from '../../core/skills/native-runtime/limits.mjs'
import { runNativeProcess } from '../../graphs/hunt/skills/bughunt/native-runner.mjs'
import { readAgentConfig } from '../agent-config.mjs'

// Endings that are known not to be a decline and that every later step would meet too.
const ENDS_RUN = ['usage_limit', 'billing', 'auth', 'transient']
const STOPPED_OR_TIMED_OUT = [124, 130]
const after = (argv, flag) => argv[argv.indexOf(flag) + 1]
const total = (usage, keys) => keys.some(key => Number.isFinite(usage?.[key]))
  ? keys.reduce((sum, key) => sum + (usage[key] ?? 0), 0) : null

function events(file) {
  return readFileSync(file, 'utf8').split('\n').flatMap(line => {
    try { return [JSON.parse(line)].filter(event => event && typeof event === 'object') } catch { return [] }
  })
}

// {outcome: finished | declined | ended | unknown}. Only a clean answer counts as finished, and whatever cannot be told
// is unknown, which holds the item like a decline.
function judge({ declined, success, result, log, exit }) {
  if (declined) return { outcome: 'declined' }
  if (success && exit === 0) return { outcome: 'finished' }
  // The result event only: stderr can hold unrelated messages, and a decline must never read as a login problem.
  const { kind, message } = classifyOutcome({ result: errorResult(result) })
  if (ENDS_RUN.includes(kind)) return { outcome: 'ended', reason: `${kind}: ${message}` }
  if (!readFileSync(log, 'utf8').trim() && !STOPPED_OR_TIMED_OUT.includes(exit)) {
    return { outcome: 'ended', reason: `the provider's command did not start (exit ${exit}); see the saved step log` }
  }
  return { outcome: 'unknown' }
}

const codex = {
  bin: env => env.AUTOBUILD_CODEX_BIN || 'codex',
  async send(bin, argv, options, { endpoint }) {
    const args = endpoint ? [...argv.slice(0, -1), ...endpointProviderArgs(endpoint), ...argv.slice(-1)] : argv
    return { exit: await runNativeProcess(bin, args, options), log: options.logFile }
  },
  read({ exit, log }) {
    const result = readCodexResult(log)
    return { ...judge({ declined: Boolean(result?.providerRefusal), success: result?.subtype === 'success', result, log, exit }),
      tokens: total(result?.usage, ['input_tokens', 'output_tokens']),
      commands: events(log).filter(({ type, item }) => type === 'item.completed' && item?.type === 'command_execution')
        .map(({ item }) => String(item.command)) }
  },
}

const CLAUDE_USAGE = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
const claudeCommand = ({ name, input = {} }) => input.command ?? [name, input.file_path ?? input.path ?? input.pattern].filter(Boolean).join(' ')

const claude = {
  bin: env => env.AUTOBUILD_CLAUDE_BIN || 'claude',
  // The same prompt and answer schema. It may read, and write only in the reproduction folder it starts in.
  async send(bin, argv, options, { model, effort }) {
    const log = `${options.logFile}.claude`
    const args = [...claudeExecArgs({ prompt: options.input, model, permissionMode: 'dontAsk', strictMcpConfig: true,
      allowedTools: ['Read', 'Grep', 'Glob', `Edit(/${options.cwd}/**)`, `Write(/${options.cwd}/**)`, 'Bash(git diff *)', 'Bash(git show *)'] }),
    '--tools', 'Read,Grep,Glob,Edit,Write,Bash', '--effort', effort, '--setting-sources', '', '--no-session-persistence',
    '--json-schema', readFileSync(after(argv, '--output-schema'), 'utf8')]
    const env = { ...options.env, AUTOBUILD_BACKEND: 'claude', PANDASTACK_PROVIDER: 'claude' }
    const exit = await runNativeProcess(bin, args, { ...options, env, logFile: log, input: '' })
    const result = readClaudeResult(log)
    const success = exit === 0 && this.read({ exit, log }).outcome === 'finished'
    if (success) writeFileSync(after(argv, '--output-last-message'), JSON.stringify(result.structured_output))
    writeFileSync(options.logFile, `${JSON.stringify(success ? { type: 'turn.completed', usage: result.usage }
      : { type: 'turn.failed', error: { message: 'The step did not finish' } })}\n`)
    writeFileSync(`${options.logFile}.stderr`, '')
    return { exit, log }
  },
  read({ exit, log }) {
    const result = readClaudeResult(log), seen = events(log)
    const declined = result?.stop_reason === 'refusal' || seen.some(({ message }) => message?.stop_reason === 'refusal')
    const success = result?.subtype === 'success' && !result.is_error && Boolean(result.structured_output)
    return { ...judge({ declined, success, result, log, exit }), tokens: total(result?.usage, CLAUDE_USAGE),
      commands: seen.filter(({ type }) => type === 'assistant').flatMap(({ message }) => message?.content ?? [])
        .filter(({ type }) => type === 'tool_use').map(claudeCommand) }
  },
}

const TOOLS = new Map([['codex', codex], ['claude', claude]])

/** The tool one version's settings use: {label, send(argv, options), read(sent)}, or a refusal that names the choices. */
export function replayProvider(settings, { env = process.env, config = readAgentConfig() } = {}) {
  const { provider, model, effort } = settings
  const endpoints = Object.keys(config.codex.endpoints ?? {})
  const endpoint = !TOOLS.has(provider) && endpoints.includes(provider) ? codexEndpoint(config, provider) : null
  const tool = endpoint ? codex : TOOLS.get(provider)
  if (!tool) {
    throw new Error(`Unknown provider ${provider}. Use ${[...TOOLS.keys(), ...endpoints].join(', ')}, `
      + 'or add an endpoint under codex.endpoints in agent-config.json')
  }
  const named = endpoint && { name: endpoint.name, baseUrl: endpoint.baseUrl }
  return { label: `${endpoint ? `${endpoint.provider} (${endpoint.baseUrl})` : provider}, model ${model}, effort ${effort}`,
    send: (argv, options) => tool.send(tool.bin(env), argv, options, { model, effort, endpoint: named }),
    read: sent => tool.read(sent) }
}

/** Whether a command names a file whose path ends in `suffix`, at a path boundary: not `my-<suffix>` or `<suffix>.bak`. */
export function opensFile(command, suffix) {
  const name = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[\\s'"\`=:(/<])${name}(?=$|[\\s'"\`:;|&)>])`).test(command)
}
