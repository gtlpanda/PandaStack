// Launch autobuild sessions and probes through the selected provider's CLI.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { claudeExecArgs, runClaudeExec } from '../../../../core/skills/native-runtime/claude-exec.mjs'
import { providerDetails } from '../../../../core/skills/native-runtime/launch-settings.mjs'
import { autobuildTracking } from '../../../../core/skills/native-runtime/adapters.mjs'
import { withTrackedRun } from '../../../../core/skills/run-records/tracking.mjs'
import { runCodex } from './codex.mjs'
import { statePath } from './config.mjs'
import { observeContextLaunch } from './context-receipt.mjs'
import { buildEnv, sessionConfigEnv } from './proc.mjs'

const HOME = resolve(import.meta.dirname, '..')
const launchers = new Map([
  ['claude-cli', { session: runTrackedClaude, probe: runClaudeProbe }],
  ['codex-cli', { session: runCodexSession, probe: runCodexProbe }]
])

export function launchAdapter(backend) {
  return launchers.get(providerDetails(backend, 'claude').launchProtocol)
}

function runTrackedClaude(config, options, context) {
  return withTrackedRun(autobuildTracking(config, 'session'), () => runClaudeSession(config, options, context))
}

async function runClaudeSession(config, options, { track, sessionSettings, readHostFeedback }) {
  let { prompt } = options
  const { role, appendSystemPrompt, maxTurns, maxBudgetUsd, allowedTools, logFile, beforeLaunch } = options
  // What the host's gate reported after the previous session on this feature (claude-host).
  const hostFeedback = role === 'builder' ? readHostFeedback(config) : null
  if (hostFeedback) {
    prompt += `\nThe gate that ran after the previous session on ${hostFeedback.feature} failed. Fix this first:\n` +
      hostFeedback.feedback.slice(-8000)
  }
  const settingsFile = statePath(config, 'session-settings.json')
  writeFileSync(settingsFile, `${JSON.stringify(sessionSettings(config), null, 2)}\n`)
  const env = buildEnv(config, {
    AUTOBUILD_ACTIVE: '1',
    HARNESS_ACTIVE: '1',
    AUTOBUILD_ROLE: role,
    HARNESS_ROLE: role,
    AUTOBUILD_HOME: HOME,
    ...sessionConfigEnv(config),
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_RETRY_WATCHDOG: '1',
    CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: String(config.limits.watchdogMaxWaitMs),
  })
  const args = claudeExecArgs({
    prompt, model: config.model, maxTurns, maxBudgetUsd, permissionMode: 'dontAsk', settingsFile,
    allowedTools, disallowedTools: config.disallowedTools, strictMcpConfig: true, appendSystemPrompt, includeHookEvents: true,
  })
  beforeLaunch?.()
  return runClaudeExec(config.claudeBin, args, {
    cwd: config.root, env, logFile,
    onSpawn(child) {
      track(child)
      observeContextLaunch(child, options)
    },
  })
}

async function runCodexSession(config, options, { track }) {
  let { prompt } = options
  const { role, appendSystemPrompt, logFile, beforeLaunch, onContextSupplied, onContextUncertain } = options
  const feedback = statePath(config, 'codex-feedback.txt')
  if (role === 'builder' && existsSync(feedback)) prompt += `\nPrevious gate feedback:\n${readFileSync(feedback, 'utf8')}`
  return runCodex(config, {
    role, prompt, appendSystemPrompt, logFile, beforeLaunch, onContextSupplied, onContextUncertain,
  }, track)
}

function runClaudeProbe(config, logFile, track) {
  const env = buildEnv(config, { CLAUDE_CODE_RETRY_WATCHDOG: '0' })
  const args = claudeExecArgs({
    prompt: 'Reply with OK.', model: config.probeModel, maxTurns: 1, tools: '', strictMcpConfig: true,
  })
  return runClaudeExec(config.claudeBin, args, { cwd: config.root, env, logFile, oneLog: true, onSpawn: track })
}

function runCodexProbe(config, logFile, track) {
  return runCodex(config, { role: 'probe', prompt: 'Reply OK.', logFile }, track)
}
