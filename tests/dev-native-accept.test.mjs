// Host-run acceptance on the /dev Codex driver (graphs/dev/skills/dev/dev-host.mjs), end to end on the frozen
// fake codex. The acceptance-auditor leaf gets the {"acceptance":"host"} header; the host runs the JS test files a
// MET cites, keeps or downgrades the MET from the host result, and refuses a MET naming a JS test file it does not
// serve (trust rule A). Every cited test file is written into the repo by the test itself, never by a leaf.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { makeCase, setReplies, run, NEW, HAPPY, wire, calls, ledgerOf, assertReport, readJson, installFixture,
  prefixesFor, argsFile, cli } from './dev-native-support.mjs'
import { endpointTree } from './endpoint-support.mjs'

const AUDIT = evidence => ({ criteria: [{ id: 'AC1', status: 'MET', evidence }], behavior_changes_missing: [], owners: [] })
const PASSING = "import test from 'node:test'\ntest('greets', () => {\n  if (1 !== 1) throw Error('no')\n})\n"
const FAILING = "import test from 'node:test'\ntest('greets', () => {\n  throw Error('no')\n})\n"
const SUFFIX = ' | host: 1 cited test(s) passed on the host'

function put(c, rel, text, base = c.repo) {
  const path = join(base, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const audited = (c, evidence) => setReplies(c, { ...HAPPY, 'acceptance-auditor': wire(AUDIT(evidence)) })
const runDirOf = (c, report) => join(c.state, 'native-runs', report.invocationId)
function row(c, report) {
  const dir = join(runDirOf(c, report), 'checkpoints')
  return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => readJson(join(dir, name)))
    .find(r => r.binding.agentType === 'acceptance-auditor')
}
const evidenceDirs = (c, report) => readdirSync(runDirOf(c, report)).filter(name => name.startsWith('accept-evidence-'))
const count = (c, role) => calls(c).filter(call => call.role === role).length
const evidenceOf = c => ledgerOf(c).acceptance.criteria[0].evidence

await test('AC1: a cited passing test runs on the host and keeps its MET with the host suffix', async () => {
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', PASSING)
  audited(c, 'tests/greet.test.mjs:2')
  const report = assertReport(c, await run(c, NEW), 'done')
  assert.ok(evidenceOf(c).endsWith(SUFFIX), evidenceOf(c))
  const auditor = calls(c).find(call => call.role === 'acceptance-auditor')
  assert.ok(auditor.stdin.startsWith('{"acceptance":"host"}\n'), 'the auditor gets the host header')
  assert.ok(evidenceDirs(c, report).length > 0, 'the host ran the cited file')
  assert.ok(!row(c, report).completion.receipt.invocationId.startsWith('host-accept:'), 'the provider receipt is kept')
})

await test('AC2: an absolute in-repo citation is normalized, served and judged like a relative one', async () => {
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', PASSING)
  audited(c, join(c.repo, 'tests/greet.test.mjs') + ':2')
  assertReport(c, await run(c, NEW), 'done')
  assert.ok(!evidenceOf(c).includes(c.repo), evidenceOf(c))
  assert.ok(evidenceOf(c).endsWith(SUFFIX), evidenceOf(c))
})

await test('AC3: a cited test failing on the host downgrades the MET to one rework, then escalates', async () => {
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', FAILING)
  audited(c, 'tests/greet.test.mjs:2')
  assertReport(c, await run(c, NEW), 'escalate')
  const ledger = ledgerOf(c)
  assert.match(ledger.reason, /acceptance still failing after one rework/)
  assert.equal(count(c, 'implementer'), 2)
  assert.equal(count(c, 'acceptance-auditor'), 2)
  assert.deepEqual(ledger.history.find(h => h.node === 'accept').unmet, ['AC1'])
})

await test('AC4: a citation of a body line matches no declaration and escalates without rework', async () => {
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', PASSING)
  audited(c, 'tests/greet.test.mjs:3')
  const report = assertReport(c, await run(c, NEW), 'escalate')
  assert.equal(row(c, report).completion.code, 'HOST_ACCEPT_UNMATCHED')
  assert.equal(count(c, 'acceptance-auditor'), 1)
  assert.equal(count(c, 'implementer'), 1)
})

await test('AC5: a MET naming an unserved JS test file escalates before any test runs', async () => {
  const cases = [
    { evidence: () => 'tests/missing.test.mjs:2' },
    { evidence: c => join(c.dir, 'outside.test.mjs') + ':2', setup: c => put(c, 'outside.test.mjs', PASSING, c.dir) },
    { evidence: () => 'tests/missing.test.mjs:2|src/a.js:3' },
    { evidence: () => 'tests/missing.test.mjs-src/a.js:3' },
    { evidence: () => 'tests/greet.test.mjs:2 and tests/other.test.mjs passes',
      setup: c => { put(c, 'tests/greet.test.mjs', PASSING); put(c, 'tests/other.test.mjs', PASSING) } },
  ]
  for (const { evidence, setup } of cases) {
    const c = makeCase()
    setup?.(c)
    audited(c, evidence(c))
    const report = assertReport(c, await run(c, NEW), 'escalate')
    assert.equal(row(c, report).completion.code, 'HOST_ACCEPT_UNMATCHED', evidence(c))
    assert.deepEqual(evidenceDirs(c, report), [], evidence(c))
  }
})

await test('AC9: a .spec name and a __tests__ directory count as test files: served when runnable, else refused', async () => {
  const served = makeCase()
  put(served, 'tests/greet.spec.mjs', PASSING)
  audited(served, 'tests/greet.spec.mjs:2')
  const ran = assertReport(served, await run(served, NEW), 'done')
  assert.ok(evidenceOf(served).endsWith(SUFFIX), evidenceOf(served))
  assert.ok(evidenceDirs(served, ran).length > 0, 'the host ran the .spec file')
  // A vitest file with no package runner (no package.json, no install) refuses NO_RUNNER before any test runs.
  const refused = makeCase()
  put(refused, 'src/__tests__/greet.mjs', PASSING.replace("'node:test'", "'vitest'"))
  audited(refused, 'src/__tests__/greet.mjs:2')
  const report = assertReport(refused, await run(refused, NEW), 'escalate')
  const accept = row(refused, report)
  assert.equal(accept.completion.code, 'HOST_ACCEPT_NO_RUNNER')
  assert.match(readFileSync(join(runDirOf(refused, report), 'accept-' + accept.callId + '-refused.txt'), 'utf8'),
    /src\/__tests__\/greet\.mjs: no package\.json/)
  assert.deepEqual(evidenceDirs(refused, report), [])
})

// A package with a fake vitest 5: list writes the cited file (and any extra paths it is given) as vitest 5.1.1's
// `list --filesOnly --json` does; run marks that it ran, then writes the report, as the real one does.
const VITEST_TEST = "import { it } from 'vitest'\nit('greets', () => {})\n"
function vitestCase(report, { extra = [] } = {}) {
  const c = makeCase()
  put(c, '.gitignore', 'node_modules\n')
  put(c, 'server/package.json', '{"scripts":{"test":"vitest run"}}')
  put(c, 'server/node_modules/vitest/package.json', '{"name":"vitest","version":"5.1.1"}')
  put(c, 'server/node_modules/vitest/vitest.mjs', ["import { writeFileSync } from 'node:fs'",
    'const args = process.argv.slice(2), abs = args[args.length - 1]',
    "if (args[0] === 'list') {",
    "  const listed = [abs, ...(" + JSON.stringify(extra) + ").map(s => abs + s)].map(file => ({ file }))",
    "  writeFileSync(args.find(a => a.startsWith('--json=')).slice('--json='.length), JSON.stringify(listed))",
    '  process.exit(0)',
    '}',
    "writeFileSync(new URL('ran', import.meta.url), 'ran')",
    "const out = args.find(a => a.startsWith('--outputFile=')).slice('--outputFile='.length)",
    'const files = ' + JSON.stringify(report) + '.map(f => ({ ...f, name: abs }))',
    'const rows = files.flatMap(f => f.assertionResults), n = s => rows.filter(a => s.includes(a.status)).length',
    'writeFileSync(out, JSON.stringify({ numTotalTests: rows.length, numPassedTests: n(["passed"]), numFailedTests: n(["failed"]),' +
      ' numPendingTests: n(["skipped", "pending"]), numTodoTests: n(["todo"]), testResults: files }))',
    "process.exit(files.length === 1 && files[0].assertionResults.every(a => a.status === 'passed') ? 0 : 1)"].join('\n') + '\n')
  put(c, 'server/src/greet.test.js', VITEST_TEST)
  audited(c, 'server/src/greet.test.js:2')
  return c
}
const at2 = status => [{ status, assertionResults: [{ status, location: { line: 2, column: 1 }, ancestorTitles: [] }] }]

await test('AC17: a cited vitest test passing under the package vitest keeps its MET; a failure downgrades it', async () => {
  const c = vitestCase(at2('passed'))
  const report = assertReport(c, await run(c, NEW), 'done')
  assert.ok(evidenceOf(c).endsWith(SUFFIX), evidenceOf(c))
  assert.ok(evidenceDirs(c, report).length > 0, 'the host ran the cited vitest file')
  const failing = vitestCase(at2('failed'))
  assertReport(failing, await run(failing, NEW), 'escalate')
  assert.deepEqual(ledgerOf(failing).history.find(h => h.node === 'accept').unmet, ['AC1'])
  assert.equal(count(failing, 'implementer'), 2)
})

await test('AC18: a vitest file not collected, or with no per-test result, escalates and is never passed', async () => {
  for (const [report, code] of [[[], 'HOST_ACCEPT_NOT_COLLECTED'], [[{ status: 'failed', assertionResults: [] }], 'HOST_ACCEPT_NO_RESULT']]) {
    const c = vitestCase(report)
    const r = assertReport(c, await run(c, NEW), 'escalate')
    assert.equal(row(c, r).completion.code, code)
    assert.equal(count(c, 'implementer'), 1, code)
    assert.ok(evidenceDirs(c, r).length > 0, code)
  }
})

await test('AC19: vitest runs nothing when it would collect more than the cited file, or load a config git does not list', async () => {
  const ran = c => existsSync(join(c.repo, 'server/node_modules/vitest/ran'))
  // An ignored a.test.jsx beside the cited file matches vitest's substring filter: the list shows it, so nothing runs.
  const extra = vitestCase(at2('passed'), { extra: ['x'] })
  const r = assertReport(extra, await run(extra, NEW), 'escalate')
  assert.equal(row(extra, r).completion.code, 'HOST_ACCEPT_NOT_EXACT')
  assert.equal(count(extra, 'implementer'), 1)
  assert.equal(ran(extra), false, 'the run never started')
  // An ignored vitest.config.mjs would run as code in both the list and the run: discovery refuses before either.
  const config = vitestCase(at2('passed'))
  put(config, '.gitignore', 'node_modules\nserver/vitest.config.mjs\n')
  put(config, 'server/vitest.config.mjs', 'export default {}\n')
  const rc = assertReport(config, await run(config, NEW), 'escalate')
  assert.equal(row(config, rc).completion.code, 'HOST_ACCEPT_NO_RUNNER')
  assert.equal(ran(config), false)
  assert.deepEqual(evidenceDirs(config, rc), [])
  // Control: the same case with the config tracked runs and keeps its MET.
  const tracked = vitestCase(at2('passed'))
  put(tracked, 'server/vitest.config.mjs', 'export default {}\n')
  assertReport(tracked, await run(tracked, NEW), 'done')
  assert.equal(ran(tracked), true)
})

await test('AC10: a .js directory or basename inside a cited path and an acronym before Test are one served test', async () => {
  for (const rel of ['packages/chart.js/test/foo.test.mjs', 'tests/config.js.test.mjs', 'src/APITest.mjs']) {
    const c = makeCase()
    put(c, rel, PASSING)
    audited(c, rel + ':2')
    const report = assertReport(c, await run(c, NEW), 'done')
    assert.ok(evidenceOf(c).endsWith(SUFFIX), evidenceOf(c))
    assert.ok(evidenceDirs(c, report).length > 0, rel)
  }
})

await test('AC11: rule A is per MET: a bare mention escalates even when another MET cites the same file', async () => {
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', PASSING)
  const audit = { criteria: [{ id: 'AC1', status: 'MET', evidence: 'tests/greet.test.mjs:2' },
    { id: 'AC2', status: 'MET', evidence: 'tests/greet.test.mjs passes' }], behavior_changes_missing: [], owners: [] }
  setReplies(c, { ...HAPPY, 'acceptance-auditor': wire(audit) })
  const report = assertReport(c, await run(c, NEW), 'escalate')
  assert.equal(row(c, report).completion.code, 'HOST_ACCEPT_UNMATCHED')
  assert.deepEqual(evidenceDirs(c, report), [])
})

await test('AC12: test names with brackets, spaces or non-ASCII letters are served and run, never skipped', async () => {
  for (const rel of ['src/routes/[id].test.mjs', 'tests/a b.mjs', 'tests/ü.mjs', 'src/(group)/page.test.mjs']) {
    const c = makeCase()
    put(c, rel, PASSING)
    audited(c, '`' + rel + ':2`')
    const report = assertReport(c, await run(c, NEW), 'done')
    assert.ok(evidenceOf(c).endsWith(SUFFIX), rel + ': ' + evidenceOf(c))
    assert.ok(evidenceDirs(c, report).length > 0, rel)
  }
  const failing = makeCase()
  put(failing, 'src/routes/[id].test.mjs', FAILING)
  audited(failing, 'src/routes/[id].test.mjs:2')
  assertReport(failing, await run(failing, NEW), 'escalate')
  assert.deepEqual(ledgerOf(failing).history.find(h => h.node === 'accept').unmet, ['AC1'], 'the host ran it and it failed')
})

await test('AC13: a cited JS path git does not list escalates, test-shaped or not', async () => {
  for (const evidence of ['src/missing.js:3 is called', 'src/routes/[idx].test.mjs:2', 'tests/a b.mjs:2']) {
    const c = makeCase()
    put(c, 'src/routes/[id].test.mjs', PASSING)
    audited(c, evidence)
    const report = assertReport(c, await run(c, NEW), 'escalate')
    assert.equal(row(c, report).completion.code, 'HOST_ACCEPT_UNMATCHED', evidence)
    assert.deepEqual(evidenceDirs(c, report), [], evidence)
  }
})

await test('AC14: in a partial clone with its ignore files present, a MET citing a JS source line passes unchanged', async () => {
  const c = makeCase()
  const r = spawnSync('git', ['-C', c.repo, 'config', 'remote.origin.promisor', 'true'], { encoding: 'utf8', env: { PATH: c.bin, HOME: c.dir } })
  assert.equal(r.status, 0, r.stderr)
  put(c, 'src/greet.js', "export const greet = () => 'hi'\n\n\n")
  const evidence = 'tests/greet.test.ts:5 asserts greet(); implemented at src/greet.js:3'
  audited(c, evidence)
  const report = assertReport(c, await run(c, NEW), 'done')
  assert.equal(evidenceOf(c), evidence)
  assert.deepEqual(readdirSync(runDirOf(c, report)).filter(name => name.startsWith('accept-')), [])
})

await test('AC15: a listed name inside a longer cited listed name is part of it: the longer test is served and run', async () => {
  for (const [short, long] of [['tests/config.js', 'tests/config.js.test.mjs'], ['foo.test.js', 'foo.test.js-copy.test.js']]) {
    const c = makeCase()
    put(c, short, 'export const config = 1\n')
    put(c, long, PASSING)
    audited(c, long + ':2')
    const report = assertReport(c, await run(c, NEW), 'done')
    assert.ok(evidenceOf(c).endsWith(SUFFIX), long + ': ' + evidenceOf(c))
    assert.ok(evidenceDirs(c, report).length > 0, long)
  }
  // A snapshot sibling of another extension, named bare beside the cited test.
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', PASSING)
  put(c, 'tests/greet.test.mjs.snap', 'exports[`greet 1`] = `hi`\n')
  audited(c, 'tests/greet.test.mjs:2 matches the snapshot tests/greet.test.mjs.snap')
  const report = assertReport(c, await run(c, NEW), 'done')
  assert.ok(evidenceOf(c).endsWith(SUFFIX), evidenceOf(c))
  assert.ok(evidenceDirs(c, report).length > 0)
})

await test('AC16: evidence that could name too many paths escalates HOST_ACCEPT_TOO_MANY before git or any test runs', async () => {
  const c = makeCase()
  put(c, 'tests/greet.test.mjs', PASSING)
  audited(c, 'tests/greet.test.mjs:2 ' + Array.from({ length: 256 }, (_, i) => 'a' + i + '.js').join(' '))
  const report = assertReport(c, await run(c, NEW), 'escalate')
  const accept = row(c, report)
  assert.equal(accept.completion.code, 'HOST_ACCEPT_TOO_MANY')
  assert.match(readFileSync(join(runDirOf(c, report), 'accept-' + accept.callId + '-refused.txt'), 'utf8'), /too many possible paths/)
  assert.deepEqual(evidenceDirs(c, report), [])
})

await test('AC6: a MET naming no JS test file passes through unchanged and runs no test', async () => {
  for (const evidence of ['inert fixture assertion', 'pkg/a_test.go:3 passes', 'src/a.js:3 is called']) {
    const c = makeCase()
    put(c, 'tests/greet.test.mjs', PASSING)
    put(c, 'src/a.js', 'export const a = 1\n\n\n')
    audited(c, evidence)
    const report = assertReport(c, await run(c, NEW), 'done')
    assert.equal(evidenceOf(c), evidence)
    assert.deepEqual(evidenceDirs(c, report), [], evidence)
  }
})

await test('AC7: discovery failures map through the completion-code allowlist and save the refusal at 0600', async () => {
  const DECL = 'export async function candidates({ repo, paths }) {'
  const cases = [
    { code: 'HOST_ACCEPT_READ', message: 'Host acceptance refused: tests/greet.test.mjs: EACCES', expected: 'HOST_ACCEPT_READ' },
    { code: 'ENOENT', message: 'raw', expected: 'HOST_ACCEPT_FAILED' },
  ]
  for (const { code, message, expected } of cases) {
    const c = makeCase(), tree = endpointTree(c.dir)
    installFixture(tree)
    const file = join(tree, 'graphs/dev/skills/dev/host-accept.mjs')
    const source = readFileSync(file, 'utf8')
    assert.equal(source.split(DECL).length, 2, 'the candidates declaration occurs once')
    writeFileSync(file, source.replace(DECL, 'async function originalCandidates({ repo, paths }) {') +
      `\nexport async function candidates() { throw Object.assign(Error(${JSON.stringify(message)}), { code: ${JSON.stringify(code)} }) }\n`)
    put(c, 'tests/greet.test.mjs', PASSING)
    setReplies(c, { ...HAPPY, 'acceptance-auditor': wire(AUDIT('tests/greet.test.mjs:2')) }, prefixesFor(tree))
    const r = await cli(c, argsFile(c, { ...NEW, installationRoot: tree }), join(tree, 'graphs/dev/skills/dev/dev-native.mjs'))
    const report = assertReport(c, r, 'escalate')
    const accept = row(c, report)
    assert.equal(accept.completion.code, expected)
    if (expected !== 'HOST_ACCEPT_READ') continue
    const refused = join(runDirOf(c, report), 'accept-' + accept.callId + '-refused.txt')
    assert.equal(statSync(refused).mode & 0o777, 0o600)
    assert.equal(readFileSync(refused, 'utf8'), message)
  }
})

if (summary().fail) process.exitCode = 1
