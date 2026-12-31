import { withTrackedRun } from '../../../../../core/skills/run-records/tracking.mjs'
import { buildSessionTracking } from '../../../../../core/skills/native-runtime/adapters.mjs'
// One headless Claude session: the settings it runs with, starting it, and
// reading its result. The argv builder and the spawner are core's (claude-exec.mjs,
// shared with autobuild), as are the result reader and the wait loop (claude-result.mjs,
// limits.mjs); the settings and the session tracking are this driver's own.
import { claudeAgentSettings } from '../../../../../scripts/agent-config.mjs'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildEnv } from './proc.mjs'
import { waitUntilAvailable } from '../../../../../core/skills/native-runtime/limits.mjs'
import { errorChannelVerdict, readClaudeResult, readTail } from '../../../../../core/skills/native-runtime/claude-result.mjs'
import { claudeExecArgs, runClaudeExec } from '../../../../../core/skills/native-runtime/claude-exec.mjs'
// The readers live in core (G4); these names are kept for the driver, its Codex session and the hunt bench.
export { readClaudeResult as readResult, readTail as readText }

// Generated agent pins keep their role settings; unpinned agents use the central default. An
// inherited CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL is blanked: set, it forces every
// workflow agent onto one model (measured 2026-11-05). --settings overrides the
// user's settings.json env.
// A headless `claude -p` stops background work (the /dev Workflow run) 10 minutes
// after its last turn unless the ceiling is 0 (measured 2026-11-05: a design run
// was killed at 10 min). The driver's own session timeout is the outer limit.
export const NO_BG_CEILING = { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0' }
export const SESSION_ENV = { ...claudeAgentSettings().env, ...NO_BG_CEILING }
// A second layer under the guard hook; command-text rules alone are not a boundary.
export const DENY = ['Bash(git push)', 'Bash(git push *)', 'Bash(git remote *)', 'Bash(git reset --hard*)', 'Bash(git rebase*)', 'Bash(rm -rf /*)', 'Bash(rm -rf ~*)']

export function sessionSettings(hooksDir) {
  const hook = (file, timeout) => ({ type: 'command', command: `node "${join(hooksDir, file)}"`, timeout })
  return {
    ...claudeAgentSettings(),
    env: SESSION_ENV,
    hooks: {
      PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [hook('guard.mjs', 30)] }],
      StopFailure: [{ hooks: [hook('stop-failure.mjs', 30)] }],
    },
    permissions: { deny: DENY },
  }
}

// What a slice session is told besides the /dev command. The user's own
// CLAUDE.md may ask for plan mode, questions, or worktrees; nobody is there.
export const SYSTEM_PROMPT = 'UNATTENDED BUILD (PandaStack /build-app). No human is present. Do exactly what you were given (a /dev command, or numbered steps), and stop when it reports. Never enter plan mode, never ask a question, never push, never switch branches. Where user-level instructions conflict (plan mode, asking before acting, worktree isolation, retro or changelog updates), the given command or steps win in this session.'

// Running sessions, so stopping the driver stops them instead of orphaning them.
const sessions = new Set()
// Sessions started detached (a Codex session, a native CLI): a stop ends the whole process group.
const groups = new Set()
const signalSession = (child, sig) => {
  try { if (groups.has(child) && child.pid) process.kill(-child.pid, sig); else child.kill(sig) } catch { /* already gone */ }
}

// Registers a session another module spawned, so stopSessions ends it too. With
// pidFile it also holds the pid while the session runs (the orphan check reads it).
export function trackSession(child, { pidFile, group = false } = {}) {
  sessions.add(child)
  if (group) groups.add(child)
  if (pidFile && child.pid) writeFileSync(pidFile, String(child.pid))
  child.once('close', () => { sessions.delete(child); groups.delete(child); if (pidFile) rmSync(pidFile, { force: true }) })
  return child
}

// SIGTERM every running session, then SIGKILL any still running after `graceMs`.
export async function stopSessions(graceMs = 30_000) {
  const closed = [...sessions].map(child => new Promise(r => { child.once('close', r); signalSession(child, 'SIGTERM') }))
  // The timer goes with the wait: left running, it kept the stopped driver alive for the whole grace.
  let timer
  await Promise.race([Promise.all(closed), new Promise(r => { timer = setTimeout(r, graceMs) })])
  clearTimeout(timer)
  for (const child of sessions) signalSession(child, 'SIGKILL')
}

// Starts `bin` and resolves its exit code (124 on timeout, 127 if it cannot start).
// stdout goes to logFile (stream-json), stderr to logFile.stderr.
// pidFile, when given, holds the session's pid while it runs, so a driver
// started after a crash can tell an orphaned session is still at work.
export async function runClaude(options) {
  // Availability probes omit managed --settings; their coverage is deferred.
  if (!options.args.includes('--settings')) return runClaudeWork(options)
  return withTrackedRun(buildSessionTracking(options), () => runClaudeWork(options))
}

// `group`: the child is started detached and a stop or timeout ends its whole process group
// (the native CLIs start children of their own).
// The timeout, the 30 s grace before SIGKILL and the exit codes are core's (runClaudeExec); this keeps the
// session in the driver's tracking while it runs, and out of it afterwards even when it never started.
async function runClaudeWork({ bin, repo, args, env, logFile, timeoutMs, pidFile, group = false }) {
  let child = null
  try {
    return await runClaudeExec(bin, args, { cwd: repo, env, logFile, timeoutMs, group,
      // Held before tracking, so a pid-file write that throws still leaves it to be removed below.
      onSpawn: spawned => { child = spawned; trackSession(spawned, { pidFile, group }) } })
  } finally {
    if (child) { sessions.delete(child); groups.delete(child) }
    if (pidFile) rmSync(pidFile, { force: true })
  }
}

// A native CLI (the QA loop, the bug hunt) as a tracked child: its stdout and stderr go to logFile and
// logFile.stderr, and a stop or timeout ends its whole process group. Resolves its exit code.
export const runChild = options => runClaudeWork({ ...options, group: true })

// maxBudgetUsd: autobuild's final hunt runs as a slice with a dollar cap of its own.
export function sliceArgs({ prompt, model, settingsFile, maxBudgetUsd }) {
  return claudeExecArgs({ prompt, model, maxBudgetUsd, permissionMode: 'bypassPermissions', settingsFile, appendSystemPrompt: SYSTEM_PROMPT })
}

// How the session ended, from the API's point of view: only error channels are
// read, since the transcript itself may discuss "limits" in product code.
export function sessionVerdict(logFile, stopFailureFile) {
  const result = readClaudeResult(logFile)
  let stopFailure = null
  try { stopFailure = existsSync(stopFailureFile) ? JSON.parse(readFileSync(stopFailureFile, 'utf8')) : null } catch { stopFailure = null }
  return { result, ...errorChannelVerdict({ result, stopFailure, stderrFile: `${logFile}.stderr` }) }
}

// After a usage limit with no reset time: a one-turn session every probeMinutes until usage is back,
// up to maxWaitHours, or until stopped() is true. The waiting is core's waitUntilAvailable; this supplies
// the probe. `probe` (default: the Claude Haiku probe) and `readProbe` let another provider supply its own.
// Returns { ok, refused, ms }: a provider refusal ends the wait (refused: true) and is never probed again.
export async function probeUntilAvailable({ bin, repo, probeLog, probeMinutes, maxWaitHours, marginMinutes, sleepMs, log, stopped = () => false, probe = null, readProbe = readClaudeResult }) {
  const runProbe = async () => {
    const code = probe
      ? await probe()
      : await runClaude({ bin, repo, args: claudeExecArgs({ prompt: 'Reply with OK.', model: 'haiku', maxTurns: 1, tools: '' }), env: buildEnv(), logFile: probeLog, timeoutMs: 5 * 60_000 })
    return { code, result: readProbe(probeLog) }
  }
  return waitUntilAvailable({ probe: runProbe, probeEveryMinutes: probeMinutes, maxWaitHours, marginMinutes, sleepMs, log, stopped })
}

export function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}
