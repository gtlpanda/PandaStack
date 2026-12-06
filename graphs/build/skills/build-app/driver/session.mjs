import { withTrackedRun } from '../../../../../core/skills/run-records/tracking.mjs'
import { buildSessionTracking } from '../../../../../core/skills/run-records/adapters.mjs'
// One headless Claude session: the settings it runs with, starting it, and
// reading its result. runClaude, readResult, and probeUntilAvailable follow the
// autobuild kit's lib/loop.mjs; the settings are this driver's own.
import { claudeAgentSettings } from '../../../../../scripts/agent-config.mjs'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, openSync, closeSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildEnv } from './proc.mjs'
import { classifyOutcome, parseResetTime, planLimitWait } from '../../../../../core/skills/native-runtime/limits.mjs'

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
const sleep = ms => new Promise(r => setTimeout(r, ms))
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
  await Promise.race([Promise.all(closed), sleep(graceMs)])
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
async function runClaudeWork({ bin, repo, args, env, logFile, timeoutMs, pidFile, group = false }) {
  const out = openSync(logFile, 'w')
  const err = openSync(`${logFile}.stderr`, 'w')
  try {
    return await new Promise(resolve => {
      const child = trackSession(spawn(bin, args, { cwd: repo, env, stdio: ['ignore', out, err], detached: group }), { pidFile, group })
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; signalSession(child, 'SIGTERM'); setTimeout(() => signalSession(child, 'SIGKILL'), 30_000).unref() }, timeoutMs)
      const done = code => { clearTimeout(timer); sessions.delete(child); groups.delete(child); if (pidFile) rmSync(pidFile, { force: true }); resolve(code) }
      child.on('close', code => done(timedOut ? 124 : (code ?? 1)))
      child.on('error', () => done(127))
    })
  } finally {
    closeSync(out)
    closeSync(err)
  }
}

// A native CLI (the QA loop, the bug hunt) as a tracked child: its stdout and stderr go to logFile and
// logFile.stderr, and a stop or timeout ends its whole process group. Resolves its exit code.
export const runChild = options => runClaudeWork({ ...options, group: true })

export function sliceArgs({ prompt, model, settingsFile }) {
  return ['-p', prompt, '--model', model, '--permission-mode', 'bypassPermissions', '--settings', settingsFile,
    '--append-system-prompt', SYSTEM_PROMPT, '--output-format', 'stream-json', '--verbose']
}

// The session's final result line, or null.
export function readResult(file) {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').trim().split('\n').reverse()
  for (const line of lines) {
    if (!line.includes('"type":"result"')) continue
    try { return JSON.parse(line) } catch { /* keep looking */ }
  }
  return null
}

export function readText(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').slice(-20000) : ''
}

// How the session ended, from the API's point of view: only error channels are
// read, since the transcript itself may discuss "limits" in product code.
export function sessionVerdict(logFile, stopFailureFile) {
  const result = readResult(logFile)
  const errored = result && (result.is_error || result.subtype !== 'success') ? result : null
  let stopFailure = null
  try { stopFailure = existsSync(stopFailureFile) ? JSON.parse(readFileSync(stopFailureFile, 'utf8')) : null } catch { stopFailure = null }
  return { result, ...classifyOutcome({ stopFailure, result: errored, text: readText(`${logFile}.stderr`) }) }
}

// After a usage limit with no reset time: a one-turn session every probeMinutes
// until usage is back, up to maxWaitHours, or until stopped() is true. Returns { ok, ms }.
// `probe` (default: the Claude Haiku probe) and `readProbe` let another provider supply its own one-turn probe.
export async function probeUntilAvailable({ bin, repo, probeLog, probeMinutes, maxWaitHours, marginMinutes, sleepMs, log, stopped = () => false, probe = null, readProbe = readResult }) {
  const started = Date.now()
  const deadline = started + maxWaitHours * 3_600_000
  while (Date.now() < deadline && !stopped()) {
    log(`usage limit: reset time unknown; probing again in ${probeMinutes} min`)
    await sleepMs(probeMinutes * 60_000)
    if (stopped()) break
    const code = probe
      ? await probe()
      : await runClaude({ bin, repo, args: ['-p', 'Reply with OK.', '--model', 'haiku', '--max-turns', '1', '--tools', '', '--output-format', 'stream-json', '--verbose'], env: buildEnv(), logFile: probeLog, timeoutMs: 5 * 60_000 })
    const result = readProbe(probeLog)
    const errored = result && (result.is_error || result.subtype !== 'success') ? result : null
    const verdict = classifyOutcome({ result: errored })
    if (code === 0 && result && result.subtype === 'success' && !result.is_error && verdict.kind === 'normal') {
      log('usage limit: available again')
      return { ok: true, ms: Date.now() - started }
    }
    if (verdict.kind === 'usage_limit') {
      const resetAt = parseResetTime(verdict.message)
      const plan = resetAt && planLimitWait({ resetAt, maxWaitHours: (deadline - Date.now()) / 3_600_000, marginMinutes })
      if (plan && plan.action === 'wait') {
        log(`usage limit: the probe reports a reset at ${resetAt.toISOString()}; waiting until ${plan.resumeAt.toISOString()}`)
        await sleepMs(plan.waitMs)
        return { ok: true, ms: Date.now() - started }
      }
    }
  }
  return { ok: false, ms: Date.now() - started }
}

export function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}
