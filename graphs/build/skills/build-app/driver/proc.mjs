// Process helpers for the /build-app driver. buildEnv follows the autobuild kit
// (~/.autobuild/lib/proc.mjs): a headless session must not inherit the parent
// session's identity or settings env.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

// A Claude session exports its settings env (CLAUDE_CODE_*) into its process, so
// a driver started from one would pass on, for example, an old
// CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL that forces every workflow agent onto one
// model (measured 2026-11-05). Nested sessions also misbehave on CLAUDECODE.
// An hcom-launched session exports HCOM_* (its instance name, process id,
// auto-approve), so a worker that ran `hcom` would act as that parent session.
// All of HCOM_* goes, settings such as HCOM_DIR included: a worker is not an hcom
// participant. A caller that wants one passes it in `extra`.
// Kept: how this machine authenticates and which provider it uses, the standard
// setup for an unattended box.
const DROP = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_EFFORT$|HCOM_)/
const KEEP = /^CLAUDE_CODE_(OAUTH_TOKEN|USE_[A-Z]+|SKIP_[A-Z]+_AUTH|API_KEY_HELPER_TTL_MS|CLIENT_(CERT|KEY|KEY_PASSPHRASE))$/
export function buildEnv(extra = {}, base = process.env) {
  const env = { ...base }
  for (const key of Object.keys(env)) {
    if (DROP.test(key) && !KEEP.test(key)) delete env[key]
  }
  return Object.assign(env, extra)
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

// A pid file outlives a SIGKILL or a reboot, and pids are reused: a live pid
// counts only when its command line is still ours. Linux reads /proc; macOS and
// the BSDs ask ps. Only when ps itself cannot run is alive all we can tell, and
// then the pid counts as ours, so a live loop's lock is never taken.
export function isOurs(pid, marker) {
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return false
  if (existsSync('/proc/self/cmdline')) {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some(a => a.includes(marker)) } catch { return false }
  }
  const ps = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 })
  if (ps.error) return true
  return ps.status === 0 && ps.stdout.includes(marker)
}

// spawnSync in a process group of its own, so a Ctrl-C does not reach the command: a git that one ends prints nothing,
// which reads as "no changes", "no commits" or a changed repository.
export function spawnInOwnGroup(cmd, args, options) {
  const start = () => spawnSync(cmd, args, { ...options, detached: true })
  let r = start()
  // Only before it was in its own group could Ctrl-C end it, so it has not run yet.
  for (let retry = 0; r.signal === 'SIGINT' && retry < 5; retry += 1) r = start()
  return r
}

// Runs a command synchronously; never throws. ownGroup: see spawnInOwnGroup.
export function run(cmd, args, { cwd, env, timeoutMs = 10 * 60_000, input, ownGroup = false } = {}) {
  const r = (ownGroup ? spawnInOwnGroup : spawnSync)(cmd, args, { cwd, env: env || buildEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, input })
  return { ok: r.status === 0, status: r.status, signal: r.signal, timedOut: r.error?.code === 'ETIMEDOUT', out: `${r.stdout || ''}${r.stderr || ''}`, stdout: r.stdout || '', error: r.error ? r.error.message : null }
}

// A command that may ask for a password (push, fetch) needs `ownGroup: false`: without the terminal's group it cannot, and
// a Ctrl-C would leave it running.
export function git(repo, args, opts = {}) {
  return run('git', ['-C', repo, ...args], { ownGroup: true, ...opts })
}

// The last lines of `text`, for a log or a reason.
export function tail(text, lines = 20) {
  return String(text || '').trimEnd().split('\n').slice(-lines).join('\n')
}
