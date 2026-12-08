// G4 Claude launcher, part A: what every Claude launch receives today, pinned before autobuild and /build-app
// move onto one core argv builder and spawner (the Claude counterpart of CP-09e1 and D129). Each launch goes
// through the recording claude (g4-recording-claude.mjs): argv, the launcher's environment keys, working
// directory, stdin, where stdout and stderr go and the log files' modes, process group, pid-file tracking and
// exit codes. What is not pinned here is listed in spec/contracts/g4-claude-launcher.md. No real provider.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const HERE = fileURLToPath(new URL('.', import.meta.url))
const RECORDER = join(HERE, 'g4-recording-claude.mjs')
const load = rel => import(pathToFileURL(resolve(ROOT, rel)))
const { project, run, FAKE } = await load('graphs/autobuild/tool/test-fixtures/project.mjs')
const { DEFAULTS } = await load('graphs/autobuild/tool/lib/config.mjs')
const session = await load('graphs/build/skills/build-app/driver/session.mjs')
const { buildEnv } = await load('graphs/build/skills/build-app/driver/proc.mjs')

// Cleared from this process for the test: the recorder's keys, the loop's limit and branch overrides, and the
// run-record store, so neither this machine's session nor its settings reach a launch.
const SCRUB = ['AUTOBUILD_ACTIVE', 'HARNESS_ACTIVE', 'AUTOBUILD_ROLE', 'HARNESS_ROLE', 'AUTOBUILD_HOME', 'AUTOBUILD_BACKEND',
  'AUTOBUILD_DELIVERY_MODE', 'AUTOBUILD_MODEL', 'AUTOBUILD_SUBAGENT_MODEL', 'AUTOBUILD_PROBE_MODEL', 'AUTOBUILD_CLAUDE_BIN',
  'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'CLAUDE_CODE_RETRY_WATCHDOG', 'CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS',
  'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL',
  'HARNESS_BUILD_ACTIVE', 'PANDASTACK_PROVIDER', 'PANDASTACK_RUNS_DIR', 'EXPECTED_BRANCH', 'MODEL', 'SUBAGENT_MODEL',
  'MAX_ITERATIONS', 'MAX_TURNS', 'MAX_BUDGET_USD', 'TOTAL_BUDGET_USD', 'NO_PROGRESS_LIMIT', 'REVIEW_EVERY',
  'AUTOBUILD_MAX_ITERATIONS', 'AUTOBUILD_MAX_TURNS', 'AUTOBUILD_MAX_BUDGET_USD', 'AUTOBUILD_TOTAL_BUDGET_USD',
  'AUTOBUILD_NO_PROGRESS_LIMIT', 'AUTOBUILD_REVIEW_EVERY', 'G4_PIDFILE', 'G4_SELF_KILL']
async function scrubbed(vars, fn) {
  const saved = Object.fromEntries([...SCRUB, ...Object.keys(vars)].map(key => [key, process.env[key]]))
  for (const key of SCRUB) delete process.env[key]
  Object.assign(process.env, vars)
  try { return await fn() } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}
const records = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const TEXT_AFTER = new Set(['-p', '--append-system-prompt'])
// Prompts and system prompts become <text>, absolute paths <path>.
const shape = args => args.map((arg, i) => TEXT_AFTER.has(args[i - 1]) ? '<text>' : isAbsolute(arg) ? '<path>' : arg)
const shapeEnv = env => Object.fromEntries(Object.entries(env).map(([key, value]) => [key, isAbsolute(value) ? '<path>' : value]))
const MODELS = { AUTOBUILD_MODEL: 'claude-x-main', AUTOBUILD_SUBAGENT_MODEL: 'claude-x-sub', AUTOBUILD_PROBE_MODEL: 'claude-x-probe' }
// Logs are owner-only. Amended on purpose by part B (D132): before the core launcher they had the default mode
// (0o666 & ~umask); core writes every launch's logs 0600, as it does for Codex (D129).
const LOG_MODE = 0o600
// Whether a process ended within `ms`. A zombie (ended, not yet reaped) counts as ended.
async function endsWithin(pid, ms) {
  const until = Date.now() + ms
  for (;;) {
    let state = ''
    try { state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch { return true }
    if (state === '' || state.startsWith('Z')) return true
    if (Date.now() >= until) return false
    await new Promise(r => setTimeout(r, 50))
  }
}

test('autobuild: builder, review and probe launches keep their argv, environment, directory, stdio and logs', async () => {
  const root = project(['F-1'], { finalReview: true, maxLimitWaitHours: 1 })
  try {
    const record = join(root, '.harness-script.json.g4')
    const result = await scrubbed({}, () => run(root, [{ limit: "You've hit your usage limit" }, {}, { build: 'F-1' }, { review: true }], {
      ...MODELS, AUTOBUILD_CLAUDE_BIN: RECORDER, G4_DELEGATE: FAKE, G4_RECORD: record, PANDASTACK_PROVIDER: 'claude' }))
    assert.equal(result.code, 0, result.loopLog)
    const launches = records(record)
    const roleOf = launch => launch.env.AUTOBUILD_ROLE ?? (launch.args[1] === 'Reply with OK.' ? 'probe' : '?')
    assert.deepEqual(launches.map(roleOf), ['builder', 'probe', 'builder', 'review'])
    const where = realpathSync(root)
    for (const launch of launches) {
      assert.equal(realpathSync(launch.cwd), where)
      assert.equal(launch.stdin, 'null', 'stdin is /dev/null')
      assert.equal(launch.ownGroup, false, 'no process group of its own')
      assert.deepEqual([launch.stdoutMode, launch.stderrMode], [LOG_MODE, LOG_MODE], 'logs are owner-only')
    }
    const SESSION = (maxTurns, budget, allowed) => ['-p', '<text>', '--model', 'claude-x-main', '--max-turns', maxTurns, '--max-budget-usd', budget,
      '--permission-mode', 'dontAsk', '--settings', '<path>', '--allowedTools', ...allowed, '--disallowedTools', ...DEFAULTS.disallowedTools,
      '--strict-mcp-config', '--append-system-prompt', '<text>', '--output-format', 'stream-json', '--verbose', '--include-hook-events']
    const [builder, probe, , review] = launches
    assert.deepEqual(shape(builder.args), SESSION('200', '50', ['Read']))
    assert.deepEqual(shape(review.args), SESSION('80', '25', DEFAULTS.reviewTools))
    assert.deepEqual(probe.args, ['-p', 'Reply with OK.', '--model', 'claude-x-probe', '--max-turns', '1', '--tools', '', '--strict-mcp-config',
      '--output-format', 'stream-json', '--verbose'])
    const SESSION_ENV = role => ({ AUTOBUILD_ACTIVE: '1', HARNESS_ACTIVE: '1', AUTOBUILD_ROLE: role, HARNESS_ROLE: role, AUTOBUILD_HOME: '<path>',
      AUTOBUILD_BACKEND: 'claude', AUTOBUILD_DELIVERY_MODE: 'full', ...MODELS, AUTOBUILD_CLAUDE_BIN: '<path>',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_RETRY_WATCHDOG: '1', CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: '1800000',
      PANDASTACK_PROVIDER: 'claude' })
    assert.deepEqual(shapeEnv(builder.env), SESSION_ENV('builder'))
    assert.deepEqual(shapeEnv(review.env), SESSION_ENV('review'))
    // The probe adds only the retry watchdog, switched off (loop.mjs runProbe), to what the loop was started with.
    assert.deepEqual(shapeEnv(probe.env), { ...MODELS, AUTOBUILD_CLAUDE_BIN: '<path>', CLAUDE_CODE_RETRY_WATCHDOG: '0', PANDASTACK_PROVIDER: 'claude' })
    // Sessions write stdout to their log and stderr beside it; the probe writes both to one log.
    const logs = readdirSync(join(root, 'logs'))
    const iteration = join(root, 'logs', logs.find(name => /-iter-01-F-1-retry-\d+\.jsonl$/.test(name)))
    assert.match(readFileSync(iteration, 'utf8'), /^G4-STDOUT$/m)
    assert.doesNotMatch(readFileSync(iteration, 'utf8'), /G4-STDERR/)
    assert.match(readFileSync(`${iteration}.stderr`, 'utf8'), /^G4-STDERR$/m)
    const probeLog = readFileSync(join(root, '.harness', 'probe.jsonl'), 'utf8')
    assert.match(probeLog, /^G4-STDOUT$/m)
    assert.match(probeLog, /^G4-STDERR$/m)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// One /build-app launch through session.mjs, against the recorder delegating to a script of our own. `pidFile`
// says whether the launch is given one (the recorder then waits for it). Everything is read before cleanup.
async function buildLaunch(start, { delegate = 'process.exit(Number(process.env.G4_EXIT || 0))', exit = '0', pidFile: tracked = true, selfKill = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'g4-claude-')))
  execFileSync('git', ['init', '-q', dir])
  const script = join(dir, 'delegate.mjs'), record = join(dir, 'record.jsonl'), pidFile = join(dir, 'session.pid'), logFile = join(dir, 'session.jsonl')
  writeFileSync(script, [`import { writeFileSync } from 'node:fs'`, `writeFileSync(${JSON.stringify(join(dir, 'delegate.pid'))}, String(process.pid))`,
    `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }))`, delegate, ''].join('\n'))
  try {
    const vars = { G4_DELEGATE: script, G4_RECORD: record, G4_EXIT: exit, ...(tracked ? { G4_PIDFILE: pidFile } : {}), ...(selfKill ? { G4_SELF_KILL: '1' } : {}) }
    const code = await scrubbed(vars, () => start({ dir, pidFile: tracked ? pidFile : undefined, logFile }))
    const read = file => existsSync(file) ? readFileSync(file, 'utf8') : null
    return { code, launches: records(record), dir, pidLeft: existsSync(pidFile), log: read(logFile), stderr: read(`${logFile}.stderr`),
      delegatePid: Number(read(join(dir, 'delegate.pid')) ?? 0) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const only = launches => { assert.equal(launches.length, 1, JSON.stringify(launches)); return launches[0] }

test('/build-app: a slice launch keeps its argv, environment, directory, stdio, logs, tracking and exit code', async () => {
  assert.match(session.SYSTEM_PROMPT, /^UNATTENDED BUILD \(PandaStack \/build-app\)\./)
  const args = session.sliceArgs({ prompt: 'do the slice', model: 'claude-x-main', settingsFile: '/s/settings.json' })
  assert.deepEqual(args, ['-p', 'do the slice', '--model', 'claude-x-main', '--permission-mode', 'bypassPermissions', '--settings', '/s/settings.json',
    '--append-system-prompt', session.SYSTEM_PROMPT, '--output-format', 'stream-json', '--verbose'])
  // The launcher passes the environment it is given through unchanged; the driver composes it with buildEnv
  // (built inside the launch, where the recorder's own variables are set).
  const { code, launches, dir, pidLeft, log, stderr } = await buildLaunch(({ dir, pidFile, logFile }) =>
    session.runClaude({ bin: RECORDER, repo: dir, logFile, timeoutMs: 60_000, pidFile, args,
      env: buildEnv({ ...session.NO_BG_CEILING, HARNESS_BUILD_ACTIVE: '1' }) }), { exit: '3' })
  assert.equal(code, 3, 'the child\'s exit code')
  const launch = only(launches)
  assert.deepEqual(launch.args, args)
  assert.equal(launch.cwd, dir)
  assert.equal(launch.stdin, 'null')
  assert.equal(launch.ownGroup, false)
  assert.equal(launch.tracked, true, 'the pid file names the session while it runs')
  assert.equal(pidLeft, false, 'and is removed when it ends')
  assert.deepEqual([launch.stdoutMode, launch.stderrMode], [LOG_MODE, LOG_MODE])
  assert.match(log, /^G4-STDOUT$/m)
  assert.doesNotMatch(log, /G4-STDERR/)
  assert.match(stderr, /^G4-STDERR$/m)
  assert.deepEqual(launch.env, { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0', HARNESS_BUILD_ACTIVE: '1' })
})

test('/build-app: group launch, timeout, signal exit and missing binary', async () => {
  const grouped = await buildLaunch(({ dir, pidFile, logFile }) => session.runChild({ bin: RECORDER, repo: dir, logFile, timeoutMs: 60_000, pidFile, args: ['x'], env: buildEnv() }))
  assert.equal(grouped.code, 0)
  assert.equal(only(grouped.launches).ownGroup, true)
  assert.equal(grouped.launches[0].tracked, true)
  assert.equal(grouped.launches[0].stdin, 'null')
  // A timeout resolves 124 and ends the whole group: the delegate, a grandchild, does not outlive it. The
  // deadline leaves room for a loaded machine to start both processes; the delegate ends itself well after it.
  const slow = await buildLaunch(({ dir, pidFile, logFile }) => session.runChild({ bin: RECORDER, repo: dir, logFile, timeoutMs: 5000, pidFile, args: ['x'], env: buildEnv() }),
    { delegate: 'setTimeout(() => process.exit(0), 20000)' })
  assert.equal(slow.code, 124)
  assert.equal(slow.pidLeft, false, 'the pid file is removed after a timeout')
  assert.ok(slow.delegatePid > 0, 'the delegate started before the deadline')
  assert.ok(await endsWithin(slow.delegatePid, 3000), 'the group was ended')
  // A child that ends on a signal resolves 1.
  const killed = await buildLaunch(({ dir, pidFile, logFile }) => session.runClaude({ bin: RECORDER, repo: dir, logFile, timeoutMs: 60_000, pidFile, args: ['-p', 'x'], env: buildEnv() }),
    { selfKill: true })
  assert.equal(killed.code, 1)
  const missing = await buildLaunch(({ dir, logFile }) => session.runClaude({ bin: join(dir, 'no-such-claude'), repo: dir, logFile, timeoutMs: 60_000, args: ['-p', 'x'], env: buildEnv() }),
    { pidFile: false })
  assert.equal(missing.code, 127)
})

test('/build-app: the availability probe keeps its argv, environment, stdio and logs', async () => {
  const { launches, log, stderr } = await buildLaunch(({ dir, logFile }) => session.probeUntilAvailable({ bin: RECORDER, repo: dir, probeLog: logFile,
    probeMinutes: 1, maxWaitHours: 1, marginMinutes: 0, sleepMs: async () => {}, log: () => {} }), { pidFile: false })
  const launch = only(launches)
  assert.deepEqual(launch.args, ['-p', 'Reply with OK.', '--model', 'haiku', '--max-turns', '1', '--tools', '', '--output-format', 'stream-json', '--verbose'])
  assert.deepEqual(launch.env, {})
  assert.equal(launch.stdin, 'null')
  assert.equal(launch.ownGroup, false)
  assert.match(log, /^G4-STDOUT$/m)
  assert.match(stderr, /^G4-STDERR$/m)
})
