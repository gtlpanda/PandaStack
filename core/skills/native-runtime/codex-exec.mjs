// Shared Codex `exec` launcher (spec/contracts/codex-parity-cp-02a.md): how a
// child is built, run in its own process group, and classified. Callers own the
// environment, the prompt, the role-to-sandbox mapping and any retry decision.
import { randomBytes } from 'node:crypto'
import { closeSync, rmSync, writeFileSync } from 'node:fs'
import { readCodexResult } from './codex-result.mjs'
import { TIMEOUT_EXIT, openPrivateLog, runSupervised } from './supervise.mjs'
import { classifyOutcome } from './limits.mjs'
import { ENDPOINT_NAME, codexConcurrencyArgs, endpointUrlOk } from '../../../scripts/agent-config.mjs'
import { exact, fail, fields, record } from './boundary.mjs'

const INPUT = 'INVALID_CODEX_EXEC_INPUT'
const SANDBOXES = ['read-only', 'workspace-write']
const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
const BYPASS_ALIAS = '--yolo' // hidden in Codex's help, but accepted
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/
const EFFORT = /^[a-z]+$/
const DEFAULT_GRACE_MS = 5000
const MESSAGE_MAX = 300

export const CODEX_EXEC_CODES = Object.freeze(Object.fromEntries(['PROVIDER_REFUSAL', 'USAGE_LIMIT', 'AUTH', 'BILLING',
  'TURN_FAILED', 'EXIT_NONZERO', 'TIMEOUT', 'NO_OUTPUT', 'SUCCESS'].map(code => [code, code])))
const NOT_RETRYABLE = new Set([CODEX_EXEC_CODES.PROVIDER_REFUSAL, CODEX_EXEC_CODES.BILLING, CODEX_EXEC_CODES.SUCCESS])
const LIMIT_CODES = { billing: CODEX_EXEC_CODES.BILLING, auth: CODEX_EXEC_CODES.AUTH, usage_limit: CODEX_EXEC_CODES.USAGE_LIMIT }

// NUL can never reach spawn, so a string holding one is rejected as input.
const text = value => typeof value === 'string' && value.length > 0 && !value.includes('\0')
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const nonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0
const check = ok => { if (!ok) fail(INPUT) }
// `fields` detaches a plain object and rejects proxies, getters and other prototypes.
const options = value => fields(value, INPUT)
const optional = (value, ok) => value === undefined || ok(value)

/**
 * The `-c` overrides that point `codex exec` at one named endpoint `{name, baseUrl}` (G5.2, D138). Codex's provider
 * id is prefixed so it can never name one of Codex's built-in providers. `requires_openai_auth=false` keeps the
 * account's own credential off it: a real Codex 0.173, logged in and with OPENAI_API_KEY set, sent no Authorization
 * header to such an endpoint (docs/evidence/codex-endpoint-probe-2026-12-09.md). Values are JSON-quoted, and the
 * name and URL rules leave nothing in them that needs escaping.
 */
export function endpointProviderArgs(endpoint) {
  const e = options(endpoint)
  exact(e, ['name', 'baseUrl'], INPUT)
  check(matches(e.name, ENDPOINT_NAME) && endpointUrlOk(e.baseUrl))
  const id = `pandastack-${e.name}`
  const key = `model_providers.${id}`
  return ['-c', `model_provider=${JSON.stringify(id)}`, '-c', `${key}.name=${JSON.stringify(id)}`,
    '-c', `${key}.base_url=${JSON.stringify(e.baseUrl)}`, '-c', `${key}.wire_api="responses"`,
    '-c', `${key}.requires_openai_auth=false`]
}

// Whether one `-c key=value` override may turn the sandbox off. A value that is one whole quoted string is only text (an
// endpoint's address, say). Any other value that names the setting, such as an inline table, counts.
const QUOTED = /^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/s
function overrideUnsandboxes(override) {
  const [, key, value] = /^([^=]*)=\s*(.*?)\s*$/s.exec(override) ?? ['', '', '']
  if (/^\s*(?:.*\.)?["']?sandbox_mode["']?\s*$/s.test(key)) return !SANDBOXES.includes(value.replace(/^(["'])(.*)\1$/s, '$2'))
  return !QUOTED.test(value) && value.includes('sandbox_mode')
}

/**
 * Whether Codex would run these arguments without its sandbox: a bypass flag, or a sandbox mode other than the two
 * known ones, in any spelling Codex accepts (`--sandbox x`, `--sandbox=x`, `-s x`, `-s=x`, `-sx`, or `sandbox_mode` in a
 * `-c` override). An unknown or missing mode counts, so the answer errs towards true. After `--` all is prompt text.
 * It reads the arguments only: a mode set in the user's own Codex config is not seen.
 */
export function runsUnsandboxed(args) {
  const end = args.indexOf('--'), own = end === -1 ? args : args.slice(0, end)
  // The value of an option with a long and a short name at `own[i]`, or null when that argument is not the option.
  const valueAt = (i, long, short) => {
    const arg = own[i]
    if (arg === long || arg === short) return own[i + 1] ?? ''
    if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1)
    return arg.startsWith(short) ? arg.slice(short.length).replace(/^=/, '') : null
  }
  return own.some((arg, i) => {
    if (arg === BYPASS || arg === BYPASS_ALIAS) return true
    const mode = valueAt(i, '--sandbox', '-s')
    if (mode !== null) return !SANDBOXES.includes(mode)
    return overrideUnsandboxes(valueAt(i, '--config', '-c') ?? '')
  })
}

/**
 * The argv for `codex exec`, prompt on stdin, on the account's own provider or, with `endpoint`, on that endpoint.
 * `--ignore-user-config` is on unless `ignoreUserConfig` is false:
 * autobuild, /build-app and the hunt turn it off because it stops user hooks, and the Codex review gate is one
 * (D128 decision 3, D129).
 * An `unsandboxed` launch must carry the review gate itself: `reviewGate` is the hook `{key, command, hash}` that
 * codex-hook.mjs trustedReviewGate checked. Codex then needs no hooks.json, so nothing that changes that file after the
 * check can leave the session without its gate.
 */
export function codexExecArgs(input) {
  const o = options(input)
  check(SANDBOXES.includes(o.sandbox) && matches(o.model, MODEL) && matches(o.reasoningEffort, EFFORT))
  check(optional(o.subagentModel, value => matches(value, MODEL)))
  check(optional(o.maxConcurrentSubagents, positiveInteger))
  check(optional(o.skipGitRepoCheck, value => typeof value === 'boolean'))
  check(optional(o.ignoreUserConfig, value => typeof value === 'boolean'))
  check(optional(o.outputSchemaFirst, value => typeof value === 'boolean'))
  check(optional(o.outputFile, text) && optional(o.schemaFile, text))
  // Network access is a workspace-write setting only; it is never a way to widen read-only.
  check(optional(o.networkAccess, value => typeof value === 'boolean'))
  check(o.networkAccess !== true || o.sandbox === 'workspace-write')
  // The owner's machine setting (codex-mode.mjs), for builder steps only: a read-only or network step never loses its sandbox.
  check(optional(o.unsandboxed, value => typeof value === 'boolean'))
  check(o.unsandboxed !== true || (o.sandbox === 'workspace-write' && o.networkAccess !== true))
  check(optional(o.reviewGate, gateOk) && (o.reviewGate === undefined || o.unsandboxed === true))
  check(o.unsandboxed !== true || o.reviewGate !== undefined)
  // Built before any argv, so a bad endpoint rejects like every other bad input.
  const endpoint = o.endpoint === undefined ? [] : endpointProviderArgs(o.endpoint)
  const args = ['exec', '--json', '--color', 'never',
    ...(o.unsandboxed === true ? [BYPASS] : ['--sandbox', o.sandbox])]
  if (o.ignoreUserConfig !== false) args.push('--ignore-user-config')
  if (o.skipGitRepoCheck === true) args.push('--skip-git-repo-check')
  args.push('-c', 'approval_policy="never"', '--model', o.model,
    '-c', `model_reasoning_effort=${JSON.stringify(o.reasoningEffort)}`)
  args.push(...endpoint)
  if (o.reviewGate !== undefined) args.push(...reviewGateArgs(o.reviewGate))
  if (o.networkAccess === true) args.push('-c', 'sandbox_workspace_write.network_access=true')
  if (o.subagentModel !== undefined) args.push('-c', `agents.default_subagent_model=${JSON.stringify(o.subagentModel)}`)
  if (o.maxConcurrentSubagents !== undefined) args.push(...codexConcurrencyArgs(o.maxConcurrentSubagents))
  // The hunt passes the schema first (CP-09f keeps its argv exactly as it was); everyone else the reverse.
  const last = o.outputFile !== undefined ? ['--output-last-message', o.outputFile] : []
  const schema = o.schemaFile !== undefined ? ['--output-schema', o.schemaFile] : []
  args.push(...(o.outputSchemaFirst === true ? [...schema, ...last] : [...last, ...schema]))
  args.push('-')
  check(runsUnsandboxed(args) === (o.unsandboxed === true)) // the launch is recorded by the same reading
  return args
}

// Codex names a hook by its file and place, and trusts it by hash. This is the place of a hook given with `-c`.
const SESSION_GATE_KEY = '/<session-flags>/config.toml:pre_tool_use:0:0'
// Codex lets a command run when its hook fails, so a gate that is gone or crashes must block instead (exit 2).
const GATE_COMMAND = /^node "\/[^"$`\\\x00-\x1f\x7f]*\/bughunt\/gate\.mjs" \|\| exit 2$/
const GATE_HASH = /^sha256:[0-9a-f]{64}$/
const gateOk = value => record(value) && Object.keys(value).sort().join() === 'command,hash,key'
  && value.key === SESSION_GATE_KEY && matches(value.command, GATE_COMMAND) && matches(value.hash, GATE_HASH)

/** The arguments that give one Codex session the review gate; without a hash Codex lists the hook but does not run it. */
export function reviewGateArgs({ command, hash }) {
  const trust = hash === undefined ? '' : `,state={${JSON.stringify(SESSION_GATE_KEY)}={trusted_hash=${JSON.stringify(hash)}}}`
  return ['--enable', 'hooks', '-c',
    `hooks={PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(command)},timeout=30}]}]${trust}}`]
}

function runOptions(bin, args, input) {
  check(text(bin) && Array.isArray(args) && args.every(arg => typeof arg === 'string' && !arg.includes('\0')))
  const o = options(input)
  check(text(o.cwd) && text(o.logFile))
  check(optional(o.input, value => typeof value === 'string'))
  check(positiveInteger(o.timeoutMs) && optional(o.graceMs, nonNegativeInteger))
  check(optional(o.signal, value => value instanceof AbortSignal))
  check(optional(o.onSpawn, value => typeof value === 'function'))
  const env = { ...options(o.env) }
  // A nested CLI must not attach itself to its parent's thread.
  delete env.CODEX_THREAD_ID
  return { cwd: o.cwd, env, input: o.input ?? '', logFile: o.logFile, timeoutMs: o.timeoutMs,
    graceMs: o.graceMs ?? DEFAULT_GRACE_MS, signal: o.signal, onSpawn: o.onSpawn }
}

/**
 * Run `bin args` in its own process group and resolve to an exit code: the child's
 * code, 1 when it ended on a signal, 124 on timeout, 130 on abort, 127 when it
 * could not start. Invalid input rejects before any file or process exists. `onSpawn(child)` runs once,
 * right after spawn and before the prompt is written (a caller's session tracking); it may return a
 * callback that receives the prompt write's result. The supervision is core's supervise.mjs, shared with
 * the Claude launcher.
 */
export async function runCodexExec(bin, args, input) {
  const o = runOptions(bin, args, input)
  const recorded = o.signal?.aborted ? null : recordMode(args, o.logFile)
  let started = false
  const onSpawn = child => {
    started = child.pid !== undefined
    return o.onSpawn?.(child)
  }
  try { return await runSupervised(bin, args, { ...o, onSpawn, group: true }) }
  finally { if (recorded && !started) removeRecord(recorded) }
}

// The record of one launch without a sandbox: a new file `<log>.<time>-<id>.unsandboxed` beside its log, read from the
// arguments. It is saved before the session starts, and one that cannot be saved stops the launch with the log untouched.
// Nothing that is already there is ever changed or removed: a log path used again keeps its earlier records, so a record
// says that an unsandboxed launch used this path at that time, not that the latest one did.
// Returns the record's path, or null for a sandboxed launch.
function recordMode(args, logFile) {
  if (!runsUnsandboxed(args)) return null
  const at = new Date(), file = `${logFile}.${at.getTime()}-${randomBytes(4).toString('hex')}.unsandboxed`
  const fd = openPrivateLog(file, 'wx')
  try { writeFileSync(fd, `${at.toISOString()}\n`) }
  catch (error) { rmSync(file, { force: true }); throw error } // its own new file, never an earlier one
  finally { closeSync(fd) }
  return file
}

// Take back the record of a session that never started (its logs would not open, or Codex could not be run). A record
// that cannot be removed stays: one too many, and the launch's own result is what the caller must see.
function removeRecord(file) {
  try { rmSync(file, { force: true }) } catch { /* kept */ }
}

// Provider text is bounded and kept on one line so it cannot forge log lines.
const oneLine = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, MESSAGE_MAX)

function classifyResult(exitCode, result) {
  if (result?.providerRefusal) return { code: CODEX_EXEC_CODES.PROVIDER_REFUSAL, message: result.result }
  if (exitCode === TIMEOUT_EXIT) return { code: CODEX_EXEC_CODES.TIMEOUT, message: 'Codex exec timed out.' }
  if (result?.is_error) {
    const outcome = classifyOutcome({ result })
    const limit = Object.hasOwn(LIMIT_CODES, outcome.kind) ? LIMIT_CODES[outcome.kind] : null
    if (limit) return { code: limit, message: oneLine(outcome.message) }
    return { code: CODEX_EXEC_CODES.TURN_FAILED, message: oneLine(result.result) }
  }
  if (exitCode !== 0) return { code: CODEX_EXEC_CODES.EXIT_NONZERO, message: `Codex exec exited ${exitCode}.` }
  if (!record(result)) return { code: CODEX_EXEC_CODES.NO_OUTPUT, message: 'Codex exec produced no protocol result.' }
  return { code: CODEX_EXEC_CODES.SUCCESS, message: '' }
}

/** Classify a finished run from its exit code and protocol log only. Read errors propagate. */
export function classifyCodexExec(input) {
  const o = options(input)
  check(Number.isInteger(o.exitCode) && text(o.logFile))
  const result = readCodexResult(o.logFile)
  const { code, message } = classifyResult(o.exitCode, result)
  return { code, ok: code === CODEX_EXEC_CODES.SUCCESS, retryable: !NOT_RETRYABLE.has(code), exitCode: o.exitCode,
    message: message.slice(0, MESSAGE_MAX), result }
}
