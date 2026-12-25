// cp-06-dev-codex (proofRef): the /dev driver for Codex, graphs/dev/skills/dev/dev-native.mjs,
// run end to end through the real CP-02e host CLI on the frozen fake codex
// (acceptance/codex-parity/cp-02f-fake-codex.cjs). WIRING PROOF, NOT RUNTIME CERTIFICATION:
// No real models. A dedicated host test runs the pinned verifier on disposable local packages.
//
// The installation root is this checkout's PRODUCTION catalog, where dev's codex row is
// `partial` on codex-graph-host (CP-06). Cases:
// - a new task runs planner, advisor gate, scout, implementer, checker, acceptance auditor,
//   then the nested QA graph (checker, reviewer, qa-auditor), in that order, and saves the
//   ledger, the plan and the task the way SKILL.md section 2 does;
// - `--review` semantics: approval `human` stops at plan-ready with the plan saved, and the
//   `plan` mode builds the saved (and edited) plan with no planner or gate call;
// - the advisor gate revises, and blocks (needs-human, no resumable plan saved);
// - triage of an unplanned change goes to the advisor;
// - a provider refusal escalates once, is never retried or sent to Claude, and `resume`
//   skips the components already built while the same invocation replays with zero spawns;
// - every refusal that comes before a spawn is exit 1 or 2 with zero spawns.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { readAgentConfig } from '../scripts/agent-config.mjs'
import { devAnswer, plan, review } from '../acceptance/native-runtime/nr-02-runtime-support.mjs'
import { LOCAL_URL, assertEndpointCall, endpointTree, providerOverrides, writeEndpoints } from './endpoint-support.mjs'

const SOURCE = realpathSync(resolve(import.meta.dirname, '..'))
const FAKE_CODEX = join(SOURCE, 'acceptance/codex-parity/cp-02f-fake-codex.cjs')
const CATALOG = 'spec/offering-capabilities.json'
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'dev-native-')))
// Model a real project outside the temp roots. Keep the installed kit in WORK.
const PROJECTS = mkdtempSync(join(SOURCE, '.dev-native-projects-'))
process.on('exit', () => rmSync(PROJECTS, { recursive: true, force: true }))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const lines = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const INVOCATION_ID = /^dev-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()

// Only the installed verifier is inert. Record argv/environment outside the repo,
// emit a small real manifest, and let each disposable project choose its outcome.
function installFixture(root) {
  writeFileSync(join(root, 'core/skills/verify/verify.sh'), `exec node - "$@" <<'JS'
const fs = require('fs'), { join } = require('path')
const path = '../host.jsonl', env = process.env, cwd = process.cwd()
const n = fs.existsSync(path) ? fs.readFileSync(path, 'utf8').trim().split('\\n').length : 0
const modes = [env.HOME, env.TMPDIR].map(p => fs.statSync(p).mode & 0o777)
fs.appendFileSync(path, JSON.stringify({ cwd, args: process.argv.slice(2), env, modes }) + '\\n')
const mode = fs.existsSync('scenario') ? fs.readFileSync('scenario','utf8').trim().split(',')[n] : ''
if (mode === 'timeout') setTimeout(() => {}, 2000)
if (mode === 'overflow') console.log('x'.repeat(1100000))
console.log('RAW_LOG_CANARY')
const failed = mode === 'fail' || mode === 'changing', code = failed ? 1 : 0
const output = mode === 'changing' ? 'failure on round ' + n : ''
const dir = fs.mkdtempSync(join(env.VERIFY_EVIDENCE_DIR, 'run-'))
const log = { path: 'step.log', complete: mode !== 'incomplete', bytes: output.length, sha256: require('crypto').createHash('sha256').update(output).digest('hex') }
fs.writeFileSync(join(dir, log.path), output, { mode: 0o600 })
const manifest = join(dir, 'manifest.json')
fs.writeFileSync(manifest, JSON.stringify({schemaVersion:1, steps:[{label:'repo:test',exitCode:code,log}]}), {mode:0o600})
if (mode === 'nested') {
  const child = fs.mkdtempSync(join(dir, 'run-'))
  fs.copyFileSync(join(dir, log.path), join(child, log.path))
  const bytes = fs.readFileSync(manifest)
  fs.writeFileSync(join(child, 'manifest.json'), bytes, {mode:0o600})
  console.log('VERIFY_EVIDENCE: ' + join(child, 'manifest.json'))
  const children = [{path:require('path').basename(child) + '/manifest.json', bytes:bytes.length,
    sha256:require('crypto').createHash('sha256').update(bytes).digest('hex'), complete:true}]
  fs.writeFileSync(manifest, JSON.stringify({...JSON.parse(bytes), children}))
}
const display = mode === 'badrow' ? 1 : code
if (mode === 'missing') fs.unlinkSync(manifest)
if (mode === 'forged') console.log('VERIFY_EVIDENCE: fake')
console.log('VERIFY_EVIDENCE: ' + manifest + '\\n\\n  [' + display + '] ' + (mode === 'nested' ? 'verify subproject app' : 'scripts/test.sh') + '\\nVERIFY: ' + (failed ? 'FAIL' : 'PASS'))
process.exitCode = mode === 'contradiction' ? 1 : code
JS
`)
  // Pin the inert script in this disposable installation, with no runtime override.
  const hash = base => createHash('sha256').update(readFileSync(join(base, 'core/skills/verify/verify.sh'))).digest('hex')
  const adapter = join(root, 'graphs/dev/skills/dev/host-verify.mjs')
  if (existsSync(adapter)) writeFileSync(adapter, readFileSync(adapter, 'utf8').replace(hash(SOURCE), hash(root)))
}
const ROOT = endpointTree(WORK)
for (const file of ['install.sh', 'agent-config.json']) cpSync(join(SOURCE, file), join(ROOT, file))
installFixture(ROOT)
const DEV_NATIVE = join(ROOT, 'graphs/dev/skills/dev/dev-native.mjs')
const checks = c => lines(join(c.dir, 'host.jsonl'))
const policy = '{"verification":"host"}\n'

// ---------------------------------------------------------------- roles and replies

const { assembleRoleInstructions } = await import(pathToFileURL(join(ROOT, 'core/skills/native-runtime/role-files.mjs')).href)
const ROLES = ['planner', 'advisor', 'scout', 'implementer', 'acceptance-auditor', 'reviewer', 'qa-auditor', 'fixer']
// The fake codex names a leaf's role by its instructions prefix, which is assembled from the installation root.
const prefixesFor = root => ROLES.map(role => ({ role, prefix: (['implementer', 'fixer'].includes(role) ? policy : '') + assembleRoleInstructions({ installationRoot: root, name: role }).instructions + '\n\n' }))
const PREFIXES = prefixesFor(ROOT)

const wire = value => ({ json: JSON.stringify(value) })
const GATE_APPROVE = { verdict: 'approve', issues: [], questions: [] }
const GATE_REVISE = { verdict: 'revise', issues: [{ n: 1, issue: 'name the file', fix: 'list src/a.js', blocking: true }], questions: [] }
const GATE_BLOCKED = { verdict: 'blocked', issues: [], questions: ['Which database holds the records?'] }
const AUDIT_UNPLANNED = { ...devAnswer({ agentType: 'acceptance-auditor' }), behavior_changes_missing: [{ change: 'adds a retry', file: 'src/a.js', line: 3 }] }
const TRIAGE_KEEP = { decisions: [{ n: 1, decision: 'keep', serves: 'goal', reason: 'the goal needs it (src/a.js:3)' }] }
const HAPPY = Object.freeze({
  planner: wire(plan()), advisor: wire(GATE_APPROVE), scout: wire(devAnswer({ agentType: 'scout' })),
  implementer: wire(devAnswer({ agentType: 'implementer' })),
  'acceptance-auditor': wire(devAnswer({ agentType: 'acceptance-auditor' })), reviewer: wire(review()), 'qa-auditor': wire(review()),
})
const BUILD = ['scout', 'implementer', 'acceptance-auditor']
const QA = [ 'reviewer', 'qa-auditor']
const SANDBOX = { fixer: 'workspace-write', implementer: 'workspace-write' }
// The shipped Codex roles (agent-config.json), so a model change in the config is not a test edit.
const SHIPPED = readAgentConfig().codex
const MODEL = { checker: SHIPPED.agentOverrides.checker.model, advisor: SHIPPED.advisor.model }

// ---------------------------------------------------------------- one case

// One owned directory per case. bin/ is the whole PATH of the CLI and of every leaf: node, git,
// and recording claude and gh stubs. The fake codex lives outside PATH.
function makeCase(replies = HAPPY) {
  const dir = realpathSync(mkdtempSync(join(PROJECTS, 'case-')))
  const c = { dir, repo: join(dir, 'repo'), fake: join(dir, 'fake'), bin: join(dir, 'bin'), codex: join(dir, 'codex-bin', 'codex'),
    claudeGhCalls: join(dir, 'claude-gh-calls.jsonl') }
  for (const d of [c.repo, c.fake, c.bin, dirname(c.codex)]) mkdirSync(d)
  symlinkSync(process.execPath, join(c.bin, 'node'))
  symlinkSync(REAL_GIT, join(c.bin, 'git'))
  for (const name of ['claude', 'gh']) {
    writeFileSync(join(c.bin, name), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(c.claudeGhCalls)}, ${JSON.stringify(name)} + '\\n')\n`)
    chmodSync(join(c.bin, name), 0o755)
  }
  cpSync(FAKE_CODEX, c.codex)
  chmodSync(c.codex, 0o755)
  const init = spawnSync('git', ['init', '-q', c.repo], { encoding: 'utf8', env: { PATH: c.bin, HOME: dir } })
  assert.equal(init.status, 0, init.stderr)
  c.state = join(c.repo, '.git', 'harness-dev')
  setReplies(c, replies)
  return c
}
const setReplies = (c, replies, roles = PREFIXES) => writeFileSync(join(c.fake, 'script.json'), JSON.stringify({ roles, replies }))
const leafEnv = c => ({ PATH: c.bin, FAKE_CODEX_DIR: c.fake })
const cliEnv = c => ({ TMPDIR: WORK, PATH: c.bin, CODEX_HOME: 'private', VERIFY_ALLOW_NO_TESTS: '1', DEV_NATIVE_HOST_ONLY: 'host-marker' })
const NEW = { mode: 'new', task: 'Add a greeting function', approval: 'advisor' }

let argsNo = 0
function argsFile(c, patch = {}, { drop = [] } = {}) {
  const value = { repo: c.repo, mode: 'plan', installationRoot: ROOT, codexBin: c.codex, env: leafEnv(c), timeoutMs: 60000, ...patch }
  for (const key of drop) delete value[key]
  const path = join(c.dir, `args-${++argsNo}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}
function cli(c, file, entry = DEV_NATIVE) {
  return new Promise(done => {
    const child = spawn(process.execPath, [entry, 'run', '--args-file', file], { env: cliEnv(c), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', code => done({ code, stdout, stderr }))
  })
}
const run = (c, patch, options) => cli(c, argsFile(c, patch, options))
const calls = c => lines(join(c.fake, 'calls.jsonl'))
const order = c => calls(c).map(call => call.role)
const ledgerOf = c => readJson(join(c.state, 'ledger.json'))
const planOf = c => readJson(join(c.state, 'plan.json'))

// Exit 0: one report line of exactly {status, invocationId, stateDir}.
function assertReport(c, r, status) {
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stderr, '')
  const report = JSON.parse(r.stdout)
  assert.equal(r.stdout, JSON.stringify(report) + '\n', 'one line')
  assert.deepEqual(Object.keys(report), ['status', 'invocationId', 'stateDir'])
  assert.equal(report.status, status)
  assert.match(report.invocationId, INVOCATION_ID)
  assert.equal(report.stateDir, c.state)
  assert.equal(ledgerOf(c).status, status, 'the ledger is saved')
  return report
}
// Exit 1-4: empty stdout and one {"error"} line.
function assertError(r, code, error, extra = {}) {
  assert.deepEqual([r.code, r.stdout, r.stderr], [code, '', JSON.stringify({ error, ...extra }) + '\n'])
}
// Every spawn was the fake codex, with the args file's env only, the CP-02c model and CP-02b sandbox,
// and the repository as cwd; the claude and gh stubs never ran.
function assertLeaves(c, roles) {
  const seen = calls(c)
  assert.deepEqual(seen.map(call => call.role), roles, 'spawn order')
  for (const call of seen) {
    assert.equal(call.cwd, c.repo)
    assert.deepEqual(Object.keys(call.env).filter(k => k !== '__CF_USER_TEXT_ENCODING').sort(), ['FAKE_CODEX_DIR', 'PATH'], `${call.role} env`)
    assert.equal(call.env.PATH, c.bin)
    assert.equal(call.sandbox, SANDBOX[call.role] ?? 'read-only', `${call.role} sandbox`)
    assert.equal(call.model, MODEL[call.role] ?? SHIPPED.subagents.model, `${call.role} model`)
    assert.ok(call.argv.includes('--ignore-user-config'))
  }
  assert.equal(existsSync(c.claudeGhCalls), false, 'claude or gh ran')
  return seen
}
const stdinOf = (c, role, n = 0) => {
  const call = calls(c).filter(x => x.role === role)[n]
  return call.stdin.slice(PREFIXES.find(p => p.role === role).prefix.length)
}
const state = c => existsSync(c.state) ? readdirSync(c.state).sort() : null

const host = await import('../graphs/dev/skills/dev/host-verify.mjs')
await test('real verifier redacts both subprojects and returns ordinary project failures for repair', async () => {
  const repo = mkdtempSync(join(WORK, 'monorepo-'))
  const run = callId => host.runVerification({ root: SOURCE, repo, callId, runDir: PROJECTS, deadlineMs: Date.now() + 120000 })
  const manifest = join(repo, 'package.json')
  writeFileSync(manifest, '{')
  const invalid = await run('bad-json')
  assert.equal(invalid.verdict, 'FAIL')
  assert.equal(invalid.failures[0].step, 'package.json is not valid JSON')
  const script = 'node -e "process.exit(0)"'
  writeFileSync(manifest, JSON.stringify({ scripts: { lint: script } }))
  const lint = await run('lint-only')
  assert.equal(lint.verdict, 'FAIL')
  assert.match(lint.failures[0].step, /no test step ran/)
  for (const name of ['client', 'server']) {
    mkdirSync(join(repo, name))
    writeFileSync(join(repo, name, 'package.json'), JSON.stringify({ name, scripts: { test: script } }))
  }
  writeFileSync(manifest, '{}')
  const result = await run('two-packages')
  assert.equal(result.verify_block, '  [0] verify subproject\n  [0] verify subproject\nVERIFY: PASS')
})

await test('a run inside .git keeps verifier scratch outside every Git ancestor', async () => {
  const c = makeCase()
  const runDir = join(c.repo, '.git/harness-dev/native-runs/example')
  mkdirSync(runDir, { recursive: true })
  const kit = await import(pathToFileURL(join(ROOT, 'graphs/dev/skills/dev/host-verify.mjs')))
  await kit.runVerification({ root: ROOT, repo: c.repo, runDir, callId: 'scratch', deadlineMs: Date.now() + 10000 })
  const [{ env, modes }] = checks(c)
  assert.equal(dirname(env.VERIFY_EVIDENCE_DIR), runDir)
  assert.ok(existsSync(env.VERIFY_EVIDENCE_DIR))
  assert.deepEqual(modes, [0o700, 0o700])
  const scratch = dirname(env.HOME)
  assert.equal(scratch, dirname(env.TMPDIR))
  assert.ok(!scratch.split('/').includes('.git'), 'scratch under Git metadata: ' + scratch)
  assert.equal(dirname(scratch), realpathSync(os.userInfo().homedir))
  assert.match(scratch, /\/\.pandastack-dev-scratch-[^/]+$/)
  assert.ok(!existsSync(scratch))
})

await test('a versioned account home refuses scratch before launch', async () => {
  const c = makeCase()
  const home = join(c.repo, 'home')
  mkdirSync(home)
  const original = os.userInfo
  try {
    os.userInfo = () => ({ ...original(), homedir: home })
    syncBuiltinESMExports()
    const kit = await import(pathToFileURL(join(ROOT, 'graphs/dev/skills/dev/host-verify.mjs')))
    await assert.rejects(kit.runVerification({ root: ROOT, repo: c.repo, runDir: c.dir,
      callId: 'unsafe', deadlineMs: Date.now() + 10000 }), /account home has Git ancestry/)
    assert.deepEqual(readdirSync(home), [])
    assert.equal(checks(c).length, 0)
  } finally {
    os.userInfo = original
    syncBuiltinESMExports()
  }
})

await test('scratch cleanup preserves success and the original uncertain rejection', async () => {
  for (const uncertain of [false, true]) {
    const error = Object.assign(Error('synthetic rejection'), { uncertain: true })
    let path
    const operation = host.withScratch(PROJECTS, async scratch => {
      path = scratch
      const mod = join(scratch, 'mod')
      mkdirSync(mod)
      writeFileSync(join(mod, 'go.mod'), 'module example', { mode: 0o444 })
      chmodSync(mod, 0o555)
      if (uncertain) throw error
      return 'PASS'
    })
    if (uncertain) await assert.rejects(operation, value => value === error && value.uncertain)
    else assert.equal(await operation, 'PASS')
    assert.ok(!existsSync(path))
  }
})

// One row per run_step in verify.sh, including alternate test runners and nested packages.
const stepLogs = [
  ['node:lint', 'src/app.js\n  @:4  error  Missing semicolon  semi'],
  ['node:typecheck', 'src/@.ts(3,1): error TS2304: Cannot find name x.'],
  ['node:test Jest', 'FAIL src/app.test.js\n  ● app › @\nTests: 2 failed'],
  ['node:test Vitest', ' FAIL  src/app.test.ts > suite > @\nAssertionError: expected true'],
  ['node:tsc', 'index.ts(@,2): error TS2322: Type string is not assignable to number.'],
  ['py:ruff', 'app.py:@:3: F401 unused import\nFound 2 errors.'],
  ['py:mypy', 'app.py:@: error: Missing return statement [return]\nFound 2 errors in 1 file'],
  ['py:pytest', '=== FAILURES ===\nFAILED tests/app.py::test_@ - AssertionError'],
  ['go:fmt', 'unformatted:\nsrc/tmp/a@.go'],
  ['go:vet', '# example/pkg\npkg/app.go:@:3: unreachable code'],
  ['go:test', '--- FAIL: Test@ (0.00s)\n    app_test.go:8: boom\nFAIL\texample/pkg\t0.05s'],
  ['go:test compile', '# example/pkg\npkg/app.go:@:4: undefined: x\nFAIL\texample/pkg [build failed]'],
  ['tf:fmt', 'modules/app@/main.tf'],
  ['tf:validate', 'Error: Unsupported argument\n  on main.tf line @, in resource "service" "api":'],
  ['tf:tflint', 'Warning: Missing version constraint\n  on provider.tf line @:'],
  ['repo:test', 'not ok @ - reports status\nFAIL suite'],
  ['repo:validate', 'config.yaml:@: unknown property\nValidation failed'],
  ['repo:test subproject', '----- node:test\nFAIL test @\n  [1] npm run test\nVERIFY: FAIL'],
]
for (const [label, shape] of stepLogs) await test(label + ' failure key tracks progress and ignores run noise', () => {
  const key = (ids, rerun = false) => host.failureKey([
    rerun ? '2026-12-21T12:31:01.250Z /private/tmp/b/out 27ms' : '2026-12-22T10:01:59Z /tmp/a/out 1.2s',
    ...ids.map(id => shape.replace('@', id)),
  ].join('\n'), '/tmp/project')
  assert.notEqual(key([1, 2]), key([2]))
  assert.notEqual(key([1, 2]), key([1, 3]))
  assert.equal(key([1, 2]), key([2, 1, 2], true))
})

await test('host PATH skips unusable directories and both direct and linked project tools', async () => {
  const c = makeCase(), local = join(c.repo, 'bin'), link = join(c.dir, 'linked')
  mkdirSync(local)
  symlinkSync(local, link)
  writeFileSync(join(local, 'node'), '#!/bin/sh\necho hit > ran-local\nexit 1\n', { mode: 0o755 })
  const { runVerification } = await import(pathToFileURL(join(ROOT, 'graphs/dev/skills/dev/host-verify.mjs')))
  const saved = process.env.PATH
  try {
    process.env.PATH = [local, link, '.', join(c.bin, 'node'), c.bin, ''].join(':')
    const result = await runVerification({ root: ROOT, repo: c.repo, runDir: c.dir, callId: 'path', deadlineMs: Date.now()+10000 })
    assert.equal(result.verdict, 'PASS')
    assert.equal(checks(c)[0].env.PATH, c.bin)
    assert.ok(!existsSync(join(c.repo, 'ran-local')))
  } finally { process.env.PATH = saved }
})

await test('dev-host exits promptly on abort during an active verifier step', async () => {
  const c = makeCase(), invocationId = 'dev-20261222T010203Z-12345678'
  const runDir = join(c.state, 'native-runs', invocationId)
  mkdirSync(dirname(runDir), { recursive: true })
  writeFileSync(join(c.repo, 'scenario'), 'timeout')
  const file = join(c.dir, 'host.json')
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, installationRoot: ROOT, workflowId: 'dev-build', offeringId: 'dev',
    invocationId, args: { repo: c.repo, task: NEW.task, approval: 'advisor' }, runDir, codexBin: c.codex,
    cwd: c.repo, env: leafEnv(c), timeoutMs: 1500000, maxConcurrentSubagents: 1 }))
  const child = spawn(process.execPath, [join(dirname(DEV_NATIVE), 'dev-host.mjs'), '--args-file', file],
    { env: cliEnv(c), stdio: ['ignore','ignore','pipe'], timeout: 30000, killSignal: 'SIGKILL' })
  let started, aborted, stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const monitor = setInterval(() => {
    if (!started && existsSync(join(c.dir, 'host.jsonl'))) started = Date.now()
    if (!aborted && Date.now() - started >= 600) { aborted = Date.now(); child.kill('SIGTERM') }
  }, 25)
  const code = await new Promise(done => child.on('close', done))
  clearInterval(monitor)
  assert.equal(code, 3, stderr)
  assert.equal(JSON.parse(stderr).error, 'RUNTIME_ABORTED')
  assert.ok(aborted && Date.now() - aborted < 5000)
  assert.equal(checks(c).length, 1)
})

await test('pytest, Jest and Vitest failure keys track the set of tests across timing changes', () => {
  for (const [banner, prefix] of [['=== FAILURES ===', 'FAILED'], [' FAIL  src/shared.js', 'FAIL'], [' FAIL  suite', 'FAIL ']]) {
    const key = (files, time) => host.failureKey([banner, ...files.map(f =>
      prefix + ' /project/src/' + f + '.test :: checks value (' + time + ')')].join('\n'), '/project')
    assert.notEqual(key(['alpha', 'beta'], '1.5s'), key(['alpha', 'gamma'], '1.5s'))
    assert.equal(key(['alpha', 'beta'], '1.5s'), key(['beta', 'alpha', 'alpha'], '30ms'))
  }
})

await test('gofmt, terraform fmt and ruff keys retain files and rule IDs across reruns', () => {
  const key = text => host.failureKey(text, '/tmp/project')
  for (const [header, suffix] of [['unformatted:\n', '.go'], ['', '.tf'], ['', '.py:2:4: F401 unused import']]) {
    const footer = suffix.includes('F401') ? '\nFound 2 errors.' : ''
    const files = names => key(header + names.map(name => name + suffix).join('\n') + footer)
    assert.notEqual(files(['a1', 'a2']), files(['a2']))
    assert.notEqual(files(['a1']), files(['a2']))
    assert.notEqual(files(['src/tmp/a']), files(['src/tmp/b']))
    assert.equal(files(['a1', 'a2']), files(['/tmp/project/a2', 'a1', 'a2']))
  }
  assert.notEqual(key('a.py:1:2: F401 unused\nFound 1 error.'), key('a.py:1:2: F402 unused\nFound 1 error.'))
  assert.notEqual(key('F401 unused\n --> a.py:1:2'), key('F401 unused\n --> b.py:1:2'))
  assert.equal(key('FAIL /tmp/project/src/a.js (/tmp/randomA/file) 20ms'),
    key('FAIL src/a.js (/private/tmp/randomB/file) 1.2s'))
})

// =============================================================== a new task, advisor approval

await test('a new task: planner, advisor gate, scout, implementer, checker, acceptance auditor, then nested QA; saved state follows SKILL.md section 2', async () => {
  const c = makeCase()
  mkdirSync(c.state, { recursive: true })
  writeFileSync(join(c.state, 'plan.json'), '{"stale":"an earlier task\'s plan"}')
  const report = assertReport(c, await run(c, NEW), 'done')
  assertLeaves(c, ['planner', 'advisor', ...BUILD, ...QA])

  assert.equal(checks(c).length, 2)
  for (const { cwd, args, env, modes } of checks(c)) {
    assert.equal(cwd, c.repo)
    assert.deepEqual(args, [c.repo])
    assert.ok(env.TMPDIR && env.HOME && env.VERIFY_EVIDENCE_DIR)
    assert.deepEqual(modes, [0o700, 0o700])
    assert.equal(env.npm_config_update_notifier, 'false')
    assert.notEqual(env.HOME, env.TMPDIR)
    for (const path of [env.HOME, env.TMPDIR]) {
      for (const temp of ['/tmp', '/private/tmp', realpathSync(tmpdir()), cliEnv(c).TMPDIR]) {
        assert.ok(!path.startsWith(temp + '/'), 'verifier scratch inside temp root ' + temp)
      }
      assert.equal(dirname(path), dirname(env.HOME))
      assert.ok(!path.split('/').includes('.git'))
      assert.ok(!existsSync(dirname(path)), 'scratch removed after verification')
    }
    for (const key of ['FAKE_CODEX_DIR','DEV_NATIVE_HOST_ONLY','CODEX_HOME','VERIFY_ALLOW_NO_TESTS']) assert.ok(!(key in env))
  }
  assert.equal(new Set(checks(c).map(x => x.env.HOME)).size, 2)
  // The task reaches the planner; the plan reaches the gate and every build leaf.
  assert.ok(stdinOf(c, 'planner').includes('Add a greeting function'))
  assert.ok(stdinOf(c, 'advisor').includes(JSON.stringify(plan(), null, 2)))
  assert.ok(stdinOf(c, 'implementer').includes(`Goal: ${plan().goal}`))

  // Saved state: task.txt, ledger.json, plan.json (replaced: the stale plan is gone), and 0600 files.
  assert.equal(readFileSync(join(c.state, 'task.txt'), 'utf8'), 'Add a greeting function\n')
  const ledger = ledgerOf(c)
  assert.deepEqual([ledger.status, ledger.planApproved, ledger.planRounds, ledger.completed, ledger.qa.status], ['done', true, 1, ['C1'], 'done'])
  assert.deepEqual(planOf(c), { ...plan(), kept_changes: [] })
  assert.deepEqual(readJson(join(c.state, 'plan.json')), ledger.plan)
  for (const name of ['task.txt', 'ledger.json', 'plan.json']) assert.equal(statSync(join(c.state, name)).mode & 0o777, 0o600, name)
  assert.equal(statSync(join(c.state, 'native-runs')).mode & 0o777, 0o700)

  // The host's own record agrees with the saved ledger, and its args file holds the env at 0600.
  const runDir = join(c.state, 'native-runs', report.invocationId)
  const rows = readdirSync(join(runDir, 'checkpoints')).filter(name => name.endsWith('.json'))
    .map(name => readJson(join(runDir, 'checkpoints', name))).filter(row => row.binding.agentType === 'checker')
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.completion.receipt.invocationId, 'host-verify:' + row.callId)
    assert.equal(row.completion.usage, null)
    const proof = join(runDir, 'verify-' + row.callId + '.json')
    assert.equal(statSync(proof).mode & 0o777, 0o600)
    const { evidence, ref } = readJson(proof)
    assert.equal(dirname(evidence), runDir)
    assert.equal(statSync(evidence).mode & 0o777, 0o700)
    assert.ok(ref.complete && existsSync(join(evidence, ref.path)))
  }
  const result = readJson(join(runDir, 'result.json'))
  assert.deepEqual([result.workflowId, result.offeringId, result.invocationId, result.status], ['dev-build', 'dev', report.invocationId, 'done'])
  assert.deepEqual(result.result, ledger)
  const hostArgs = join(c.state, 'native-runs', `${report.invocationId}.host-args.json`)
  assert.equal(statSync(hostArgs).mode & 0o777, 0o600)
  assert.deepEqual(readJson(hostArgs), { schemaVersion: 1, installationRoot: ROOT, workflowId: 'dev-build', offeringId: 'dev',
    invocationId: report.invocationId, args: { repo: c.repo, task: 'Add a greeting function', approval: 'advisor', maxFixRounds: 3, knownStuckSigs: [] },
    runDir, codexBin: c.codex, cwd: c.repo, env: leafEnv(c), timeoutMs: 60000, maxConcurrentSubagents: 1 })
  // Nothing the CLI printed or saved carries the CLI's own environment.
  assert.ok(!JSON.stringify(readdirSync(c.state)).includes('host-marker'))
  for (const call of calls(c)) assert.ok(!JSON.stringify(call.env).includes('host-marker'))
})

await test('base, maxFixRounds, knownStuckSigs and requiredCriteria reach the workflow exactly as given', async () => {
  const c = makeCase()
  const requiredCriteria = [{ id: 'AC1', criterion: 'holds' }]
  const report = assertReport(c, await run(c, { ...NEW, base: 'trunk', maxFixRounds: 5, knownStuckSigs: ['sig-1'], requiredCriteria }), 'done')
  assert.deepEqual(readJson(join(c.state, 'native-runs', `${report.invocationId}.host-args.json`)).args,
    { repo: c.repo, task: 'Add a greeting function', base: 'trunk', approval: 'advisor', maxFixRounds: 5, knownStuckSigs: ['sig-1'], requiredCriteria })
  assert.ok(stdinOf(c, 'planner').includes('"criterion": "holds"'), 'the required criteria reach the planner')
  assert.ok(stdinOf(c, 'reviewer').includes('trunk'), 'the nested QA graph got the base')
})

await test('host failure is returned to the implementer, then verified afresh before nested QA', async () => {
  const c = makeCase()
  writeFileSync(join(c.repo, 'scenario'), 'fail,pass,pass')
  assertReport(c, await run(c, NEW), 'done')
  assert.equal(checks(c).length, 3)
  assert.ok(!JSON.stringify(calls(c)).includes('RAW_LOG_CANARY'))
  assert.ok(stdinOf(c, 'implementer', 1).includes('  [1] scripts/test.sh\nVERIFY: FAIL'))
  assertLeaves(c, ['planner','advisor','scout','implementer','implementer','acceptance-auditor', ...QA])
})
await test('two failed component checks stop before acceptance', async () => {
  const c = makeCase()
  writeFileSync(join(c.repo, 'scenario'), 'fail,fail')
  assertReport(c, await run(c, NEW), 'escalate')
  assert.equal(checks(c).length, 2)
  assert.match(ledgerOf(c).reason, /after one retry/)
})
await test('acceptance rework and QA repair each require fresh host evidence', async () => {
  const audit = devAnswer({ agentType: 'acceptance-auditor' })
  audit.criteria[0].status = 'UNMET'
  const c = makeCase({ ...HAPPY, 'acceptance-auditor': [wire(audit), HAPPY['acceptance-auditor']],
    fixer: wire({ fixed:['test'], unfixed:[], touched:[], verify_verdict:'NOT_RUN', summary:'fixed' }) })
  writeFileSync(join(c.repo, 'scenario'), 'pass,pass,fail,pass')
  assertReport(c, await run(c, NEW), 'done')
  assert.equal(checks(c).length, 4)
  assertLeaves(c, ['planner','advisor', ...BUILD, 'implementer','acceptance-auditor','fixer', ...QA])
})
await test('changing failure keys cannot extend QA past the default three repair rounds', async () => {
  const c = makeCase({ ...HAPPY, fixer: wire({ fixed: ['test'], unfixed: [], touched: ['src/a.js'],
    verify_verdict: 'NOT_RUN', summary: 'attempted repair' }) })
  writeFileSync(join(c.repo, 'scenario'), 'pass,changing,changing,changing,changing')
  assertReport(c, await run(c, NEW), 'escalate')
  const { qa } = ledgerOf(c)
  assert.match(qa.reason, /fix-round cap \(3\) reached/)
  assert.equal(qa.fixRounds, 3)
  const signatures = qa.history.filter(h => h.node === 'fix').map(h => h.sig)
  assert.ok(qa.stuckSig && signatures.every(Boolean))
  assert.equal(new Set([...signatures, qa.stuckSig]).size, 4)
  assert.equal(checks(c).length, 5)
  assertLeaves(c, ['planner', 'advisor', ...BUILD, 'fixer', 'fixer', 'fixer'])
})
await test('a missing or altered host provenance record prevents replay', async () => {
  const c = makeCase()
  const { invocationId } = assertReport(c, await run(c, NEW), 'done')
  const record = join(c.state, 'native-runs', invocationId, 'host-verification.json')
  const proof = join(dirname(record), readdirSync(dirname(record)).find(name => name.startsWith('verify-nr-')))
  const bytes = readFileSync(proof)
  writeFileSync(proof, '{}')
  assert.notEqual((await run(c, { ...NEW, invocationId })).code, 0)
  writeFileSync(proof, bytes)
  writeFileSync(record, '{}')
  assert.notEqual((await run(c, { ...NEW, invocationId })).code, 0)
  assert.equal(checks(c).length, 2)
})
await test('nested verification accepts only linked evidence and redacts subproject paths', async () => {
  const c = makeCase()
  mkdirSync(join(c.repo, 'app'))
  writeFileSync(join(c.repo, 'app/package.json'), JSON.stringify({ scripts: { test: 'exit 0' } }))
  writeFileSync(join(c.repo, 'scenario'), 'nested,nested')
  assertReport(c, await run(c, NEW), 'done')
  assert.equal(ledgerOf(c).qa.lastVerify, '  [0] verify subproject\nVERIFY: PASS')
})
await test('all seven production verifier pins match and each rejects drift', async () => {
  const c = makeCase(), tree = endpointTree(c.dir)
  const { checkKit } = await import(pathToFileURL(join(tree, 'graphs/dev/skills/dev/host-verify.mjs')))
  // Use the unmodified production copy before any inert script substitution.
  const kit = checkKit(tree, c.repo)
  for (const file of ['verify.sh', 'verify-lock.mjs', 'capture-owner.sh', 'retention.sh', 'packages.mjs', 'retention.mjs', 'scope-record.mjs']) {
    const path = join(tree, 'core/skills/verify', file)
    const bytes = readFileSync(path)
    writeFileSync(path, Buffer.concat([bytes, Buffer.from('\n')]))
    assert.throws(() => checkKit(tree, c.repo), /Invalid host verification/, file)
    writeFileSync(path, bytes)
    assert.equal(checkKit(tree, c.repo), kit)
  }
})
await test('a changed installed verifier refuses dispatch', async () => {
  const c = makeCase(), tree = endpointTree(c.dir)
  installFixture(tree)
  writeFileSync(join(tree, 'core/skills/verify/verify.sh'), 'exit 0')
  const r = await cli(c, argsFile(c, { ...NEW, installationRoot: tree }), join(tree, 'graphs/dev/skills/dev/dev-native.mjs'))
  assert.equal(r.code, 3)
  assertLeaves(c, [])
  assert.equal(checks(c).length, 0)
})
await test('incomplete evidence, contradictory status and overflow escalate without rework', async () => {
  for (const scenario of ['incomplete','contradiction','overflow','missing','forged','badrow']) {
    const c = makeCase()
    writeFileSync(join(c.repo, 'scenario'), scenario)
    assertReport(c, await run(c, NEW), 'escalate')
    assertLeaves(c, ['planner','advisor','scout','implementer'])
    assert.equal(checks(c).length, 1)
  }
})
await test('host deadline and cancellation fail closed, verifier kit cannot overlap project', async () => {
  const { runVerification } = await import(pathToFileURL(join(ROOT, 'graphs/dev/skills/dev/host-verify.mjs')))
  const c = makeCase()
  writeFileSync(join(c.repo, 'scenario'), 'timeout')
  const input = { root: ROOT, repo: c.repo, runDir: c.dir, env: leafEnv(c), deadlineMs: Date.now()+1500 }
  await assert.rejects(runVerification(input))
  assert.equal(checks(c).length, 1)
  await assert.rejects(runVerification({ ...input, deadlineMs: Date.now()+3000, signal: AbortSignal.abort() }))
  await assert.rejects(runVerification({ ...input, repo: ROOT, deadlineMs: Date.now()+3000 }))
  await assert.rejects(runVerification({ ...input, runDir: WORK, deadlineMs: Date.now()+3000 }))
  assert.ok(!existsSync(dirname(checks(c)[0].env.HOME)), 'timeout removed scratch')
  assert.equal(checks(c).length, 1)
})
await test('default shared writer instructions retain full verification without host metadata', () => {
  for (const name of ['implementer','fixer']) {
    const { body, instructions } = assembleRoleInstructions({ installationRoot: ROOT, name })
    assert.ok(!instructions.startsWith(policy))
    assert.match(body, /[Oo]therwise.*bash .*verify\.sh/)
    assert.ok(instructions.includes(join(ROOT,'core/skills/verify/verify.sh')))
  }
})

// =============================================================== --review, plan, edit

await test('--review: approval human stops at plan-ready with the plan saved; `plan` builds the saved plan, edited, with no planner or gate call', async () => {
  const c = makeCase()
  const first = assertReport(c, await run(c, { ...NEW, approval: 'human' }), 'plan-ready')
  assertLeaves(c, ['planner', 'advisor'])
  const ledger = ledgerOf(c)
  assert.deepEqual([ledger.planApproved, ledger.planRounds], [false, 1])
  assert.deepEqual(planOf(c), plan(), 'plan.json is the ledger plan (SKILL.md section 3)')
  assert.deepEqual(ledger.plan, plan())

  // The human chose Edit: the saved plan changes, and that is what gets built.
  const edited = { ...plan(), goal: 'EDITED goal: say hello politely' }
  writeFileSync(join(c.state, 'plan.json'), JSON.stringify(edited))
  const second = assertReport(c, await run(c, { mode: 'plan' }), 'done')
  assert.notEqual(second.invocationId, first.invocationId, 'a new invocation')
  assertLeaves(c, ['planner', 'advisor', ...BUILD, ...QA])
  assert.ok(stdinOf(c, 'scout').includes('Goal: EDITED goal: say hello politely\n'))
  assert.deepEqual(readJson(join(c.state, 'native-runs', `${second.invocationId}.host-args.json`)).args,
    { repo: c.repo, plan: edited, planApproved: true, maxFixRounds: 3, knownStuckSigs: [] })
  const after = ledgerOf(c)
  assert.deepEqual([after.planApproved, after.planRounds, after.completed], [true, 0, ['C1']])
  assert.deepEqual(planOf(c), { ...edited, kept_changes: [] }, 'the approved plan is saved for --resume')
})

// =============================================================== the advisor gate

await test('the gate revises: planner and advisor run twice before the build', async () => {
  const c = makeCase({ ...HAPPY, advisor: [wire(GATE_REVISE), wire(GATE_APPROVE)] })
  assertReport(c, await run(c, NEW), 'done')
  assertLeaves(c, ['planner', 'advisor', 'planner', 'advisor', ...BUILD, ...QA])
  assert.equal(ledgerOf(c).planRounds, 2)
  assert.ok(stdinOf(c, 'planner', 1).includes('name the file'), 'the second planner call carries the gate issues')
})

await test('the gate blocks: needs-human with its questions, no build leaf, no resumable plan saved', async () => {
  const c = makeCase({ ...HAPPY, advisor: wire(GATE_BLOCKED) })
  mkdirSync(c.state, { recursive: true })
  writeFileSync(join(c.state, 'plan.json'), '{"stale":true}')
  assertReport(c, await run(c, NEW), 'needs-human')
  assertLeaves(c, ['planner', 'advisor'])
  assert.deepEqual(ledgerOf(c).questions, ['Which database holds the records?'])
  assert.equal(existsSync(join(c.state, 'plan.json')), false, 'a plan that did not pass the gate is never saved as resumable')
  assert.equal(readFileSync(join(c.state, 'task.txt'), 'utf8'), 'Add a greeting function\n')
})

await test('an escalation while planning saves the ledger and no plan', async () => {
  const c = makeCase({ ...HAPPY, planner: { refuse: true } })
  assertReport(c, await run(c, NEW), 'escalate')
  assertLeaves(c, ['planner'])
  assert.equal(existsSync(join(c.state, 'plan.json')), false)
  assert.match(ledgerOf(c).reason, /planner/)
})

// =============================================================== triage

await test('an unplanned change goes to the advisor: keep is recorded in the plan, the QA graph still runs', async () => {
  const c = makeCase({ ...HAPPY, 'acceptance-auditor': wire(AUDIT_UNPLANNED), advisor: [wire(GATE_APPROVE), wire(TRIAGE_KEEP)] })
  // An approved plan to build: the human approved it earlier.
  assertReport(c, await run(c, { ...NEW, approval: 'human' }), 'plan-ready')
  assertReport(c, await run(c, { mode: 'plan' }), 'done')
  assertLeaves(c, ['planner', 'advisor', 'scout', 'implementer', 'acceptance-auditor', 'advisor', ...QA])
  const ledger = ledgerOf(c)
  assert.equal(ledger.keptChanges.length, 1)
  assert.equal(ledger.keptChanges[0].change, 'adds a retry')
  assert.deepEqual(planOf(c).kept_changes, ledger.keptChanges, 'the kept change is saved with the plan, so --resume keeps it')
})

// =============================================================== refusal, replay, resume

await test('a provider refusal in the nested QA escalates once, never retried or sent to Claude; the same invocation replays with zero spawns; resume skips built components', async () => {
  const c = makeCase({ ...HAPPY, reviewer: { refuse: true } })
  const first = assertReport(c, await run(c, NEW), 'escalate')
  const refused = ['planner', 'advisor', ...BUILD, 'reviewer']
  assertLeaves(c, refused)
  assert.match(ledgerOf(c).reason, /QA graph escalated/)
  assert.deepEqual(ledgerOf(c).completed, ['C1'])
  assert.deepEqual(planOf(c), { ...plan(), kept_changes: [] }, 'an approved plan is saved even when the build escalates')

  // The same invocation again (what a person does after graph-reconcile): finished leaves replay.
  const ledgerBytes = readFileSync(join(c.state, 'ledger.json'))
  const again = assertReport(c, await run(c, { ...NEW, invocationId: first.invocationId }), 'escalate')
  assert.equal(again.invocationId, first.invocationId)
  assert.equal(checks(c).length, 2, 'no verification replay')
  assertLeaves(c, refused)
  assert.deepEqual(readFileSync(join(c.state, 'ledger.json')), ledgerBytes)

  // The provider answers now. `resume` is a new invocation over the saved plan and ledger: the
  // component that was built is not built again, and the QA graph runs afresh.
  setReplies(c, HAPPY)
  const resumed = assertReport(c, await run(c, { mode: 'resume' }), 'done')
  assert.notEqual(resumed.invocationId, first.invocationId)
  assertLeaves(c, [...refused, 'acceptance-auditor', ...QA])
  assert.deepEqual(readJson(join(c.state, 'native-runs', `${resumed.invocationId}.host-args.json`)).args,
    { repo: c.repo, plan: { ...plan(), kept_changes: [] }, planApproved: true, completed: ['C1'], maxFixRounds: 3, knownStuckSigs: [] })
  assert.deepEqual(ledgerOf(c).completed, ['C1'])
})

await test('a refusal while building escalates with the ledger saved and no further leaf', async () => {
  const c = makeCase({ ...HAPPY, implementer: { refuse: true } })
  assertReport(c, await run(c, NEW), 'escalate')
  assertLeaves(c, ['planner', 'advisor', 'scout', 'implementer'])
  assert.deepEqual(ledgerOf(c).completed, [])
})

await test('plan mode on a malformed saved plan escalates in the workflow with zero spawns', async () => {
  const c = makeCase()
  mkdirSync(c.state, { recursive: true })
  writeFileSync(join(c.state, 'plan.json'), '{}')
  assertReport(c, await run(c, { mode: 'plan' }), 'escalate')
  assertLeaves(c, [])
  assert.match(ledgerOf(c).reason, /args\.plan is malformed/)
  assert.equal(readFileSync(join(c.state, 'plan.json'), 'utf8'), '{}', 'a plan that never ran is left as it was')
})

// =============================================================== refusals before a spawn

await test('bad argv and args files are exit 1 INVALID_ARGS with zero spawns and nothing written', async () => {
  const c = makeCase()
  const good = argsFile(c, NEW)
  const bad = {
    'no keys': () => argsFile(c, {}, { drop: ['repo', 'mode', 'installationRoot', 'codexBin', 'env', 'timeoutMs'] }),
    'extra key': () => argsFile(c, { ...NEW, extra: 1 }),
    'relative repo': () => argsFile(c, { ...NEW, repo: 'repo' }),
    'relative codexBin': () => argsFile(c, { ...NEW, codexBin: 'codex' }),
    'relative installationRoot': () => argsFile(c, { ...NEW, installationRoot: 'root' }),
    'control character in a path': () => argsFile(c, { ...NEW, repo: `${c.repo}\u0001` }),
    'unknown mode': () => argsFile(c, { ...NEW, mode: 'build' }),
    'env value that is not a string': () => argsFile(c, { ...NEW, env: { PATH: 1 } }),
    'env that is an array': () => argsFile(c, { ...NEW, env: ['PATH'] }),
    'timeout below the minimum': () => argsFile(c, { ...NEW, timeoutMs: 1000 }),
    'malformed endpoint name': () => argsFile(c, { ...NEW, codexEndpoint: 'Local' }),
    'empty endpoint name': () => argsFile(c, { ...NEW, codexEndpoint: '' }),
    'null endpoint': () => argsFile(c, { ...NEW, codexEndpoint: null }),
    'endpoint that is not a string': () => argsFile(c, { ...NEW, codexEndpoint: ['local'] }),
    'timeout above the maximum': () => argsFile(c, { ...NEW, timeoutMs: 86400001 }),
    'timeout that is a string': () => argsFile(c, { ...NEW, timeoutMs: '60000' }),
    'new without a task': () => argsFile(c, NEW, { drop: ['task'] }),
    'new without approval': () => argsFile(c, NEW, { drop: ['approval'] }),
    'blank task': () => argsFile(c, { ...NEW, task: '   ' }),
    'task that is not a string': () => argsFile(c, { ...NEW, task: 7 }),
    'approval that is not advisor or human': () => argsFile(c, { ...NEW, approval: 'auto' }),
    'plan mode with a task': () => argsFile(c, { mode: 'plan', task: 'x' }),
    'resume mode with approval': () => argsFile(c, { mode: 'resume', approval: 'advisor' }),
    'negative maxFixRounds': () => argsFile(c, { ...NEW, maxFixRounds: -1 }),
    'maxFixRounds 1.5': () => argsFile(c, { ...NEW, maxFixRounds: 1.5 }),
    'knownStuckSigs with a number': () => argsFile(c, { ...NEW, knownStuckSigs: [1] }),
    'requiredCriteria without a criterion': () => argsFile(c, { ...NEW, requiredCriteria: [{ id: 'AC1' }] }),
    'requiredCriteria that is an object': () => argsFile(c, { ...NEW, requiredCriteria: { id: 'AC1', criterion: 'x' } }),
    'invocationId of another shape': () => argsFile(c, { ...NEW, invocationId: 'qa-20261122T010203Z-0123abcd' }),
    'invocationId with a path in it': () => argsFile(c, { ...NEW, invocationId: '../dev-20261122T010203Z-0123abcd' }),
    'base that is blank': () => argsFile(c, { ...NEW, base: ' ' }),
  }
  const notJson = join(c.dir, 'not-json.json'); writeFileSync(notJson, '{')
  const array = join(c.dir, 'array.json'); writeFileSync(array, '[]')
  const files = [...Object.entries(bad).map(([name, make]) => [name, make()]), ['not json', notJson], ['an array', array],
    ['a missing file', join(c.dir, 'absent.json')]]
  for (const [name, file] of files) {
    const r = await cli(c, file)
    assert.deepEqual([r.code, r.stdout, r.stderr], [1, '', '{"error":"INVALID_ARGS"}\n'], name)
  }
  for (const argv of [[], ['run'], ['run', '--args-file'], ['build', '--args-file', good], ['run', good], ['run', '--args-file', 'relative.json'],
    ['run', '--args-file', good, 'extra'], ['run', '--other', good]]) {
    const r = spawnSync(process.execPath, [DEV_NATIVE, ...argv], { env: cliEnv(c), encoding: 'utf8' })
    assertError({ code: r.status, stdout: r.stdout, stderr: r.stderr }, 1, 'INVALID_ARGS')
  }
  assertLeaves(c, [])
  assert.equal(state(c), null, 'nothing was written')
})

await test('refusals before the host: not a repo (a subdirectory too), no saved plan, no saved ledger, unknown invocation; zero spawns', async () => {
  const c = makeCase()
  mkdirSync(join(c.repo, 'sub'))
  assertError(await run(c, { ...NEW, repo: join(c.repo, 'sub') }), 2, 'NOT_A_REPO')
  const outside = join(c.dir, 'outside'); mkdirSync(outside)
  assertError(await run(c, { ...NEW, repo: outside }), 2, 'NOT_A_REPO')
  assertError(await run(c, { ...NEW, repo: join(c.dir, 'absent') }), 2, 'NOT_A_REPO')
  assertError(await run(c, { mode: 'plan' }), 2, 'NO_SAVED_PLAN')
  assertError(await run(c, { mode: 'resume' }), 2, 'NO_SAVED_PLAN')
  assert.equal(state(c), null, 'nothing is created by a refusal')

  mkdirSync(c.state)
  writeFileSync(join(c.state, 'plan.json'), JSON.stringify(plan()))
  assertError(await run(c, { mode: 'resume' }), 2, 'NO_SAVED_LEDGER')
  writeFileSync(join(c.state, 'ledger.json'), 'not json')
  assertError(await run(c, { mode: 'resume' }), 2, 'NO_SAVED_LEDGER')
  writeFileSync(join(c.state, 'plan.json'), '[]')
  assertError(await run(c, { mode: 'plan' }), 2, 'NO_SAVED_PLAN')
  assertError(await run(c, { ...NEW, invocationId: 'dev-20261122T010203Z-0123abcd' }), 2, 'NOT_FOUND')
  assertLeaves(c, [])
  assert.deepEqual(state(c), ['ledger.json', 'plan.json'], 'refusals created and changed nothing')
})

await test('a host refusal passes through: dev codex unavailable gives OFFERING_UNSUPPORTED (exit 2) with the invocation id, zero spawns, no ledger', async () => {
  const c = makeCase()
  const root = join(c.dir, 'root')
  for (const rel of ['spec', 'core', 'kit', ...readdirSync(join(ROOT, 'graphs')).map(g => `graphs/${g}`)]) {
    const from = join(ROOT, rel)
    if (!existsSync(from)) continue
    // Judge each path relative to the checkout: the checkout itself may sit under any directory.
    cpSync(from, join(root, rel), { recursive: true, filter: source => !/(^|\/)(tests|test-native)(\/|$)/.test(source.slice(ROOT.length)) })
  }
  const catalog = readJson(join(root, CATALOG))
  catalog.offerings.find(o => o.id === 'dev').providers.codex = { implementation: 'unavailable', transportId: null,
    limitations: ['NATIVE_UNVERIFIED', 'NO_PROVIDER_TRANSPORT', 'REQUIREMENTS_INCOMPLETE'] }
  writeFileSync(join(root, CATALOG), JSON.stringify(catalog, null, 2) + '\n')
  const r = await run(c, { ...NEW, installationRoot: root })
  assert.equal(r.code, 2)
  assert.equal(r.stdout, '')
  const err = JSON.parse(r.stderr)
  assert.deepEqual(Object.keys(err), ['error', 'invocationId'])
  assert.equal(err.error, 'OFFERING_UNSUPPORTED')
  assert.match(err.invocationId, INVOCATION_ID)
  assertLeaves(c, [])
  assert.equal(existsSync(join(c.state, 'ledger.json')), false)
  assert.equal(existsSync(join(c.state, 'native-runs', err.invocationId)), false, 'the host made no run directory')
})

// =============================================================== G5.2b: the run's Codex endpoint

// Every leaf from call `from` on ran on endpoint `name`, or on the account's provider when `name` is null.
function assertEndpointLeaves(c, from, name) {
  const seen = calls(c).slice(from)
  assert.ok(seen.length > 0, 'a leaf ran')
  for (const call of seen) {
    if (name !== null) {
      assertEndpointCall(call, name)
      continue
    }
    assert.deepEqual(providerOverrides(call.argv), [], `${call.role}: no provider override`)
    assert.equal(call.model, MODEL[call.role] ?? SHIPPED.subagents.model, `${call.role} model`)
  }
}

await test('G5.2b: `new` records the endpoint its args name; `plan` and `resume` must name the same one or are refused before anything is created', async () => {
  const c = makeCase()
  const tree = endpointTree(c.dir)
  installFixture(tree)
  setReplies(c, HAPPY, prefixesFor(tree))
  const entry = join(tree, 'graphs/dev/skills/dev/dev-native.mjs')
  const go = patch => cli(c, argsFile(c, { installationRoot: tree, ...patch }), entry)
  const record = join(c.state, 'codex-endpoint.json')
  const hostArgsOf = report => readJson(join(c.state, 'native-runs', `${report.invocationId}.host-args.json`))
  const runs = () => readdirSync(join(c.state, 'native-runs')).sort()

  // `new` on `local`, for the human to approve: every leaf runs there, and the run records it.
  const first = assertReport(c, await go({ ...NEW, approval: 'human', codexEndpoint: 'local' }), 'plan-ready')
  assert.deepEqual(order(c), ['planner', 'advisor'])
  assertEndpointLeaves(c, 0, 'local')
  assert.equal(hostArgsOf(first).codexEndpoint, 'local')
  assert.match(readJson(record).provider, /^codex@local:[0-9a-f]{12}$/)
  assert.equal(statSync(record).mode & 0o777, 0o600)

  // A later step that drops the name, names another, or names one the run never recorded: refused, nothing created.
  const before = runs()
  assertError(await go({ mode: 'plan' }), 2, 'ENDPOINT_MISMATCH')
  assertError(await go({ mode: 'resume' }), 2, 'ENDPOINT_MISMATCH')
  assertError(await go({ mode: 'plan', codexEndpoint: 'other' }), 2, 'ENDPOINT_MISMATCH')
  assertError(await go({ mode: 'plan', codexEndpoint: 'ghost' }), 2, 'ENDPOINT_MISMATCH')
  // The endpoint check comes before the invocation lookup.
  assertError(await go({ mode: 'plan', invocationId: 'dev-20261122T010203Z-0123abcd' }), 2, 'ENDPOINT_MISMATCH')
  // A rerun of the held `new` continues its run: it must name the recorded endpoint, and a refusal leaves the
  // task, the plan and the record as they were.
  const untouched = ["task.txt", "plan.json", "codex-endpoint.json"].map(name => readFileSync(join(c.state, name)))
  assertError(await go({ ...NEW, approval: 'human', invocationId: first.invocationId }), 2, 'ENDPOINT_MISMATCH')
  assertError(await go({ ...NEW, approval: 'human', invocationId: first.invocationId, codexEndpoint: 'other' }), 2, 'ENDPOINT_MISMATCH')
  assert.deepEqual(['task.txt', 'plan.json', 'codex-endpoint.json'].map(name => readFileSync(join(c.state, name))), untouched)
  // The same name after its base URL moved would send the run somewhere else.
  writeEndpoints(tree, 'http://127.0.0.1:8080/v1')
  assertError(await go({ mode: 'plan', codexEndpoint: 'local' }), 2, 'ENDPOINT_CHANGED')
  // A config that no longer defines it, or that cannot be read.
  const shipped = readFileSync(join(ROOT, 'agent-config.json'))
  writeFileSync(join(tree, 'agent-config.json'), shipped)
  assertError(await go({ mode: 'plan', codexEndpoint: 'local' }), 2, 'ENDPOINT_UNKNOWN')
  writeFileSync(join(tree, 'agent-config.json'), 'not json')
  assertError(await go({ mode: 'plan', codexEndpoint: 'local' }), 2, 'AGENT_CONFIG_INVALID')
  writeEndpoints(tree, LOCAL_URL)
  // A damaged record never reads as "no endpoint".
  const saved = readFileSync(record)
  writeFileSync(record, '{}')
  assertError(await go({ mode: 'plan' }), 2, 'ENDPOINT_RECORD_INVALID')
  writeFileSync(record, saved)
  assert.equal(calls(c).length, 2, 'no refusal spawned a leaf')
  assert.deepEqual(runs(), before, 'no refusal created a run')

  // The held `new` rerun on the same name replays its finished leaves with no new spawn.
  assert.equal(assertReport(c, await go({ ...NEW, approval: 'human', invocationId: first.invocationId, codexEndpoint: 'local' }),
    'plan-ready').invocationId, first.invocationId)
  assert.equal(calls(c).length, 2, 'the rerun replayed')

  // The same name builds the saved plan, and resumes, on `local`.
  assertReport(c, await go({ mode: 'plan', codexEndpoint: 'local' }), 'done')
  assert.deepEqual(order(c), ['planner', 'advisor', ...BUILD, ...QA])
  assertEndpointLeaves(c, 2, 'local')
  const built = calls(c).length
  assertReport(c, await go({ mode: 'resume', codexEndpoint: 'local' }), 'done')
  assertEndpointLeaves(c, built, 'local')

  // A new task with no endpoint clears the record: its leaves run on the account's provider, the host gets no
  // endpoint key, and a later step cannot add one.
  const plain = calls(c).length
  const none = assertReport(c, await go({ ...NEW, approval: 'human' }), 'plan-ready')
  assert.equal(existsSync(record), false)
  assertEndpointLeaves(c, plain, null)
  assert.equal(Object.hasOwn(hostArgsOf(none), 'codexEndpoint'), false)
  assertError(await go({ mode: 'plan', codexEndpoint: 'local' }), 2, 'ENDPOINT_MISMATCH')

  // `new` on an endpoint the config does not define is refused before the task is saved.
  const task = readFileSync(join(c.state, 'task.txt'), 'utf8')
  assertError(await go({ ...NEW, task: 'Another task', codexEndpoint: 'ghost' }), 2, 'ENDPOINT_UNKNOWN')
  assert.equal(readFileSync(join(c.state, 'task.txt'), 'utf8'), task)
  assert.equal(existsSync(record), false)
  const kept = calls(c).length
  assertReport(c, await go({ mode: 'plan' }), 'done')
  assertEndpointLeaves(c, kept, null)
})

await test('G5.2b: on the production root, whose config defines no endpoint, naming one is ENDPOINT_UNKNOWN with nothing created', async () => {
  const c = makeCase()
  assertError(await run(c, { ...NEW, codexEndpoint: 'local' }), 2, 'ENDPOINT_UNKNOWN')
  assertLeaves(c, [])
  assert.equal(state(c), null, 'no state directory was made')
})

// =============================================================== no git write

await test('the CLI and the leaves leave HEAD, refs, the index and the work tree alone', async () => {
  const c = makeCase()
  const snapshot = () => spawnSync('git', ['-C', c.repo, 'status', '--porcelain=v1', '-uall'], { encoding: 'utf8', env: { PATH: c.bin } }).stdout
  const before = snapshot()
  const refs = () => readdirSync(join(c.repo, '.git', 'refs'), { recursive: true }).sort().join()
  const refsBefore = refs()
  assertReport(c, await run(c, NEW), 'done')
  assert.equal(snapshot(), before)
  assert.equal(refs(), refsBefore)
  assert.equal(existsSync(join(c.repo, '.git', 'index')), false, 'no index was made')
  assert.ok(lstatSync(c.state).isDirectory())
})

// =============================================================== installed through install.sh --codex

await test('through the installed symlink on the production root: install.sh --codex links dev, the whole new-task flow runs, no leaf names a Claude path', async () => {
  const home = realpathSync(mkdtempSync(join(WORK, 'home-')))
  const skills = join(home, '.agents', 'skills')
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, PANDASTACK_CODEX_SKILLS_DIR: skills,
    HARNESS_NO_GIT_CONFIG: '1', TMPDIR: tmpdir() }
  for (const key of ['CLAUDE_CONFIG_DIR', 'PANDASTACK_BIN_DIR', 'CODEX_HOME', 'PANDASTACK_CODEX_HOME']) delete env[key]
  const install = spawnSync('bash', [join(ROOT, 'install.sh'), '--codex'], { encoding: 'utf8', env, cwd: WORK })
  assert.equal(install.status, 0, install.stdout + install.stderr)
  const link = join(skills, 'dev')
  assert.equal(lstatSync(link).isSymbolicLink(), true, `dev is installed (the plan reads the production catalog): ${readdirSync(skills)}`)
  assert.equal(realpathSync(link), join(ROOT, 'graphs/dev/skills/dev'))

  const c = makeCase()
  assertReport(c, await cli(c, argsFile(c, NEW), join(link, 'dev-native.mjs')), 'done')
  assertLeaves(c, ['planner', 'advisor', ...BUILD, ...QA])
  // A checkout may itself sit under a .claude directory, so the root is removed first.
  for (const call of calls(c)) {
    const text = call.stdin.split(ROOT).join('<ROOT>')
    for (const needle of ['.claude', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SKILL_DIR']) assert.ok(!text.includes(needle), `${call.role}: stdin names ${needle}`)
  }
  for (const name of ['.claude', '.codex', '.local']) assert.equal(existsSync(join(home, name)), false, `${name} was not created in HOME`)

  const uninstall = spawnSync('bash', [join(ROOT, 'install.sh'), '--codex', '--uninstall'], { encoding: 'utf8', env, cwd: WORK })
  assert.equal(uninstall.status, 0, uninstall.stdout + uninstall.stderr)
  assert.equal(existsSync(link), false, '--uninstall removed the dev link')
})

for (const role of ['implementer', 'fixer']) await test('host catches unreported ' + role + ' drift and authenticates replay', async () => {
  const reply = role === 'implementer' ? HAPPY.implementer : wire({ fixed: [], unfixed: [], touched: [], verify_verdict: 'NOT_RUN', summary: 'ok' })
  const c = makeCase({ ...HAPPY, [role]: { ...reply, writes: { 'src/a.js': 'allowed', 'plan.mjs': 'outside' } } })
  if (role === 'fixer') writeFileSync(join(c.repo, 'scenario'), 'pass,fail,pass')
  const { invocationId } = assertReport(c, await run(c, NEW), 'escalate')
  assert.match(ledgerOf(c).reason, /plan.mjs/)
  assert.equal(readFileSync(join(c.repo, 'plan.mjs'), 'utf8'), 'outside')
  const count = calls(c).length
  assertReport(c, await run(c, { ...NEW, invocationId }), 'escalate')
  const dir = join(c.state, 'native-runs', invocationId)
  const proof = readdirSync(dir).find(p => p.startsWith('scope-nr-'))
  const originalProof = readJson(join(dir, proof))
  rmSync(join(dir, proof))
  assert.notEqual((await run(c, { ...NEW, invocationId })).code, 0)
  writeFileSync(join(dir, proof), JSON.stringify({ ...originalProof, report: { violations: [] } }))
  assert.notEqual((await run(c, { ...NEW, invocationId })).code, 0)
  assert.equal(calls(c).length, count)
})
await test('zero QA rounds still checks allowed edits and stops before a fixer', async () => {
  const c = makeCase({ ...HAPPY, implementer: { ...HAPPY.implementer, writes: { 'src/a.js': 'allowed' } } })
  writeFileSync(join(c.repo, 'scenario'), 'pass,fail')
  assertReport(c, await run(c, { ...NEW, maxFixRounds: 0 }), 'escalate')
  assert.equal(ledgerOf(c).qa.fixRounds, 0)
  assert.equal(checks(c).length, 2)
  assertLeaves(c, ['planner', 'advisor', ...BUILD])
})

await test('a held scope prevents native writer dispatch', async () => {
  const c = makeCase()
  mkdirSync(join(c.state, 'scope-active'), { recursive: true })
  assertReport(c, await run(c, NEW), 'escalate')
  assert.match(ledgerOf(c).reason, /scope-active/)
  assertLeaves(c, ['planner', 'advisor', 'scout'])
})
await test('drift before a provider refusal is retained and reported with the failure', async () => {
  const c = makeCase({ ...HAPPY, implementer: { refuse: true, writes: { 'outside.js': 'drift' } } })
  assertReport(c, await run(c, NEW), 'escalate')
  assert.match(ledgerOf(c).reason, /outside.js/)
  assert.match(ledgerOf(c).reason, /providerFailure/)
  assertLeaves(c, ['planner', 'advisor', 'scout', 'implementer'])
})
await test('large drift escalates with a bounded sample and complete proof', async () => {
  const writes = Object.fromEntries(Array.from({ length: 4800 }, (_, i) => [i + 'x'.repeat(225), 'x']))
  const c = makeCase({ ...HAPPY, implementer: { ...HAPPY.implementer, writes } })
  const { invocationId } = assertReport(c, await run(c, NEW), 'escalate')
  const dir = join(c.state, 'native-runs', invocationId)
  const { report } = readJson(join(dir, readdirSync(dir).find(f => f.startsWith('scope-nr-'))))
  assert.ok(Buffer.byteLength(JSON.stringify(report)) > 1048576)
  const scope = ledgerOf(c).history.find(x => x.scope).scope
  assert.deepEqual([scope.violationCount, scope.ignoredCount, scope.truncated], [4800, report.ignored.length, true])
  assert.deepEqual(scope.violations, report.violations.slice(0, 50))
})
