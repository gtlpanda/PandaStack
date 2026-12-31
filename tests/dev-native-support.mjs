// Shared setup for the /dev Codex driver tests (moved unchanged from tests/dev-native.test.mjs): the disposable
// installation with its inert verifier, the fake codex roles and replies, one owned case directory per test, the
// args-file CLI runner and the report, error and leaf assertions. Importing it builds the installation once.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readAgentConfig } from '../scripts/agent-config.mjs'
import { devAnswer, plan, review } from '../acceptance/native-runtime/nr-02-runtime-support.mjs'
import { endpointTree } from './endpoint-support.mjs'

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
const prefixesFor = root => ROLES.map(role => ({ role, prefix: (['implementer', 'fixer'].includes(role) ? policy : role === 'acceptance-auditor' ? '{"acceptance":"host"}\n' : '') + assembleRoleInstructions({ installationRoot: root, name: role }).instructions + '\n\n' }))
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
  // The report has no reason, and the ledger that has it is gone with the test.
  assert.equal(report.status, status, `${report.status}, not ${status}: ${ledgerOf(c).reason}`)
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

export { SOURCE, CATALOG, WORK, PROJECTS, readJson, INVOCATION_ID, installFixture, ROOT, DEV_NATIVE, checks, policy,
  assembleRoleInstructions, prefixesFor, wire, GATE_APPROVE, GATE_REVISE, GATE_BLOCKED, AUDIT_UNPLANNED, TRIAGE_KEEP,
  HAPPY, BUILD, QA, SHIPPED, MODEL, makeCase, setReplies, leafEnv, cliEnv, NEW, argsFile, cli, run, calls, order,
  ledgerOf, planOf, assertReport, assertError, assertLeaves, stdinOf, state, FAKE_CODEX, lines, REAL_GIT, ROLES,
  PREFIXES, SANDBOX }
