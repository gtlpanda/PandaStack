// One child process, supervised (G4): its logs, an optional deadline, an abort signal, and how it ends. Shared
// by the Codex launcher (codex-exec.mjs) and the Claude launcher (claude-exec.mjs); callers validate their own
// options before calling. Exit codes: the child's code, 1 when it ended on a signal, 124 on timeout, 130 on
// abort, 127 when it could not start.
import { spawn } from 'node:child_process'
import { closeSync, fchmodSync, openSync, rmSync } from 'node:fs'

export const TIMEOUT_EXIT = 124
export const ABORT_EXIT = 130
export const SPAWN_FAILED_EXIT = 127

// Private log files: the mode is forced whatever the umask, and even when the file already existed. When it cannot be,
// a file this call created ('wx') is removed again; one that may have been there before is left.
export function openPrivateLog(file, flag = 'w') {
  const fd = openSync(file, flag, 0o600)
  try { fchmodSync(fd, 0o600) } catch (error) {
    closeSync(fd)
    if (flag === 'wx') rmSync(file, { force: true })
    throw error
  }
  return fd
}

// setTimeout fires at once above 2^31-1 ms, so a longer wait is armed in steps.
// Returns the function that cancels it.
const TIMER_MAX_MS = 2 ** 31 - 1
function startTimer(ms, onDone) {
  let timer
  const arm = remaining => {
    timer = setTimeout(() => remaining > TIMER_MAX_MS ? arm(remaining - TIMER_MAX_MS) : onDone(), Math.min(remaining, TIMER_MAX_MS))
  }
  arm(ms)
  return () => clearTimeout(timer)
}

// Signal the child's whole group when it leads one, else the child alone. ESRCH (gone) and EPERM (id no
// longer ours) leave nothing to do; throwing here would escape from a timer as an uncaught error.
function signalChild(child, signal, group) {
  if (!child?.pid) return
  try {
    if (group) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error }
}

/**
 * Run `bin args` and resolve to an exit code (above). Options, already validated by the caller:
 * - cwd, env, logFile: stdout goes to logFile and stderr to `${logFile}.stderr`, or both to logFile with
 *   `oneLog`. Logs are owner-only (0600).
 * - input: a string written to stdin, or undefined for stdin from /dev/null.
 * - group (default true): the child leads a process group of its own, which every stop signals and which is
 *   killed once the child ends, so no descendant outlives the run. Without it only the child is signalled.
 * - timeoutMs (optional), graceMs: on timeout or abort, SIGTERM, then SIGKILL after graceMs.
 * - signal: an AbortSignal.
 * - onSpawn(child): runs once, right after spawn and before any input is written (a caller's tracking). With
 *   input, it may return a callback that receives the write's result.
 */
export async function runSupervised(bin, args, o) {
  if (o.signal?.aborted) return ABORT_EXIT
  const out = openPrivateLog(o.logFile)
  let err
  try {
    err = o.oneLog ? out : openPrivateLog(`${o.logFile}.stderr`)
    return await new Promise(resolveExit => superviseChild(bin, args, o, [out, err], resolveExit))
  } finally {
    closeSync(out)
    if (err !== undefined && err !== out) closeSync(err)
  }
}

function superviseChild(bin, args, o, [out, err], resolveExit) {
  const group = o.group !== false
  let child, reason = null, settled = false, cancelForce = () => {}, cancelDeadline = () => {}
  const finish = code => {
    if (settled) return
    settled = true
    cancelDeadline()
    cancelForce()
    o.signal?.removeEventListener('abort', onAbort)
    // A descendant that stayed in the group must not outlive the run.
    if (group) signalChild(child, 'SIGKILL', true)
    resolveExit(reason ?? code)
  }
  // The first reason wins; SIGKILL follows SIGTERM after the grace period.
  const stop = code => {
    if (reason !== null || settled) return
    reason = code
    signalChild(child, 'SIGTERM', group)
    cancelForce = startTimer(o.graceMs, () => signalChild(child, 'SIGKILL', group))
  }
  const onAbort = () => stop(ABORT_EXIT)
  if (o.timeoutMs !== undefined) cancelDeadline = startTimer(o.timeoutMs, () => stop(TIMEOUT_EXIT))
  const withInput = o.input !== undefined
  try {
    child = spawn(bin, args, { cwd: o.cwd, env: o.env, detached: group, stdio: [withInput ? 'pipe' : 'ignore', out, err] })
  } catch {
    finish(SPAWN_FAILED_EXIT)
    return
  }
  o.signal?.addEventListener('abort', onAbort, { once: true })
  child.once('error', () => finish(SPAWN_FAILED_EXIT))
  child.once('close', code => finish(code ?? 1))
  // A caller's hook that throws, or an input write that throws, ends the run at once: the child is killed
  // and the timers cancelled, so nothing outlives the rejection.
  const abandon = error => {
    settled = true
    cancelDeadline()
    cancelForce()
    o.signal?.removeEventListener('abort', onAbort)
    signalChild(child, 'SIGKILL', group)
    throw error
  }
  let written
  try { written = o.onSpawn?.(child) } catch (error) { abandon(error) }
  if (!withInput) return
  if (typeof written !== 'function') written = undefined
  // A child that exits before reading its input closes stdin early (EPIPE).
  child.stdin.on('error', () => {})
  try { child.stdin.end(o.input, written) } catch (error) {
    try { written?.(error) } finally { abandon(error) }
  }
}
