// Shared Claude `-p` launcher (G4, spec/contracts/g4-claude-launcher.md): the one argv builder and the one
// spawner for every headless Claude session autobuild and /build-app start. Callers own the prompt, the
// environment, the settings file and their tracking (onSpawn); the supervision is supervise.mjs, shared with
// the Codex launcher.
import { fail, fields } from './boundary.mjs'
import { runSupervised } from './supervise.mjs'

const INPUT = 'INVALID_CLAUDE_EXEC_INPUT'
const PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'dontAsk', 'plan']
const DEFAULT_GRACE_MS = 30_000

const check = ok => { if (!ok) fail(INPUT) }
const optional = (value, ok) => value === undefined || ok(value)
const text = value => typeof value === 'string' && value.length > 0 && !value.includes('\0')
const noNul = value => typeof value === 'string' && !value.includes('\0')
const words = value => Array.isArray(value) && value.every(text)
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const positiveNumber = value => typeof value === 'number' && Number.isFinite(value) && value > 0
const flag = value => typeof value === 'boolean'
// A mistyped option would otherwise be dropped in silence (a missing turn cap, say), so unknown keys are refused.
const known = (o, keys) => Object.keys(o).every(key => keys.includes(key))
const ARG_KEYS = ['prompt', 'model', 'maxTurns', 'maxBudgetUsd', 'permissionMode', 'settingsFile', 'allowedTools', 'disallowedTools',
  'tools', 'strictMcpConfig', 'appendSystemPrompt', 'includeHookEvents']
const RUN_KEYS = ['cwd', 'env', 'logFile', 'oneLog', 'timeoutMs', 'graceMs', 'group', 'onSpawn']

/**
 * The argv for `claude -p`, in the one order every launch uses: the prompt, the model, the turn and dollar
 * caps, the permission mode, the settings file, the allowed and disallowed tools, the tool list, the MCP
 * switch, the appended system prompt, then stream-json output (with hook events when asked). A list option
 * given as [] still emits its flag, as the callers always have.
 */
export function claudeExecArgs(input) {
  const o = fields(input, INPUT)
  check(known(o, ARG_KEYS))
  // Any model name a provider accepts (aliases, [1m] suffixes, Vertex `@` versions); never one that reads as a flag.
  check(text(o.prompt) && text(o.model) && !o.model.startsWith('-'))
  check(optional(o.maxTurns, positiveInteger) && optional(o.maxBudgetUsd, positiveNumber))
  check(optional(o.permissionMode, value => PERMISSION_MODES.includes(value)))
  check(optional(o.settingsFile, text) && optional(o.appendSystemPrompt, noNul))
  check(optional(o.allowedTools, words) && optional(o.disallowedTools, words) && optional(o.tools, noNul))
  check(optional(o.strictMcpConfig, flag) && optional(o.includeHookEvents, flag))
  const args = ['-p', o.prompt, '--model', o.model]
  if (o.maxTurns !== undefined) args.push('--max-turns', String(o.maxTurns))
  if (o.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(o.maxBudgetUsd))
  if (o.permissionMode !== undefined) args.push('--permission-mode', o.permissionMode)
  if (o.settingsFile !== undefined) args.push('--settings', o.settingsFile)
  if (o.allowedTools !== undefined) args.push('--allowedTools', ...o.allowedTools)
  if (o.disallowedTools !== undefined) args.push('--disallowedTools', ...o.disallowedTools)
  if (o.tools !== undefined) args.push('--tools', o.tools)
  if (o.strictMcpConfig === true) args.push('--strict-mcp-config')
  if (o.appendSystemPrompt !== undefined) args.push('--append-system-prompt', o.appendSystemPrompt)
  args.push('--output-format', 'stream-json', '--verbose')
  if (o.includeHookEvents === true) args.push('--include-hook-events')
  return args
}

/**
 * Run a Claude session (or, for /build-app's native CLIs, any child the same way) with stdin from /dev/null,
 * and resolve to its exit code: the child's, 1 after a signal, 124 on timeout, 127 when it could not start.
 * Options: cwd, env, logFile (stderr to `${logFile}.stderr`, or both streams to logFile with `oneLog`),
 * timeoutMs (none when omitted; a positive number, rounded up), graceMs (30 s by default), group (a process group of its own; off by
 * default, as today's Claude launches), onSpawn(child) for the caller's tracking.
 */
export async function runClaudeExec(bin, args, input) {
  check(text(bin) && Array.isArray(args) && args.every(noNul))
  const o = fields(input, INPUT)
  check(known(o, RUN_KEYS))
  check(text(o.cwd) && text(o.logFile) && o.env !== null && typeof o.env === 'object')
  check(optional(o.timeoutMs, positiveNumber) && optional(o.graceMs, value => Number.isSafeInteger(value) && value >= 0))
  check(optional(o.group, flag) && optional(o.oneLog, flag) && optional(o.onSpawn, value => typeof value === 'function'))
  return runSupervised(bin, args, { cwd: o.cwd, env: { ...o.env }, logFile: o.logFile, oneLog: o.oneLog === true,
    // A fractional deadline (minutes from a config) rounds up to whole milliseconds.
    timeoutMs: o.timeoutMs === undefined ? undefined : Math.ceil(o.timeoutMs), graceMs: o.graceMs ?? DEFAULT_GRACE_MS, group: o.group === true, onSpawn: o.onSpawn })
}
