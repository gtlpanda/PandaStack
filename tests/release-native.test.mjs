// G5.2b-2b: /release-pr on a named Codex endpoint (spec/contracts/g5-codex-endpoints.md, "A run of several
// steps"). CP-08's frozen acceptance covers the no-endpoint release; these cases cover what G5.2b adds:
// - the `## Codex runner` table lists `codexEndpoint` on exactly the four stage verbs, the prose states the rules,
//   and the Claude path is byte-identical to the file before G5.2b;
// - the key's rule: accepted on docs, ready, land and verify, refused on approve, malformed names refused;
// - a release end to end on `local` in a copied tree whose config defines two endpoints: every leaf on it, each
//   later-stage refusal with nothing created, sent or changed (a saved approval kept, no merge marker);
// - each half of the first-stage rule (no ledger, and no record), and a host failure after the record;
// - a damaged record on a fresh pull request, and the production root.
// The leaves are the frozen fake codex; no gh, claude or network. Owned temp directories only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { assertEndpointCall, endpointTree, providerOverrides, writeEndpoints } from './endpoint-support.mjs'
import { assembleRoleInstructions } from '../core/skills/native-runtime/role-files.mjs'

const ROOT = realpathSync(resolve(import.meta.dirname, '..'))
const SKILL_MD = join(ROOT, 'graphs/release/skills/release-pr/SKILL.md')
const MODULE_PATH = join(ROOT, 'graphs/release/skills/release-pr/release-native.mjs')
const FAKE_CODEX = join(ROOT, 'acceptance/codex-parity/cp-02f-fake-codex.cjs')
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'release native ')))
// SKILL.md without its `## Codex runner` section, as main had it before G5.2b-2b.
const CLAUDE_ONLY_SHA256 = 'faf06796992eef6d014cf5ca60d2eadb05850910d09709f3bbc6884169f57a32'

const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid' }
const ENV = { PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: WORK, ...IDENTITY }
const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] })
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
// Whether anything is at `path`, a dangling symbolic link included.
const lexists = path => { try { lstatSync(path); return true } catch { return false } }
const readOrNull = path => { try { return readFileSync(path) } catch { return null } }

const PR = 7
const HEAD = 'a'.repeat(40)
const MERGE_SHA = 'c'.repeat(40)
const NETWORK_FLAG = 'sandbox_workspace_write.network_access=true'
const hasNetwork = call => call.argv.some((arg, i) => arg === '-c' && call.argv[i + 1] === NETWORK_FLAG)

// The fake's replies, one per role, in the release-flow graph's schemas (the shapes CP-08's acceptance uses).
const wire = value => ({ json: JSON.stringify(value) })
const TARGET = { name: 'web', workflow: 'deploy.yml', status_command: '', health: 'https://app.example.invalid/health' }
const REPLIES = {
  'release-checker': wire({
    pr: { number: PR, state: 'OPEN', headRefOid: HEAD, headRefName: 'topic', baseRefName: 'main', mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED', isDraft: false, mergeCommit: '' },
    default_branch: 'main', merge_methods: ['squash'], checks: [{ name: 'ci', bucket: 'pass' }],
    deploy: { source: 'config', merge_method: 'squash', targets: [TARGET], missing_credentials: [] },
  }),
  scribe: wire({ touched: ['CHANGELOG.md'], summary: 'notes added', for_human: [], release_notes: 'Fixes the cart.' }),
  merger: wire({ outcome: 'MERGED', merge_sha: MERGE_SHA, by_this_attempt: true, detail: 'merged' }),
  'deploy-watcher': wire({ targets: [{ name: 'web', evidence: 'MATCHED', health: 'OK', detail: 'run matched the merge commit' }] }),
}
const ROLES = ['release-checker', 'scribe', 'merger', 'deploy-watcher', 'advisor']
// The state files a refused stage must leave exactly as they were.
const STATE_FILES = ['ledger.json', 'approval.json', 'merge-attempt.json', 'merge.json', 'codex-endpoint.json']

let caseNo = 0
function writeArgs(value) {
  const path = join(WORK, `args-${++caseNo}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}
// The CLI in a child: { code, stdout, stderr }.
function cli(entry, verb, args) {
  const r = spawnSync(process.execPath, [entry, verb, '--args-file', writeArgs(args)], { encoding: 'utf8', env: ENV, timeout: 120000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
function assertError(r, error, code) {
  assert.deepEqual(r, { code, stdout: '', stderr: `${JSON.stringify({ error })}\n` })
}
function makeRepo(dir) {
  const repo = join(dir, 'my repo')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'README.md'), '# app\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

// A copied tree whose agent-config.json defines `local` and `other` (tests/endpoint-support.mjs), a repo, and the
// fake codex scripted with REPLIES. The CLI is the tree's own, so the stage, the host and the provider all read
// that config. `codexBin` is a wrapper that notes what the record holds as each leaf starts (`seen()`, null when
// absent), then runs the fake in the same process. While the file `hold` exists, a leaf waits (at most 60 s) after
// noting; with `drop` set it then exits without running the fake (killDuringLeaf).
function endpointFlow() {
  const dir = realpathSync(mkdtempSync(join(WORK, 'endpoint ')))
  const tree = endpointTree(dir)
  const repo = makeRepo(dir)
  const bin = join(dir, 'bin'), fake = join(dir, 'fake'), codex = join(dir, 'codex'), seenLog = join(dir, 'seen.jsonl')
  const [hold, drop, released] = ['hold', 'drop', 'released'].map(name => join(dir, name))
  for (const d of [bin, fake]) mkdirSync(d)
  symlinkSync(process.execPath, join(bin, 'node'))
  const stateDir = join(repo, '.git', 'harness-release', String(PR))
  const record = join(stateDir, 'codex-endpoint.json')
  cpSync(FAKE_CODEX, join(dir, 'fake-codex.cjs'))
  const q = JSON.stringify
  writeFileSync(codex, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    'let seen = null',
    `try { seen = fs.readFileSync(${q(record)}, 'utf8') } catch { /* absent */ }`,
    `fs.appendFileSync(${q(seenLog)}, JSON.stringify(seen) + '\\n')`,
    'const tick = new Int32Array(new SharedArrayBuffer(4))',
    `for (const end = Date.now() + 60000; fs.existsSync(${q(hold)}) && Date.now() < end;) Atomics.wait(tick, 0, 0, 50)`,
    `if (fs.existsSync(${q(drop)})) { fs.writeFileSync(${q(released)}, ''); process.exit(9) }`,
    `require(${q(join(dir, 'fake-codex.cjs'))})`, '',
  ].join('\n'))
  chmodSync(codex, 0o755)
  const roles = ROLES.map(role => ({ role, prefix: `${assembleRoleInstructions({ installationRoot: tree, name: role }).instructions}\n\n` }))
  writeFileSync(join(fake, 'script.json'), JSON.stringify({ roles, replies: REPLIES }))
  const entry = join(tree, 'graphs/release/skills/release-pr/release-native.mjs')
  return {
    dir, tree, repo, stateDir, record, entry, hold, drop, released,
    host: { installationRoot: tree, codexBin: codex, env: { PATH: bin, FAKE_CODEX_DIR: fake }, timeoutMs: 60000 },
    go: (verb, args) => cli(entry, verb, { repo, pr: PR, ...args }),
    seen: () => (existsSync(seenLog) ? readFileSync(seenLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
    calls: () => (existsSync(join(fake, 'calls.jsonl'))
      ? readFileSync(join(fake, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
    // The run directories under native-runs; something else at that path reads as its error code.
    runs: () => {
      try { return readdirSync(join(stateDir, 'native-runs')).sort() } catch (error) { return error.code === 'ENOENT' ? [] : [`<${error.code}>`] }
    },
  }
}
const pause = ms => new Promise(done => setTimeout(done, ms))
async function until(what, fn) {
  for (const end = Date.now() + 60000; !fn();) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`)
    await pause(50)
  }
}
// Runs one stage of `flow` and SIGKILLs the CLI while its first leaf is held, so the host never returns: no ledger
// is saved. The held leaf then exits without running the fake.
async function killDuringLeaf(flow, verb, args) {
  writeFileSync(flow.hold, '')
  const child = spawn(process.execPath, [flow.entry, verb, '--args-file', writeArgs({ repo: flow.repo, pr: PR, ...args })],
    { env: ENV, stdio: 'ignore' })
  const exited = new Promise(done => child.on('exit', (code, signal) => done(signal)))
  await until('a leaf starts', () => flow.seen().length > 0)
  child.kill('SIGKILL')
  assert.equal(await exited, 'SIGKILL')
  writeFileSync(flow.drop, '')
  rmSync(flow.hold)
  await until('the held leaf lets go', () => existsSync(flow.released))
  for (const file of [flow.drop, flow.released]) rmSync(file)
}
function stageOk(flow, verb, args, status) {
  const r = flow.go(verb, { ...flow.host, ...args })
  assert.equal(r.code, 0, `${verb}: ${r.stderr}`)
  const report = JSON.parse(r.stdout)
  assert.equal(report.status, status, `${verb}: ${readJson(join(flow.stateDir, 'ledger.json')).reason}`)
  return report
}
const snapshot = flow => ({ runs: flow.runs(), calls: flow.calls().length,
  files: Object.fromEntries(STATE_FILES.map(name => [name, readOrNull(join(flow.stateDir, name))])) })
// A refused stage: its code, exit 2, and no leaf, no run directory, and every state file unchanged.
function refusedStage(flow, verb, args, code) {
  const before = snapshot(flow)
  assertError(flow.go(verb, { ...flow.host, ...args }), code, 2)
  assert.deepEqual(snapshot(flow), before, `${verb} ${code}: nothing created, sent or changed`)
}
function withConfig(flow, text, fn) {
  const file = join(flow.tree, 'agent-config.json')
  const kept = readFileSync(file)
  writeFileSync(file, text)
  try { fn() } finally { writeFileSync(file, kept) }
}

// The `## Codex runner` section: its body, and SKILL.md without it.
function runnerSection() {
  const all = readFileSync(SKILL_MD, 'utf8').split('\n')
  let fenced = false
  const headings = []
  all.forEach((line, i) => {
    if (/^```/.test(line)) fenced = !fenced
    if (!fenced && /^## /.test(line)) headings.push({ i, line: line.trimEnd() })
  })
  const at = headings.findIndex(h => h.line === '## Codex runner')
  assert.ok(at >= 0, 'SKILL.md has a "## Codex runner" section')
  const [start, end] = [headings[at].i, headings[at + 1].i]
  return { body: all.slice(start + 1, end).join('\n'), without: [...all.slice(0, start), ...all.slice(end)].join('\n') }
}

try {
  await test('the runner section: codexEndpoint is optional on exactly the four stage verbs, the rules are stated, and the Claude path is byte-identical', () => {
    const { body, without } = runnerSection()
    assert.equal(createHash('sha256').update(without).digest('hex'), CLAUDE_ONLY_SHA256)
    const rows = body.split('\n').filter(line => /^\|/.test(line)).slice(2).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
    const optional = Object.fromEntries(rows.map(([verb, , keys]) => [verb.replace(/`/g, ''),
      [...keys.matchAll(/\[`([A-Za-z0-9]+)`\]/g)].map(m => m[1])]))
    assert.deepEqual(Object.keys(optional), ['docs', 'ready', 'approve', 'land', 'verify'])
    assert.deepEqual(optional, { docs: ['codexEndpoint'], ready: ['codexEndpoint'], approve: [], land: ['codexEndpoint'],
      verify: ['verifyRound', 'prior', 'codexEndpoint'] })
    const prose = body.replace(/\s+/g, ' ')
    for (const needle of ['`--endpoint <name>`', '`approve` sends nothing and refuses the key',
      'The first stage that runs for a pull request fixes its endpoint, or none, for every later stage',
      'leaves the key out, adds it, or names another is refused with `ENDPOINT_MISMATCH` before anything runs, and a saved approval is kept',
      'Never drop, add or change the key to get past it: say so and stop',
      '`ENDPOINT_UNKNOWN`', '`ENDPOINT_CHANGED`', '`ENDPOINT_RECORD_INVALID`', '`AGENT_CONFIG_INVALID`',
      'what `gh` returns about the pull request', "network access and `gh`'s stored login", '"What an endpoint receives"']) {
      assert.ok(prose.includes(needle), `the section says ${needle}`)
    }
  })

  await test('codexEndpoint: a well-formed name passes the stage verbs\' key checks, approve refuses it, and a malformed one is INVALID_ARGS', () => {
    const none = join(WORK, 'not a repo')
    const host = { installationRoot: join(WORK, 'no-root'), codexBin: join(WORK, 'no-codex'), env: { PATH: '/usr/bin' }, timeoutMs: 5000 }
    const args = extra => ({ repo: none, pr: PR, ...host, ...extra })
    // Past the key checks, the CLI refuses the non-repository: the endpoint is looked up only after that.
    for (const verb of ['docs', 'ready', 'land', 'verify']) assertError(cli(MODULE_PATH, verb, args({ codexEndpoint: 'local' })), 'NOT_A_REPO', 2)
    assertError(cli(MODULE_PATH, 'verify', args({ codexEndpoint: 'a'.repeat(32), verifyRound: 1, prior: [] })), 'NOT_A_REPO', 2)
    assertError(cli(MODULE_PATH, 'approve', { repo: none, pr: PR, head: HEAD, base: 'main', codexEndpoint: 'local' }), 'INVALID_ARGS', 1)
    for (const bad of ['', 'Local', '-x', '1x', 'a b', 'a_b', 'a'.repeat(33), 'local\n', 7, null, true, ['local'], { name: 'local' }]) {
      assertError(cli(MODULE_PATH, 'ready', args({ codexEndpoint: bad })), 'INVALID_ARGS', 1)
    }
  })

  await test('a release on `local`: the first stage records it, every leaf runs on it, and a later stage that drops or changes it is refused with nothing created, sent or changed', () => {
    const f = endpointFlow()
    // A fresh pull request: an unknown name is refused before the state directory exists.
    assertError(f.go('ready', { ...f.host, codexEndpoint: 'ghost' }), 'ENDPOINT_UNKNOWN', 2)
    withConfig(f, '{', () => assertError(f.go('ready', { ...f.host, codexEndpoint: 'local' }), 'AGENT_CONFIG_INVALID', 2))
    assert.equal(existsSync(f.stateDir), false, 'nothing was created')
    // A first stage refused before its host records nothing, so the next stage is still the first.
    assertError(f.go('land', { ...f.host, codexEndpoint: 'other' }), 'NO_APPROVAL', 2)
    assertError(f.go('verify', { ...f.host, codexEndpoint: 'other' }), 'NOT_MERGED', 2)
    assert.equal(lexists(f.record), false, 'a stage refused before its host records nothing')

    stageOk(f, 'docs', { codexEndpoint: 'local' }, 'docs-ready')
    assert.match(readFileSync(f.record, 'utf8'), /^\{"provider":"codex@local:[0-9a-f]{12}"\}\n$/)
    assert.equal(statSync(f.record).mode & 0o777, 0o600)
    const recorded = readFileSync(f.record)
    stageOk(f, 'ready', { codexEndpoint: 'local' }, 'ready-to-merge')
    // `approve` sends nothing and takes no endpoint.
    assertError(f.go('approve', { head: HEAD, base: 'main', codexEndpoint: 'local' }), 'INVALID_ARGS', 1)
    assert.equal(f.go('approve', { head: HEAD, base: 'main' }).code, 0)
    assert.ok(existsSync(join(f.stateDir, 'approval.json')))

    // Later stages: each refusal comes before the stage deletes the approval or starts its host.
    refusedStage(f, 'ready', {}, 'ENDPOINT_MISMATCH')
    refusedStage(f, 'docs', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    writeEndpoints(f.tree, 'http://127.0.0.1:8080/v1')
    refusedStage(f, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_CHANGED')
    writeEndpoints(f.tree)
    const config = readJson(join(f.tree, 'agent-config.json'))
    delete config.codex.endpoints.local
    withConfig(f, JSON.stringify(config), () => refusedStage(f, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_UNKNOWN'))
    withConfig(f, '{', () => refusedStage(f, 'docs', { codexEndpoint: 'local' }, 'AGENT_CONFIG_INVALID'))
    writeFileSync(f.record, '{"provider":"codex"}\n')
    refusedStage(f, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_RECORD_INVALID')
    writeFileSync(f.record, recorded)
    refusedStage(f, 'land', {}, 'ENDPOINT_MISMATCH')
    refusedStage(f, 'land', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    assert.equal(existsSync(join(f.stateDir, 'merge-attempt.json')), false, 'no refused land claimed the merge')

    stageOk(f, 'land', { codexEndpoint: 'local' }, 'merged')
    refusedStage(f, 'verify', {}, 'ENDPOINT_MISMATCH')
    refusedStage(f, 'verify', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    stageOk(f, 'verify', { codexEndpoint: 'local' }, 'done')
    assert.deepEqual(readFileSync(f.record), recorded, 'a later stage never rewrites the record')

    const calls = f.calls()
    assert.deepEqual(calls.map(call => call.role), ['release-checker', 'scribe', 'release-checker', 'release-checker', 'merger', 'deploy-watcher'])
    for (const call of calls) {
      assertEndpointCall(call, 'local')
      assert.equal(hasNetwork(call), call.role !== 'scribe', `${call.role}: network only where release-flow's profile gives it`)
    }
    // The first stage recorded before its host: every leaf, the first one included, started with the record there.
    assert.deepEqual(f.seen(), calls.map(() => recorded.toString('utf8')))
    assert.equal(f.runs().length, 4, 'one run directory per stage that ran')

    // The contract's recipe for a person changing the endpoint: remove the ledger, the approval and the record, and
    // move native-runs aside; never the merge files. Until native-runs moves, the earlier runs still bind.
    const mergeFiles = () => ['merge-attempt.json', 'merge.json'].map(name => readFileSync(join(f.stateDir, name)))
    const merged = mergeFiles()
    for (const name of ['ledger.json', 'approval.json', 'codex-endpoint.json']) rmSync(join(f.stateDir, name), { force: true })
    refusedStage(f, 'verify', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    renameSync(join(f.stateDir, 'native-runs'), join(f.stateDir, 'native-runs.moved'))
    const before = f.calls().length
    stageOk(f, 'verify', { codexEndpoint: 'other' }, 'done')
    assert.match(readFileSync(f.record, 'utf8'), /^\{"provider":"codex@other:[0-9a-f]{12}"\}\n$/)
    const again = f.calls().slice(before)
    assert.deepEqual(again.map(call => call.role), ['deploy-watcher'])
    for (const call of again) assertEndpointCall(call, 'other')
    assert.deepEqual(mergeFiles(), merged, 'the merge files are untouched')
  })

  await test('the first-stage rule: a ledger without a record (a Claude-started release, or a Codex one) is a release on none, and a record without a ledger (the host failed after it) binds the next stage', () => {
    // A ledger with no record and no run directory: a release a Claude session started (SKILL.md Setup step 2
    // writes ledger.json to this directory; the Workflow tool makes no native-runs). On Codex it is a release on none.
    const claude = endpointFlow()
    mkdirSync(claude.stateDir, { recursive: true })
    writeFileSync(join(claude.stateDir, 'ledger.json'), `${JSON.stringify({ stage: 'docs', status: 'docs-ready', pr: PR })}\n`)
    refusedStage(claude, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_MISMATCH')
    stageOk(claude, 'ready', {}, 'ready-to-merge')
    assert.equal(lexists(claude.record), false)

    // A ledger and no record from a Codex stage on none. None is no record.
    const plain = endpointFlow()
    stageOk(plain, 'ready', {}, 'ready-to-merge')
    assert.equal(lexists(plain.record), false, 'a release on none writes no record')
    refusedStage(plain, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_MISMATCH')
    stageOk(plain, 'ready', {}, 'ready-to-merge')
    assert.equal(lexists(plain.record), false)
    for (const call of plain.calls()) {
      assert.deepEqual(providerOverrides(call.argv), [], `${call.role}: the account's own provider`)
      assert.ok(!call.model.startsWith('local-'), `${call.role}: the codex block's model`)
    }
    assert.deepEqual(plain.seen(), plain.calls().map(() => null), 'no leaf ever saw a record')

    // A record and no ledger: the first stage recorded `local`, then its host refused (no catalog at the root).
    const f = endpointFlow()
    const r = f.go('ready', { ...f.host, installationRoot: join(f.dir, 'no-such-root'), codexEndpoint: 'local' })
    assert.notEqual(r.code, 0, 'the host refused')
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /^\{"error":"[A-Z][A-Z0-9_]*"\}\n$/)
    assert.equal(existsSync(join(f.stateDir, 'ledger.json')), false, 'no ledger')
    assert.match(readFileSync(f.record, 'utf8'), /^\{"provider":"codex@local:[0-9a-f]{12}"\}\n$/, 'recorded before the host')
    assert.equal(f.calls().length, 0)
    refusedStage(f, 'ready', {}, 'ENDPOINT_MISMATCH')
    refusedStage(f, 'ready', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    stageOk(f, 'ready', { codexEndpoint: 'local' }, 'ready-to-merge')
    for (const call of f.calls()) assertEndpointCall(call, 'local')
  })

  await test('a stage that reached its host on none fixes the release on none, ledger or not; one refused at admission does not count', async () => {
    // A real stage on none, killed while its first leaf runs: no ledger, no record, one run directory.
    const f = endpointFlow()
    await killDuringLeaf(f, 'ready', f.host)
    assert.deepEqual(f.seen(), [null], 'the leaf started with no record')
    assert.equal(existsSync(join(f.stateDir, 'ledger.json')), false, 'no ledger')
    assert.equal(lexists(f.record), false, 'no record')
    assert.equal(f.runs().length, 1, 'the host made its run directory')
    refusedStage(f, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_MISMATCH')
    stageOk(f, 'ready', {}, 'ready-to-merge')
    assert.equal(lexists(f.record), false)

    // A stage on none refused at admission (no catalog at the root) made no run directory and sent nothing.
    const g = endpointFlow()
    const r = g.go('ready', { ...g.host, installationRoot: join(g.dir, 'no-such-root') })
    assert.notEqual(r.code, 0, 'the host refused')
    assert.ok(existsSync(join(g.stateDir, 'native-runs')), 'native-runs exists')
    assert.deepEqual(g.runs(), [], 'and is empty')
    stageOk(g, 'ready', { codexEndpoint: 'local' }, 'ready-to-merge')
    assert.match(readFileSync(g.record, 'utf8'), /^\{"provider":"codex@local:[0-9a-f]{12}"\}\n$/, 'still the first stage')

    // Anything at native-runs that is not a directory counts as a run.
    const h = endpointFlow()
    mkdirSync(h.stateDir, { recursive: true })
    writeFileSync(join(h.stateDir, 'native-runs'), '')
    refusedStage(h, 'ready', { codexEndpoint: 'local' }, 'ENDPOINT_MISMATCH')
  })

  await test('a damaged record on a fresh pull request (a dangling symbolic link) is checked and refused, never read as none', () => {
    const f = endpointFlow()
    mkdirSync(f.stateDir, { recursive: true })
    const target = join(f.dir, 'nowhere.json')
    symlinkSync(target, f.record)
    for (const args of [{}, { codexEndpoint: 'local' }]) refusedStage(f, 'ready', args, 'ENDPOINT_RECORD_INVALID')
    assert.ok(lstatSync(f.record).isSymbolicLink(), 'the link is left as it was')
    assert.equal(lexists(target), false, 'nothing was written through it')
  })

  await test('the production root defines no endpoint: naming one is ENDPOINT_UNKNOWN with nothing created', () => {
    const dir = realpathSync(mkdtempSync(join(WORK, 'production ')))
    const repo = makeRepo(dir)
    const host = { installationRoot: ROOT, codexBin: join(WORK, 'no-codex'), env: { PATH: '/usr/bin' }, timeoutMs: 5000 }
    assertError(cli(MODULE_PATH, 'docs', { repo, pr: PR, ...host, codexEndpoint: 'local' }), 'ENDPOINT_UNKNOWN', 2)
    assert.equal(existsSync(join(repo, '.git', 'harness-release')), false)
  })
} finally {
  rmSync(WORK, { recursive: true, force: true })
}
