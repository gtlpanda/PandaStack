// How a replayed step reaches a model, and how its answer is read. One entry per command-line tool; a named endpoint
// from agent-config.json uses the Codex entry. The hunt runner always sees the Codex event log it expects.
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { claudeExecArgs } from '../../core/skills/native-runtime/claude-exec.mjs'
import { readClaudeResult } from '../../core/skills/native-runtime/claude-result.mjs'
import { codexEndpoint } from '../../core/skills/native-runtime/codex-endpoints.mjs'
import { endpointProviderArgs } from '../../core/skills/native-runtime/codex-exec.mjs'
import { readCodexResult } from '../../core/skills/native-runtime/codex-result.mjs'
import { classifyOutcome, errorResult } from '../../core/skills/native-runtime/limits.mjs'
import { runNativeProcess, schemaProblems } from '../../graphs/hunt/skills/bughunt/native-runner.mjs'
import { readAgentConfig } from '../agent-config.mjs'

// Endings that are known not to be a decline and that every later step would meet too.
const ENDS_RUN = ['usage_limit', 'billing', 'auth', 'transient']
// The command is missing or cannot be run. With any other exit it may have sent the step before it ended.
const NOT_STARTED = [126, 127]
// The host ended the step itself: a stop, or the time limit.
const HOST_ENDED = [130, 124]
// The shared classifier reads any "unauthorized" as a login problem, and a decline could say "unauthorized access".
const LOGIN = /\b401\b|not logged in|run \/login|failed to authenticate|refresh token/i
const after = (argv, flag) => argv[argv.indexOf(flag) + 1]
const total = (usage, keys) => keys.some(key => Number.isFinite(usage?.[key]))
  ? keys.reduce((sum, key) => sum + (usage[key] ?? 0), 0) : null

function events(file) {
  return readFileSync(file, 'utf8').split('\n').flatMap(line => {
    try { return [JSON.parse(line)].filter(event => event && typeof event === 'object') } catch { return [] }
  })
}

// How Codex (a code) and Claude (a sentence) say that the account cannot use this model. Every step would end this way.
const NO_MODEL = /"code":"model_not_found"|^There's an issue with the selected model \(/

// The hunt runner's own check. A turn can complete with prose or with half an answer, either of which may be a decline.
const inAskedForm = (value, schema) => schemaProblems(value, schema).length ? null : value
// Read before the step is sent: without it no answer could be judged.
const askedForm = argv => JSON.parse(readFileSync(after(argv, '--output-schema'), 'utf8'))
function readAnswer(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

// Why an answer wrote no test, on one line and cut short.
function unwrittenReason({ reason, how_it_fails: how }) {
  const line = [reason, how].filter(Boolean).join(' / ').replace(/[\p{C}\s]+/gu, ' ').trim()
  return !line ? 'no reason given' : line.length > 200 ? `${line.slice(0, 200)}...` : line
}

// Why every later step would end as this one did, or undefined.
function endsRun(result) {
  // The result event only: stderr can hold unrelated messages, and a decline must never read as a login problem.
  const { kind, message } = classifyOutcome({ result: errorResult(result) })
  if (ENDS_RUN.includes(kind) && (kind !== 'auth' || LOGIN.test(message))) return `${kind}: ${message}`
  if (NO_MODEL.test(errorResult(result)?.result)) return 'the provider does not offer this model'
}

// {outcome: finished | unwritten | declined | ended | unknown}. Only an answer in the asked form counts as finished, only a
// known error of the account or service as ended, and whatever cannot be told is unknown, which holds the item like a
// decline. An answer that wrote no test is unwritten, whatever its reason: some are refusals, and no wording rule finds all.
// It counts however the turn then ended, and a usage limit still ends the run. `answer` is null when it is not in the asked form.
function judge({ declined, success, answer, result, log, exit }) {
  if (declined) return { outcome: 'declined' }
  const reason = !result || HOST_ENDED.includes(exit) ? undefined : endsRun(result)
  if (answer && !answer.written) return { outcome: 'unwritten', unwritten: unwrittenReason(answer), reason }
  if (answer && success && exit === 0) return { outcome: 'finished' }
  if (reason) return { outcome: 'ended', reason }
  // A command without a word, such as one that refuses an option, would do the same at every later step.
  if (!readFileSync(log, 'utf8').trim()) {
    const started = !NOT_STARTED.includes(exit)
    return { outcome: started ? 'unknown' : 'ended',
      reason: `the provider's command ${started ? 'printed nothing' : 'did not start'} (exit ${exit}); see the saved step log` }
  }
  return { outcome: 'unknown' }
}

// Codex lets a step write in its own folder, in the temporary folders and in those the user's config adds. The host later
// runs the version's code from beside the step's folder, and the installed packages of every repository in the replay (`sources`). So
// the added ones are dropped, and the temporary ones too when any of these is in one.
function sandboxArgs({ cwd, env }, sources) {
  const set = value => ['-c', `sandbox_workspace_write.${value}`]
  const roots = ['/tmp', env.TMPDIR].filter(dir => dir && existsSync(dir)).map(dir => realpathSync(dir) + sep)
  const temporary = [cwd, ...sources].some(path => existsSync(path) && roots.some(root => realpathSync(path).startsWith(root)))
  return [...set('writable_roots=[]'), ...(temporary ? [...set('exclude_slash_tmp=true'), ...set('exclude_tmpdir_env_var=true')] : [])]
}

const codex = {
  bin: env => env.AUTOBUILD_CODEX_BIN || 'codex',
  async send(bin, argv, options, { endpoint, sources }) {
    const schema = askedForm(argv)
    const args = [...argv.slice(0, -1), ...sandboxArgs(options, sources), ...(endpoint ? endpointProviderArgs(endpoint) : []), ...argv.slice(-1)]
    return { exit: await runNativeProcess(bin, args, options), log: options.logFile,
      output: after(argv, '--output-last-message'), schema }
  },
  read({ exit, log, output, schema }) {
    const result = readCodexResult(log)
    const answer = inAskedForm(readAnswer(output), schema)
    const success = result?.subtype === 'success'
    // Codex also logs errors it then recovers from. Only this event says that its turn failed.
    const failed = events(log).some(({ type }) => type === 'turn.failed')
    return { ...judge({ declined: Boolean(result?.providerRefusal), success, answer, result: failed ? result : null, log, exit }),
      tokens: total(result?.usage, ['input_tokens', 'output_tokens']),
      commands: events(log).filter(({ type, item }) => type === 'item.completed' && item?.type === 'command_execution')
        .map(({ item }) => String(item.command)) }
  },
}

const CLAUDE_USAGE = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
const claudeCommand = ({ name, input = {} }) => input.command ?? [name, input.file_path ?? input.path ?? input.pattern].filter(Boolean).join(' ')

const claude = {
  bin: env => env.AUTOBUILD_CLAUDE_BIN || 'claude',
  // The same prompt and answer schema. It may read, and write only in its reproduction folder. A hunt keeps that
  // folder under .git, where Claude Code may refuse to write (not tested with the real CLI), so it writes in a temporary
  // one that is copied back. It gets no shell: a command such as `git diff --output` could write anywhere.
  async send(bin, argv, options, { model, effort }) {
    const log = `${options.logFile}.claude`, schema = askedForm(argv)
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-step-')))
    const args = [...claudeExecArgs({ prompt: options.input.replaceAll(options.cwd, folder), model, permissionMode: 'dontAsk', strictMcpConfig: true,
      allowedTools: ['Read', 'Grep', 'Glob', `Edit(/${folder}/**)`, `Write(/${folder}/**)`] }),
    '--tools', 'Read,Grep,Glob,Edit,Write', '--effort', effort, '--setting-sources', '', '--no-session-persistence',
    '--json-schema', JSON.stringify(schema)]
    const env = { ...options.env, AUTOBUILD_BACKEND: 'claude', PANDASTACK_PROVIDER: 'claude',
      // A declined step must not be sent again, to this model or another one. The real CLI's use of these two is not
      // tested, so read() also looks for its fallback events.
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1', CLAUDE_CODE_DISABLE_REFUSAL_RETRY: '1' }
    let exit
    try {
      exit = await runNativeProcess(bin, args, { ...options, cwd: folder, env, logFile: log, input: '' })
      cpSync(folder, options.cwd, { recursive: true, verbatimSymlinks: true })
    } finally { rmSync(folder, { recursive: true, force: true }) }
    const result = readClaudeResult(log)
    const success = exit === 0 && ['finished', 'unwritten'].includes(this.read({ exit, log, schema }).outcome)
    if (success) writeFileSync(after(argv, '--output-last-message'), JSON.stringify(result.structured_output))
    writeFileSync(options.logFile, `${JSON.stringify(success ? { type: 'turn.completed', usage: result.usage }
      : { type: 'turn.failed', error: { message: 'The step did not finish' } })}\n`)
    writeFileSync(`${options.logFile}.stderr`, '')
    return { exit, log, schema }
  },
  read({ exit, log, schema }) {
    const result = readClaudeResult(log), seen = events(log)
    const answer = inAskedForm(result?.structured_output, schema)
    const declined = result?.stop_reason === 'refusal' || seen.some(({ message, subtype }) =>
      message?.stop_reason === 'refusal' || /^model_refusal/.test(subtype))
    const otherModel = seen.some(({ subtype }) => subtype === 'model_fallback')
    const success = result?.subtype === 'success' && !result.is_error && !otherModel
    return { ...judge({ declined, success, answer, result, log, exit }), tokens: total(result?.usage, CLAUDE_USAGE),
      commands: seen.filter(({ type }) => type === 'assistant').flatMap(({ message }) => message?.content ?? [])
        .filter(({ type }) => type === 'tool_use').map(claudeCommand) }
  },
}

const TOOLS = new Map([['codex', codex], ['claude', claude]])

/** The tool one version's settings use: {label, send(argv, options, sources), read(sent)}, or a refusal that names the choices. */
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
    send: (argv, options, sources = []) => tool.send(tool.bin(env), argv, options, { model, effort, endpoint: named, sources }),
    read: sent => tool.read(sent) }
}

/**
 * Whether a command names a file whose path ends in `suffix`, at a path boundary: not `my-<suffix>` or `<suffix>.bak`.
 * A quote inside a quoted command has a backslash before it. A space with one is part of a file's name.
 */
export function opensFile(command, suffix) {
  const name = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|(?<!\\\\)\\s|[\\n'"\`=:(/<])${name}(?=$|[\\s:;|&)>]|\\\\*['"\`])`).test(command)
}
