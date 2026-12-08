// G4 Claude launcher, part B (spec/contracts/g4-claude-launcher.md, D132): core's claude-exec.mjs is the one
// Claude argv builder and spawner. The launches themselves are pinned in g4-claude-launch-pins.test.mjs; this
// file checks the builder's output for every caller, its refusals, the spawner's own edges, and that no
// other copy is left.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const load = rel => import(pathToFileURL(resolve(ROOT, rel)))
const { claudeExecArgs, runClaudeExec } = await load('core/skills/native-runtime/claude-exec.mjs')
const STREAM = ['--output-format', 'stream-json', '--verbose']

test('the builder gives each caller today\'s argv', async () => {
  // autobuild's builder and review session.
  assert.deepEqual(claudeExecArgs({ prompt: 'P', model: 'opus', maxTurns: 200, maxBudgetUsd: 50, permissionMode: 'dontAsk', settingsFile: '/s.json',
    allowedTools: ['Read', 'Bash(git add *)'], disallowedTools: ['WebFetch', 'mcp__*'], strictMcpConfig: true, appendSystemPrompt: 'S', includeHookEvents: true }),
  ['-p', 'P', '--model', 'opus', '--max-turns', '200', '--max-budget-usd', '50', '--permission-mode', 'dontAsk', '--settings', '/s.json',
    '--allowedTools', 'Read', 'Bash(git add *)', '--disallowedTools', 'WebFetch', 'mcp__*', '--strict-mcp-config', '--append-system-prompt', 'S',
    ...STREAM, '--include-hook-events'])
  // autobuild's probe and /build-app's probe.
  assert.deepEqual(claudeExecArgs({ prompt: 'Reply with OK.', model: 'claude-haiku-5-5', maxTurns: 1, tools: '', strictMcpConfig: true }),
    ['-p', 'Reply with OK.', '--model', 'claude-haiku-5-5', '--max-turns', '1', '--tools', '', '--strict-mcp-config', ...STREAM])
  assert.deepEqual(claudeExecArgs({ prompt: 'Reply with OK.', model: 'haiku', maxTurns: 1, tools: '' }),
    ['-p', 'Reply with OK.', '--model', 'haiku', '--max-turns', '1', '--tools', '', ...STREAM])
  // The hunt bench, against today's literal (run-bench.mjs before part B).
  const { benchArgs, BENCH_PROMPT } = await load('graphs/hunt/bench/run-bench.mjs')
  for (const fixMode of [false, true]) {
    assert.deepEqual(benchArgs({ fixMode, model: 'opus', settingsFile: '/b/settings.json' }),
      ['-p', `/bughunt pr --base main${fixMode ? ' --fix' : ''}`, '--model', 'opus', '--permission-mode', 'bypassPermissions', '--settings', '/b/settings.json',
        '--append-system-prompt', BENCH_PROMPT, ...STREAM])
  }
  // An empty tool list still emits its flag, as autobuild always has; fractional dollar caps keep their value.
  assert.deepEqual(claudeExecArgs({ prompt: 'P', model: 'opus', maxBudgetUsd: 2.5, allowedTools: [] }), ['-p', 'P', '--model', 'opus', '--max-budget-usd', '2.5', '--allowedTools', ...STREAM])
  // A model name with a context suffix or a Vertex version is a model name.
  for (const model of ['claude-opus-5-5[1m]', 'claude-opus-5-5@20261201', 'us.anthropic.claude-opus-5-5']) assert.equal(claudeExecArgs({ prompt: 'P', model })[3], model)
  // autobuild's final hunt: a slice with its own dollar cap, placed where the one builder places it.
  const { sliceArgs, SYSTEM_PROMPT } = await load('graphs/build/skills/build-app/driver/session.mjs')
  assert.deepEqual(sliceArgs({ prompt: 'H', model: 'opus', settingsFile: '/h.json', maxBudgetUsd: 100 }),
    ['-p', 'H', '--model', 'opus', '--max-budget-usd', '100', '--permission-mode', 'bypassPermissions', '--settings', '/h.json', '--append-system-prompt', SYSTEM_PROMPT, ...STREAM])
})

test('the builder and the spawner refuse what no launch should get', async () => {
  const refused = input => assert.throws(() => claudeExecArgs(input), e => e.code === 'INVALID_CLAUDE_EXEC_INPUT', JSON.stringify(input))
  refused({ model: 'opus' })
  refused({ prompt: '', model: 'opus' })
  refused({ prompt: 'a\0b', model: 'opus' })
  refused({ prompt: 'P', model: '-opus' })
  refused({ prompt: 'P', model: 'opus', maxTurns: 0 })
  refused({ prompt: 'P', model: 'opus', maxTurns: '200' })
  refused({ prompt: 'P', model: 'opus', maxBudgetUsd: Number.NaN })
  refused({ prompt: 'P', model: 'opus', permissionMode: 'yolo' })
  refused({ prompt: 'P', model: 'opus', allowedTools: 'Read' })
  refused({ prompt: 'P', model: 'opus', allowedTools: [''] })
  refused({ prompt: 'P', model: 'opus', strictMcpConfig: 'yes' })
  refused({ prompt: 'P', model: 'opus', unknown: 1 })
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'g4-exec-')))
  try {
    const base = { cwd: dir, env: {}, logFile: join(dir, 'log') }
    for (const options of [{ ...base, timeoutMs: 0 }, { ...base, cwd: '' }, { ...base, group: 'yes' }, { ...base, onSpawn: 'x' }, { ...base, env: null }, { ...base, timeout: 5 }]) {
      await assert.rejects(runClaudeExec(process.execPath, ['-e', ''], options), e => e.code === 'INVALID_CLAUDE_EXEC_INPUT', JSON.stringify(Object.keys(options)))
    }
    await assert.rejects(runClaudeExec(process.execPath, ['a\0b'], base), e => e.code === 'INVALID_CLAUDE_EXEC_INPUT')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// A node child as the session, run through runClaudeExec.
async function child(script, options = {}) {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'g4-exec-')))
  const logFile = join(dir, 'session.jsonl')
  try {
    const code = await runClaudeExec(process.execPath, ['-e', script], { cwd: dir, env: { PATH: process.env.PATH }, logFile, ...options })
    const read = file => { try { return readFileSync(file, 'utf8') } catch { return null } }
    return { code, log: read(logFile), stderr: read(`${logFile}.stderr`), mode: statSync(logFile).mode & 0o777, dir }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('the spawner: owner-only logs, one shared log on request, stdin from /dev/null, exit codes', async () => {
  const ran = await child(`const fs = require('node:fs'); console.log('out'); console.error('err'); console.log(fs.fstatSync(0).rdev === fs.statSync('/dev/null').rdev ? 'stdin-null' : 'stdin-other'); process.exit(4)`)
  assert.equal(ran.code, 4)
  assert.equal(ran.mode, 0o600)
  assert.match(ran.log, /^out$/m)
  assert.match(ran.log, /^stdin-null$/m)
  assert.equal(ran.stderr, 'err\n')
  const one = await child(`console.log('out'); console.error('err')`, { oneLog: true })
  assert.match(one.log, /^out$/m)
  assert.match(one.log, /^err$/m)
  assert.equal(one.stderr, null, 'no stderr file with one log')
  assert.equal((await child(`process.kill(process.pid, 'SIGKILL')`)).code, 1)
  // A timeout without a group signals the child itself: it ends long before its own 20 s. A fractional deadline rounds up.
  const started = Date.now()
  assert.equal((await child('setTimeout(() => {}, 20000)', { timeoutMs: 300.5, graceMs: 100 })).code, 124)
  assert.ok(Date.now() - started < 5000, 'the child was signalled, not waited out')
})

test('the spawner: a tracking hook that throws ends the child and rejects; its return value is ignored without stdin', async () => {
  let pid = null
  await assert.rejects(child('setTimeout(() => {}, 20000)', { onSpawn: spawned => { pid = spawned.pid; throw new Error('tracking failed') } }), /tracking failed/)
  assert.ok(pid > 0)
  const until = Date.now() + 3000
  let state = 'running'
  while (Date.now() < until) {
    try { state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch { state = '' }
    if (state === '' || state.startsWith('Z')) break
    await new Promise(r => setTimeout(r, 50))
  }
  assert.ok(state === '' || state.startsWith('Z'), 'the child was killed')
  let called = false
  const ok = await child('process.exit(0)', { onSpawn: () => () => { called = true } })
  assert.equal(ok.code, 0)
  assert.equal(called, false, 'with stdin from /dev/null there is no write to report')
})

test('the spawner: a grouped child\'s leftover descendant is killed when it ends; an ungrouped one is left alone', async () => {
  const leave = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync('grandchild.pid', String(c.pid)); c.unref(); process.exit(0)`
  const ended = async pid => {
    const until = Date.now() + 3000
    for (;;) {
      let state = ''
      try { state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch { return true }
      if (state === '' || state.startsWith('Z')) return true
      if (Date.now() >= until) return false
      await new Promise(r => setTimeout(r, 50))
    }
  }
  for (const group of [true, false]) {
    const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'g4-exec-')))
    try {
      const code = await runClaudeExec(process.execPath, ['-e', leave], { cwd: dir, env: { PATH: process.env.PATH }, logFile: join(dir, 'log'), group })
      assert.equal(code, 0)
      const pid = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'))
      assert.equal(await ended(pid), group, group ? 'killed with its group' : 'left running without a group')
      if (!group) process.kill(pid, 'SIGKILL')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('only core builds a Claude argv or spawns a Claude session', () => {
  // A copy of the builder spells out the stream-json output flags or a Claude cap flag; a copy of the spawner calls spawn().
  const builder = /['"`]--output-format['"`]\s*,\s*['"`]stream-json['"`]|['"`]--output-format=stream-json['"`]|['"`]--max-(?:budget-usd|turns)['"`]/
  const callers = ['graphs/autobuild/tool/lib/loop.mjs', 'graphs/autobuild/tool/lib/bughunt.mjs', 'graphs/build/skills/build-app/driver/session.mjs', 'graphs/hunt/bench/run-bench.mjs']
  for (const file of callers) assert.doesNotMatch(readFileSync(resolve(ROOT, file), 'utf8'), /\bspawn\(/, `${file} spawns a child itself`)
  const found = []
  const walk = d => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'tests', 'test-native', 'test-fixtures', 'fixtures'].includes(entry.name)) continue
      const path = join(d, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(mjs|cjs|js)$/.test(entry.name) && builder.test(readFileSync(path, 'utf8'))) found.push(relative(ROOT, path))
    }
  }
  for (const top of ['core', 'graphs', 'scripts', 'kit']) walk(join(ROOT, top))
  assert.deepEqual(found.sort(), ['core/skills/native-runtime/claude-exec.mjs'])
})

test('autobuild refuses a Claude turn or dollar cap the launcher would refuse, at load; Codex runs, which enforce none, are unaffected', async () => {
  const { resolveManagedConfig } = await load('graphs/autobuild/tool/lib/config.mjs')
  const refused = (project, env, message) => assert.throws(() => resolveManagedConfig({ project, env }), message, JSON.stringify({ project, env }))
  refused({ limits: { maxTurns: '200' } }, {}, /limits\.maxTurns must be a whole number of at least 1; got "200"/)
  refused({}, { MAX_TURNS: 'abc' }, /limits\.maxTurns must be a whole number of at least 1; got NaN/)
  refused({ limits: { reviewMaxTurns: 1.5 } }, {}, /limits\.reviewMaxTurns/)
  refused({ limits: { maxBudgetUsd: -1 } }, {}, /limits\.maxBudgetUsd must be a number above 0; got -1/)
  refused({ limits: { reviewBudgetUsd: 0 } }, {}, /limits\.reviewBudgetUsd/)
  refused({ limits: { bughuntBudgetUsd: 'a lot' } }, {}, /limits\.bughuntBudgetUsd/)
  refused({ limits: { bughuntTimeoutMinutes: 0 } }, {}, /limits\.bughuntTimeoutMinutes/)
  assert.equal(resolveManagedConfig({ project: { limits: { maxBudgetUsd: 2.5 } }, env: { MAX_TURNS: '30' } }).limits.maxTurns, 30)
  assert.equal(resolveManagedConfig({ project: { backend: 'codex', limits: { maxTurns: 'x' } }, env: {} }).backend, 'codex')
})

test('/build-app keeps a session deadline the launcher accepts: a zero or negative setting falls back to the default', async () => {
  const { settingsFromEnv } = await load('graphs/build/skills/build-app/driver/driver.mjs')
  const DEFAULT = 6 * 3_600_000
  for (const value of ['0', '-5', 'soon']) assert.equal(settingsFromEnv({ HARNESS_BUILD_SESSION_TIMEOUT_MS: value }).sessionTimeoutMs, DEFAULT, value)
  assert.equal(settingsFromEnv({ HARNESS_BUILD_SESSION_TIMEOUT_MS: '90000' }).sessionTimeoutMs, 90000)
  assert.equal(settingsFromEnv({}).sessionTimeoutMs, DEFAULT)
})
