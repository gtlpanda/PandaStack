// CP-04c implementation edges the frozen acceptance does not pin: the key rules' upper
// and lower bounds are admitted (a 4096-byte path, timeoutMs 1001 and 86400000); a
// provider the factory refuses is INVALID_ARGS with no native-runs directory; a
// native-runs symlink is IO_ERROR before the host runs; a host refusal passes through
// with the host's own code and exit, leaving native-runs empty and 0700; start's
// `redacted` for a padded request, a blank request with a document, and `restart`;
// edit's report, its redaction and CP-04b's MISSING and STALE_RUN passed through; a
// CP-04a IO_ERROR is exit 3; and a documents-only
// interview hands the workflow no `request` key. Every repo is an owned temp repo; the
// CLI runs in a child. Fake keys are built at run time.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { LOCAL_URL, assertEndpointCall, endpointTree, providerOverrides, writeEndpoints } from './endpoint-support.mjs'
import { initState, readRequest, readState, writeRun, writeState } from '../graphs/blueprint/skills/blueprint/blueprint-state.mjs'
import { runGraphHost } from '../core/skills/native-runtime/graph-host.mjs'
import { assembleRoleInstructions } from '../core/skills/native-runtime/role-files.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const MODULE_PATH = join(ROOT, 'graphs/blueprint/skills/blueprint/blueprint-native.mjs')
const FAKE_CODEX = join(ROOT, 'acceptance/codex-parity/cp-02f-fake-codex.cjs')
const CATALOG = 'spec/offering-capabilities.json'
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'blueprint native ')))
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0
const FAKE_KEY = ['sk', 'test', 'Qw3Er5Ty7Ui9Op1As2Df'].join('_')
const sha = text => createHash('sha256').update(text).digest('hex')
// CP-02e's canonical form (sorted keys), as the checkpoint rows' argsHash uses it.
const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v !== null && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v)

const ENV = { PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: WORK }
const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] })

const STATE = (over = {}) => ({
  request: 'A shelf', docs: [], brief: { goal: 'g', mode: 'app', requirements: [{ id: 'R1', text: 'add', source: 'request' }] },
  decisions: [{ id: 'Q1', question: 'q', answer: 'a', resolves: [], note: null }], assumptions: [], preflight: [], gateRounds: 0, ...over,
})
const RUN2 = { status: 'design-ready', reason: null, design: { summary: 'A shelf.', knowledge: [] }, notes: [] }
const RUN3 = { status: 'backlog-ready', reason: null, backlog: { app: 'shelf', slices: [] }, owners: [], notes: [] }

let caseNo = 0
// An owned repo (its path holds a space) and its state directory.
function makeRepo() {
  const repo = join(WORK, `repo ${++caseNo}`)
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  return { repo, stateDir: join(repo, '.git', 'harness-blueprint'), nativeRuns: join(repo, '.git', 'harness-blueprint', 'native-runs') }
}
function writeArgs(value) {
  const path = join(WORK, `args-${++caseNo}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}
// The CLI in a child: { code, stdout, stderr }. `entry` is a copied tree's CLI for an endpoint run.
function cli(verb, args, entry = MODULE_PATH) {
  const r = spawnSync(process.execPath, [entry, verb, '--args-file', writeArgs(args)], { encoding: 'utf8', env: ENV, timeout: 120000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
function assertError(r, error, code) {
  assert.deepEqual(r, { code, stdout: '', stderr: `${JSON.stringify({ error })}\n` })
}
function assertReport(r, report) {
  assert.deepEqual(r, { code: 0, stdout: `${JSON.stringify(report)}\n`, stderr: '' })
}
const hostKeys = (over = {}) => ({ installationRoot: join(WORK, 'no-such-root'), codexBin: join(WORK, 'no-such-codex'), env: { PATH: '/usr/bin' },
  timeoutMs: 5000, ...over })

try {
  await test('the key rules admit their bounds: a 4096-byte path and timeoutMs 1001 and 86400000 reach the repo check', () => {
    const long = `/${'a'.repeat(4095)}`
    assert.equal(Buffer.byteLength(long), 4096)
    for (const args of [{ repo: long, ...hostKeys() }, { repo: join(WORK, 'none'), ...hostKeys({ installationRoot: long, codexBin: long }) },
      { repo: join(WORK, 'none'), ...hostKeys({ timeoutMs: 1001 }) }, { repo: join(WORK, 'none'), ...hostKeys({ timeoutMs: 86400000 }) }]) {
      assertError(cli('interview', args), 'NOT_A_REPO', 2)
    }
    // One byte or one millisecond past a bound is the CLI's own refusal.
    assertError(cli('interview', { repo: `${long}a`, ...hostKeys() }), 'INVALID_ARGS', 1)
    assertError(cli('interview', { repo: join(WORK, 'none'), ...hostKeys({ timeoutMs: 1000 }) }), 'INVALID_ARGS', 1)
  })

  await test('a provider the factory refuses (a NUL in an env value) is INVALID_ARGS, exit 1, and creates no native-runs directory', () => {
    const c = makeRepo()
    initState(c.stateDir, { request: 'A shelf' })
    assertError(cli('interview', { repo: c.repo, ...hostKeys({ env: { PATH: '/usr/bin', BAD: 'a\u0000b' } }) }), 'INVALID_ARGS', 1)
    assert.equal(existsSync(c.nativeRuns), false)
  })

  await test('a native-runs symlink is IO_ERROR, exit 3, before the host runs: its target stays empty and no run file is written', () => {
    const c = makeRepo()
    initState(c.stateDir, { request: 'A shelf' })
    const target = join(WORK, `elsewhere-${caseNo}`)
    mkdirSync(target)
    symlinkSync(target, c.nativeRuns)
    assertError(cli('interview', { repo: c.repo, ...hostKeys() }), 'IO_ERROR', 3)
    assert.deepEqual(readdirSync(target), [])
    assert.equal(existsSync(join(c.stateDir, 'run1.json')), false)
  })

  await test('a host refusal passes through with the host\'s own code and exit; native-runs is left empty and 0700', async () => {
    const c = makeRepo()
    initState(c.stateDir, { request: 'A shelf' })
    const r = cli('interview', { repo: c.repo, ...hostKeys() })
    // The same host input, run directly, is the expected outcome.
    const direct = await runGraphHost({ installationRoot: join(WORK, 'no-such-root'), workflowId: 'blueprint-design', offeringId: 'blueprint',
      invocationId: 'direct', args: {}, runDir: join(WORK, 'direct-run'), timeoutMs: 5000, maxConcurrentSubagents: 1,
      provider: { runLeaf: () => { throw new Error('never called') } } })
    assert.notEqual(direct.exitCode, 0)
    assertError(r, direct.error, direct.exitCode)
    assert.deepEqual(readdirSync(c.nativeRuns), [])
    assert.equal(statSync(c.nativeRuns).mode & 0o777, 0o700)
    assert.equal(existsSync(join(c.stateDir, 'run1.json')), false)
  })

  await test('start: a padded request is not redacted, a blank request with a document is not, and restart replaces a state', () => {
    const c = makeRepo()
    assertReport(cli('start', { repo: c.repo, request: '  A shelf  ' }), { stateDir: c.stateDir, redacted: false })
    assert.equal(readRequest(c.stateDir).request, 'A shelf')
    const doc = join(WORK, `doc-${caseNo}.md`)
    writeFileSync(doc, '# doc\n')
    writeState(c.stateDir, STATE())
    assertError(cli('start', { repo: c.repo, request: '   ', docs: [doc] }), 'STATE_EXISTS', 2)
    assertReport(cli('start', { repo: c.repo, request: '   ', docs: [doc], restart: true }), { stateDir: c.stateDir, redacted: false })
    assert.deepEqual(readRequest(c.stateDir), { request: null, docs: [doc] })
    assert.equal(existsSync(join(c.stateDir, 'state.json')), false)
    // A key in the request is stored as its label and reported.
    assertReport(cli('start', { repo: c.repo, request: `Use ${FAKE_KEY}`, restart: true }), { stateDir: c.stateDir, redacted: true })
    assert.ok(!readFileSync(join(c.stateDir, 'request.json'), 'utf8').includes(FAKE_KEY))
  })

  await test('edit: the report counts the new decision; a key-shaped edit is stored redacted and reported; a stale backlog is STALE_RUN', () => {
    const c = makeRepo()
    initState(c.stateDir, { request: 'A shelf' })
    writeState(c.stateDir, STATE())
    writeRun(c.stateDir, 2, RUN2)
    writeRun(c.stateDir, 3, RUN3)
    assertReport(cli('edit', { repo: c.repo, edit: 'Rename the app' }), { decisions: 2, redacted: false })
    // CP-04b removed the runs the edit made wrong, so a second edit has no backlog to answer.
    assert.deepEqual(['run2.json', 'run3.json', 'meta.json'].map(f => existsSync(join(c.stateDir, f))), [false, false, false])
    assertError(cli('edit', { repo: c.repo, edit: 'Again' }), 'MISSING', 2)
    writeRun(c.stateDir, 2, RUN2)
    writeRun(c.stateDir, 3, RUN3)
    assertReport(cli('edit', { repo: c.repo, edit: `Use ${FAKE_KEY}` }), { decisions: 3, redacted: true })
    assert.ok(!JSON.stringify(readState(c.stateDir)).includes(FAKE_KEY))
    // A backlog whose state changed after it was built is CP-04b's STALE_RUN, passed through.
    writeRun(c.stateDir, 2, RUN2)
    writeRun(c.stateDir, 3, RUN3)
    writeState(c.stateDir, STATE({ gateRounds: 1 }))
    assertError(cli('edit', { repo: c.repo, edit: 'Again' }), 'STALE_RUN', 2)
  })

  await test('a CP-04a IO_ERROR (an unreadable state directory) is exit 3', { skip: IS_ROOT && 'root reads a 000 directory' }, () => {
    const c = makeRepo()
    initState(c.stateDir, { request: 'A shelf' })
    chmodSync(c.stateDir, 0o000)
    try {
      assertError(cli('answer', { repo: c.repo, answers: [{ id: 'Q1', answer: 'x' }] }), 'IO_ERROR', 3)
    } finally {
      chmodSync(c.stateDir, 0o700)
    }
  })

  await test('a documents-only interview hands the workflow {repo, docs} with no request key, and stores run1', () => {
    // CP-02f's fixture root (the catalog, workflows, roles and skill files) with only
    // blueprint's codex row flipped to partial. Fixture values, never a production row.
    const fixture = join(WORK, 'root')
    const copy = rel => {
      mkdirSync(dirname(join(fixture, rel)), { recursive: true })
      cpSync(join(ROOT, rel), join(fixture, rel))
    }
    const filesIn = (rel, suffix) => (existsSync(join(ROOT, rel))
      ? readdirSync(join(ROOT, rel), { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith(suffix)).map(e => `${rel}/${e.name}`) : [])
    const dirsIn = rel => (existsSync(join(ROOT, rel))
      ? readdirSync(join(ROOT, rel), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => `${rel}/${e.name}`) : [])
    copy(CATALOG)
    for (const base of ['core', 'kit', ...dirsIn('graphs')]) {
      for (const rel of [...filesIn(`${base}/agents`, '.md'), ...filesIn(`${base}/workflows`, '.js')]) copy(rel)
      for (const skill of dirsIn(`${base}/skills`)) for (const rel of filesIn(skill, '')) copy(rel)
    }
    const catalog = JSON.parse(readFileSync(join(fixture, CATALOG), 'utf8'))
    catalog.offerings.find(o => o.id === 'blueprint').providers.codex = { implementation: 'partial', transportId: 'codex-autobuild',
      limitations: ['LIVE_PROOF_MISSING', 'NATIVE_UNVERIFIED', 'REQUIREMENTS_INCOMPLETE'] }
    writeFileSync(join(fixture, CATALOG), `${JSON.stringify(catalog, null, 2)}\n`)

    const c = makeRepo()
    const bin = join(WORK, `bin-${caseNo}`), fake = join(WORK, `fake-${caseNo}`), codex = join(WORK, `codex-${caseNo}`)
    mkdirSync(bin)
    mkdirSync(fake)
    symlinkSync(process.execPath, join(bin, 'node'))
    cpSync(FAKE_CODEX, codex)
    chmodSync(codex, 0o755)
    const roles = ['extractor', 'questioner'].map(role => ({ role, prefix: `${assembleRoleInstructions({ installationRoot: fixture, name: role }).instructions}\n\n` }))
    const brief = { goal: 'g', mode: 'app', users: [], requirements: [{ id: 'R1', text: 'add', source: 'doc' }], decided: [], gaps: [],
      contradictions: [], constraints: [], existing_stack: 'none' }
    const questions = { questions: [{ id: 'Q1', question: 'Which store?', stakes: 's', options: [{ label: 'SQLite', description: 'd' }, { label: 'Postgres', description: 'd' }],
      recommended: 'SQLite', default_if_unasked: 'SQLite', resolves: [] }], preflight: [], assumptions: [] }
    writeFileSync(join(fake, 'script.json'), JSON.stringify({ roles, replies: { extractor: { json: JSON.stringify(brief) }, questioner: { json: JSON.stringify(questions) } } }))

    const doc = join(WORK, `doc-${caseNo}.md`)
    writeFileSync(doc, '# A shelf\n')
    assertReport(cli('start', { repo: c.repo, docs: [doc] }), { stateDir: c.stateDir, redacted: false })
    const r = cli('interview', { repo: c.repo, installationRoot: fixture, codexBin: codex, env: { PATH: bin, FAKE_CODEX_DIR: fake }, timeoutMs: 60000 })
    assert.equal(r.code, 0, r.stderr)
    const report = JSON.parse(r.stdout)
    assert.deepEqual([report.status, report.file, report.redacted], ['needs-human', 'run1.json', false])
    const checkpoints = join(c.nativeRuns, report.invocationId, 'checkpoints')
    const rows = readdirSync(checkpoints).filter(name => /^nr-[0-9a-f]{64}\.json$/.test(name)).map(name => JSON.parse(readFileSync(join(checkpoints, name), 'utf8')))
    assert.deepEqual(rows.map(row => row.binding.agentType).sort(), ['extractor', 'questioner'])
    for (const row of rows) assert.equal(row.binding.argsHash, sha(canonical({ repo: c.repo, docs: [doc] })))
    assert.equal(JSON.parse(readFileSync(join(c.stateDir, 'run1.json'), 'utf8')).status, 'needs-human')
    assert.ok(lstatSync(join(c.nativeRuns, report.invocationId)).isDirectory())
  })

  // =============================================================== G5.2b: the run's Codex endpoint
  // A copied tree whose agent-config.json defines `local` and `other` (tests/endpoint-support.mjs), run through
  // the tree's own CLI, so the stage, the host and the provider all read that config.
  const ENDPOINT_ROLES = ['extractor', 'questioner', 'architect', 'slicer', 'advisor']
  const wire = value => ({ json: JSON.stringify(value) })
  const ENDPOINT_REPLIES = {
    extractor: wire({ goal: 'Track books', mode: 'app', users: ['readers'], requirements: [{ id: 'R1', text: 'Add a book', source: 'request' }],
      decided: [], gaps: [], contradictions: [], constraints: [], existing_stack: 'none' }),
    questioner: wire({ questions: [{ id: 'Q1', question: 'Which database?', stakes: 'a migration',
      options: [{ label: 'SQLite', description: 'one file' }, { label: 'Postgres', description: 'a server' }], recommended: 'SQLite',
      default_if_unasked: 'SQLite', resolves: [] }], preflight: [], assumptions: [] }),
    architect: wire({ summary: 'A reading list.',
      modules: [{ id: 'M1', name: 'books', responsibility: 'store books', requirements: ['R1'], boundary: false, shapes: [], pick: '', depth_reason: '' }],
      failure_modes: [{ id: 'F1', what: 'db down', module: 'M1', silent: false, tested: true, handled: true, plan: 'return 503' }],
      adrs: [{ id: 'ADR1', title: 'database', options: ['SQLite', 'Postgres'], decision: 'SQLite', reason: 'one user' }],
      departures: [], honors: [{ id: 'Q1', how: 'SQLite' }], conflicts: [], knowledge: [], premises: [] }),
    slicer: wire({ app: 'reading-list', slices: [
      { id: 'S1', title: 'scaffold', goal: 'g1', requirements: [], acceptance: [{ id: 'S1-AC1', criterion: 'S1 works', fails_when: 'S1 is wrong' }], depends_on: [] },
      { id: 'S2', title: 'books', goal: 'g2', requirements: ['R1'], acceptance: [{ id: 'S2-AC1', criterion: 'S2 works', fails_when: 'S2 is wrong' }], depends_on: ['S1'] },
    ], knowledge: [] }),
    advisor: wire({ verdict: 'approve', issues: [], questions: [] }),
  }

  await test('G5.2b: `start` records the endpoint; each stage runs every leaf on it, and one that drops or changes it is refused before anything is created', () => {
    const dir = realpathSync(mkdtempSync(join(WORK, 'endpoint ')))
    const tree = endpointTree(dir)
    const entry = join(tree, 'graphs/blueprint/skills/blueprint/blueprint-native.mjs')
    const c = makeRepo()
    const bin = join(dir, 'bin'), fake = join(dir, 'fake'), codex = join(dir, 'codex')
    for (const d of [bin, fake]) mkdirSync(d)
    symlinkSync(process.execPath, join(bin, 'node'))
    cpSync(FAKE_CODEX, codex)
    chmodSync(codex, 0o755)
    const roles = ENDPOINT_ROLES.map(role => ({ role, prefix: `${assembleRoleInstructions({ installationRoot: tree, name: role }).instructions}\n\n` }))
    writeFileSync(join(fake, 'script.json'), JSON.stringify({ roles, replies: ENDPOINT_REPLIES }))
    const calls = () => (existsSync(join(fake, 'calls.jsonl'))
      ? readFileSync(join(fake, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    const host = { installationRoot: tree, codexBin: codex, env: { PATH: bin, FAKE_CODEX_DIR: fake }, timeoutMs: 60000 }
    const go = (verb, args) => cli(verb, { repo: c.repo, ...args }, entry)
    const record = join(c.stateDir, 'codex-endpoint.json')
    const runs = () => (existsSync(c.nativeRuns) ? readdirSync(c.nativeRuns).sort() : [])
    const stageOk = (verb, args, status) => {
      const r = go(verb, args)
      assert.equal(r.code, 0, `${verb}: ${r.stderr}`)
      const report = JSON.parse(r.stdout)
      const ledger = JSON.parse(readFileSync(join(c.stateDir, report.file), 'utf8'))
      assert.equal(report.status, status, `${verb}: ${ledger.reason} ${JSON.stringify(ledger.issues ?? [])}`)
      return report
    }
    // A refused step: its code, and nothing created or sent.
    const refusedStage = (verb, args, code) => {
      const before = { runs: runs(), calls: calls().length, record: existsSync(record) ? readFileSync(record) : null }
      assertError(go(verb, { ...host, ...args }), code, 2)
      assert.deepEqual(runs(), before.runs, `${verb} ${code}: no run directory`)
      assert.equal(calls().length, before.calls, `${verb} ${code}: no leaf`)
      assert.deepEqual(existsSync(record) ? readFileSync(record) : null, before.record, `${verb} ${code}: the record is unchanged`)
    }
    const breakConfig = (text, fn) => {
      const file = join(tree, 'agent-config.json')
      const kept = readFileSync(file)
      writeFileSync(file, text)
      try { fn() } finally { writeFileSync(file, kept) }
    }

    // Before `start`, a stage is refused by its own input check, not as a mismatch.
    assertError(go('interview', { ...host, codexEndpoint: 'local' }), 'MISSING', 2)
    // An endpoint the config lacks refuses `start` before the state directory exists.
    assertError(go('start', { request: 'A reading list', codexEndpoint: 'ghost' }), 'ENDPOINT_UNKNOWN', 2)
    assert.equal(existsSync(c.stateDir), false, 'nothing was created')

    assertReport(go('start', { request: 'A reading list', codexEndpoint: 'local' }), { stateDir: c.stateDir, redacted: false })
    assert.match(readFileSync(record, 'utf8'), /^\{"provider":"codex@local:[0-9a-f]{12}"\}\n$/)
    assert.equal(statSync(record).mode & 0o777, 0o600)

    // The interview is a later step: each refusal comes before the host, with nothing created.
    refusedStage('interview', {}, 'ENDPOINT_MISMATCH')
    refusedStage('interview', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    writeEndpoints(tree, 'http://127.0.0.1:8080/v1')
    refusedStage('interview', { codexEndpoint: 'local' }, 'ENDPOINT_CHANGED')
    writeEndpoints(tree)
    const config = JSON.parse(readFileSync(join(tree, 'agent-config.json'), 'utf8'))
    delete config.codex.endpoints.local
    breakConfig(JSON.stringify(config), () => refusedStage('interview', { codexEndpoint: 'local' }, 'ENDPOINT_UNKNOWN'))
    breakConfig('{', () => refusedStage('interview', { codexEndpoint: 'local' }, 'AGENT_CONFIG_INVALID'))
    const recorded = readFileSync(record)
    writeFileSync(record, '{"provider":"codex"}\n')
    refusedStage('interview', { codexEndpoint: 'local' }, 'ENDPOINT_RECORD_INVALID')
    writeFileSync(record, recorded)
    assert.equal(existsSync(c.nativeRuns), false, 'no refusal made native-runs')

    stageOk('interview', { ...host, codexEndpoint: 'local' }, 'needs-human')
    assert.deepEqual(calls().map(call => call.role), ['extractor', 'questioner'])
    for (const call of calls()) assertEndpointCall(call, 'local')

    // The verbs that send nothing take no endpoint key.
    assertError(go('answer', { answers: [{ id: 'Q1', answer: 'SQLite' }], codexEndpoint: 'local' }), 'INVALID_ARGS', 1)
    assert.equal(go('answer', { answers: [{ id: 'Q1', answer: 'SQLite' }] }).code, 0)

    refusedStage('design', {}, 'ENDPOINT_MISMATCH')
    stageOk('design', { ...host, codexEndpoint: 'local' }, 'design-ready')
    refusedStage('backlog', { codexEndpoint: 'other' }, 'ENDPOINT_MISMATCH')
    stageOk('backlog', { ...host, codexEndpoint: 'local' }, 'backlog-ready')
    assert.deepEqual(calls().map(call => call.role), ['extractor', 'questioner', 'architect', 'advisor', 'slicer', 'advisor'])
    for (const call of calls()) assertEndpointCall(call, 'local')
    assert.equal(runs().length, 3, 'one run directory per stage that ran')

    // A refused restart (an unknown name) changes nothing; one on none clears the record, and the run is none.
    const request = readFileSync(join(c.stateDir, 'request.json'))
    assertError(go('start', { request: 'Another list', restart: true, codexEndpoint: 'ghost' }), 'ENDPOINT_UNKNOWN', 2)
    assert.deepEqual([readFileSync(join(c.stateDir, 'request.json')), readFileSync(record)], [request, recorded])
    assertReport(go('start', { request: 'Another list', restart: true }), { stateDir: c.stateDir, redacted: false })
    assert.equal(existsSync(record), false, 'none removes the earlier record')
    refusedStage('interview', { codexEndpoint: 'local' }, 'ENDPOINT_MISMATCH')
    const plain = calls().length
    stageOk('interview', host, 'needs-human')
    const unnamed = calls().slice(plain)
    assert.deepEqual(unnamed.map(call => call.role), ['extractor', 'questioner'])
    for (const call of unnamed) {
      assert.deepEqual(providerOverrides(call.argv), [], `${call.role}: the account's own provider`)
      assert.ok(!call.model.startsWith('local-'), `${call.role}: the codex block's model`)
    }
    assert.equal(existsSync(record), false, 'a later step never writes the record')
  })

  await test('G5.2b: the production root defines no endpoint: naming one is ENDPOINT_UNKNOWN with nothing created', () => {
    const c = makeRepo()
    assertError(cli('start', { repo: c.repo, request: 'A shelf', codexEndpoint: 'local' }), 'ENDPOINT_UNKNOWN', 2)
    assert.equal(existsSync(c.stateDir), false)
  })

  await test('G5.2b: in one process the stage\'s endpoint check, the host and the provider share one config read', () => {
    // So /blueprint has no window between its check and the host: a config edited after the check is not seen.
    const dir = realpathSync(mkdtempSync(join(WORK, 'one read ')))
    const tree = endpointTree(dir)
    const url = rel => JSON.stringify(pathToFileURL(join(tree, rel)).href)
    const probe = [
      `import { resolveRunEndpoint } from ${url('core/skills/native-runtime/run-endpoint.mjs')}`,
      `import { codexConfig } from ${url('core/skills/native-runtime/codex-selection.mjs')}`,
      `import { cachedAgentConfig } from ${url('scripts/agent-config.mjs')}`,
      `import { writeEndpoints } from ${JSON.stringify(pathToFileURL(join(ROOT, 'tests/endpoint-support.mjs')).href)}`,
      `const checked = resolveRunEndpoint('local').baseUrl`,
      `writeEndpoints(${JSON.stringify(tree)}, 'http://127.0.0.1:8080/v1')`,
      `console.log(JSON.stringify([checked, codexConfig().codex.endpoints.local.baseUrl, codexConfig === cachedAgentConfig]))`,
    ].join('\n')
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env: ENV, timeout: 60000 })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), [LOCAL_URL, LOCAL_URL, true])
  })
} finally {
  spawnSync('/bin/chmod', ['-R', 'u+rwx', WORK])
  rmSync(WORK, { recursive: true, force: true })
}
