#!/usr/bin/env node
// G4 Claude-launcher fixture: a stand-in `claude` that records what each launch received, then runs the fake it
// stands in for (G4_DELEGATE) unchanged, with the same arguments, environment and stdio. It records the
// arguments, the working directory, how stdin is attached, the modes of the files its stdout and stderr write
// to, whether the launch started a process group of its own and whether a pid file names it, and only the
// listed environment keys, never the whole environment. It writes one marker line to each stream, so a test
// can see where each went, and with G4_SELF_KILL set it ends on SIGKILL instead of running the delegate.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, fstatSync, readFileSync, statSync } from 'node:fs'

const KEYS = ['AUTOBUILD_ACTIVE', 'HARNESS_ACTIVE', 'AUTOBUILD_ROLE', 'HARNESS_ROLE', 'AUTOBUILD_HOME', 'AUTOBUILD_BACKEND',
  'AUTOBUILD_DELIVERY_MODE', 'AUTOBUILD_MODEL', 'AUTOBUILD_SUBAGENT_MODEL', 'AUTOBUILD_PROBE_MODEL', 'AUTOBUILD_CLAUDE_BIN',
  'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'CLAUDE_CODE_RETRY_WATCHDOG', 'CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS',
  'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL',
  'HARNESS_BUILD_ACTIVE', 'PANDASTACK_PROVIDER']

const stdin = () => {
  try {
    const stat = fstatSync(0)
    if (stat.isCharacterDevice()) return stat.rdev === statSync('/dev/null').rdev ? 'null' : 'tty'
    return stat.isFIFO() || stat.isSocket() ? 'pipe' : 'other'
  } catch { return 'closed' }
}
const fileMode = fd => { try { const stat = fstatSync(fd); return stat.isFile() ? stat.mode & 0o777 : null } catch { return null } }
const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim())
const env = Object.fromEntries(KEYS.filter(key => key in process.env).map(key => [key, process.env[key]]))
// Whether the caller's tracking writes this process's pid file (G4_PIDFILE names it). The caller writes it
// right after spawn and nothing orders that before this line, so wait up to two seconds for it.
const readPid = file => { try { return readFileSync(file, 'utf8').trim() } catch { return null } }
let tracked = null
if (process.env.G4_PIDFILE) {
  const until = Date.now() + 2000
  while (readPid(process.env.G4_PIDFILE) !== String(process.pid) && Date.now() < until) await new Promise(r => setTimeout(r, 20))
  tracked = readPid(process.env.G4_PIDFILE) === String(process.pid)
}
appendFileSync(process.env.G4_RECORD, `${JSON.stringify({ args: process.argv.slice(2), env, cwd: process.cwd(), stdin: stdin(),
  stdoutMode: fileMode(1), stderrMode: fileMode(2), ownGroup: pgid === process.pid, tracked, pid: process.pid })}\n`)
process.stdout.write('G4-STDOUT\n')
process.stderr.write('G4-STDERR\n')
if (process.env.G4_SELF_KILL) process.kill(process.pid, 'SIGKILL')

const ran = spawnSync(process.execPath, [process.env.G4_DELEGATE, ...process.argv.slice(2)], { env: process.env, stdio: 'inherit' })
process.exit(ran.status ?? 1)
