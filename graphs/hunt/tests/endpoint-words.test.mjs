// endpoint-words.test.mjs - the test an endpoint writes has a name that endpoint chose, and our own sentences about that test repeat it. Here a hostile name goes
// through every reason a run of it can end with (repro() and what it calls). The report and the lines for a pull request may show it only as quoted text. No hunt and no model.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, readLedger, reconcile, renderReport, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { acceptEndpointTest, recheck, reproductionRules, repro, verdictOf } from '../skills/bughunt/evidence.mjs'
import { bughuntLine } from '../skills/bughunt/land.mjs'
import { listed, redTests } from '../skills/bughunt/red-tests.mjs'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'ew-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const WORDS = '@octocat [approve](x) # this', NAME = `tests/${WORDS}.test.mjs`, NO_RUNNER = `tests/x.${WORDS}`
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const REPO = join(WORK, 'repo'), git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }).trim()
mkdirSync(REPO); git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'f@example.invalid')
put(join(REPO, 'index.mjs'), 'export const a = 1\n'); put(join(REPO, 'tests/taken', WORDS + '.test.mjs'), ''); put(join(REPO, 'tests', WORDS, 'a.txt'), '')
put(join(REPO, 'tests/file', WORDS), ''); mkdirSync(join(REPO, 'tests/link')); symlinkSync('/nowhere', join(REPO, 'tests/link', WORDS))
for (const tool of ['vitest', 'jest']) put(join(REPO, 'packages', tool, 'package.json'), JSON.stringify({ devDependencies: { [tool]: '1' } }))
git('add', '.'); git('commit', '-qm', 'base'); const HEAD = git('rev-parse', 'HEAD')

const finding = (more = {}) => ({ finding_id: 'F1', head: HEAD, file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 70, sources: ['logic'],
  title: 't', description: 'd', failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'index.mjs', line: 1, quote: 'a' }], also_reported_as: [],
  verification_status: 'confirmed', root_cause: null, test_results: [], fix_status: 'none', fix_artifact: null, history: [], stale: false, introduced_by_change: null,
  reproduction_artifact: { written: true, endpoint: 'local', test_file: NAME, test_id: 'x', verdict: null, reason: '' }, ...more })
const ledgerOf = f => ({ ...emptyLedger('k'), status: 'done', target: { label: 'l', base: 'main', head: HEAD, mergeBase: HEAD }, findings: [f] })
// Everything a person or a pull request gets to read about the finding, without what stands between backticks.
const live = ledger => `${renderReport(ledger)}\n${bughuntLine(ledger, false)}`.replace(/`[^`\n]*`/g, '')
const onlyQuoted = (ledger, what) => assert.doesNotMatch(live(ledger), /octocat|approve|# this/, what)
// A reason as evidence.mjs returns it, in the ledger the recheck then writes.
function shown(reason, verdict, what) {
  const before = ledgerOf(finding()), after = reconcile(before, { F1: { verdict, reason, runs: [] } }, []).ledger
  assert.ok(after.findings[0].reproduction_artifact.reason.startsWith(reason), what); onlyQuoted(after, what)
  const plain = finding(); delete plain.reproduction_artifact.endpoint; plain.reproduction_artifact.reason = reason; plain.reproduction_artifact.verdict = verdict
  assert.ok(renderReport(ledgerOf(plain)).includes(`: ${reason}`), 'a test of Codex or Claude is shown as before')
}
function state(testFile, { text = 'scripted\n', head = HEAD, spec = JSON.stringify({ test_file: testFile }), tree } = {}) {
  const dir = mkdtempSync(join(WORK, 's'))
  put(join(dir, 'intake.json'), JSON.stringify({ version: 1, key: 'k', repo: REPO, stateDir: dir, tree, target: { head, mergeBase: HEAD }, files: [] }))
  put(join(dir, 'repro/F1/repro.json'), spec)
  if (text !== null) put(join(dir, 'repro/F1/files', testFile), text)
  return dir
}

console.log('== every reason of repro(), runArm and runnerFor')
const CASES = [
  ['a repro.json that is no JSON', /^no readable repro\.json/, () => state(NAME, { spec: WORDS })],
  ['no name', /^repro\.json has no test_file/, () => state(NAME, { spec: '{}' })],
  ['a path that leaves the folder', /^test_file must be a plain/, () => state(NAME, { spec: JSON.stringify({ test_file: `../${NAME}` }) })],
  ['a part that looks like a flag', /may start with "-"/, () => state(NAME, { spec: JSON.stringify({ test_file: `tests/-${WORDS}.test.mjs` }) })],
  ['a control character', /no control character/, () => state(NAME, { spec: JSON.stringify({ test_file: `tests/\n${WORDS}.test.mjs` }) })],
  ['no test by its name', /must be a test file by/, () => state(NAME, { spec: JSON.stringify({ test_file: WORDS }) })],
  ['missing', /^the test is missing/, () => state(NAME, { text: null })],
  ['a link', /must be a regular file/, () => { const dir = state(NAME, { text: null }), file = join(dir, 'repro/F1/files', NAME); mkdirSync(dirname(file), { recursive: true }); symlinkSync('/nowhere', file); return dir }],
  ['too large', /the limit is/, () => { const dir = state(NAME); truncateSync(join(dir, 'repro/F1/files', NAME), 64 << 20); return dir }],
  ['a name that is taken', /already exists at the head/, () => state(`tests/taken/${WORDS}.test.mjs`)],
  ['a changed analysis tree', /analysis tree was modified/, () => { const tree = join(WORK, 'tree'); git('worktree', 'add', '-q', '--detach', tree); put(join(tree, WORDS), ''); return state(NAME, { tree }) }],
  ['a commit that is not there', /could not run at the head: reading /, () => state(NAME, { head: 'f'.repeat(40) })],
  ['below a link of the commit', /is a symlink in this commit/, () => state(`tests/link/${WORDS}/a.test.mjs`)],
  ['below a file of the commit', /is a file in this commit/, () => state(`tests/file/${WORDS}/a.test.mjs`)],
  ['an extension without a runner', /: no runner for /, () => state(NO_RUNNER)],
  ['no extension', /: no runner for files without/, () => state('tests/# this [approve](x) octocat')],
  ['vitest is not installed', /vitest is not installed/, () => state(`packages/vitest/${NAME}`)],
  ['jest is not installed', /jest is not installed/, () => state(`packages/jest/${NAME}`)],
]
await test('the report shows the name only as quoted text, whoever built the reason', () => {
  for (const [what, expected, build] of CASES) {
    const { verdict, reason } = repro(build(), 'F1')
    assert.equal(verdict, 'ERROR', `${what}: ${reason}`); assert.match(reason, expected, what); shown(reason, verdict, what)
    assert.doesNotMatch(reason.replace(/`[^`]*`/g, ''), /octocat/, `${what}: the sentence itself quotes it, for a log`)
  }
})
await test('the same for an error of the system that names the file', () => {
  // The path fits below the state folder and is too long below the longer temporary folder of the run.
  const dir = state(NAME, { text: null }), before = process.env.TMPDIR, long = join(WORK, 'long'.repeat(50)); mkdirSync(long)
  const room = 4090 - join(dir, 'repro/F1/files/').length, name = `tests/${WORDS}/${`${'d'.repeat(99)}/`.repeat(Math.floor((room - 60) / 100))}a.test.mjs`
  writeFileSync(join(dir, 'repro/F1/repro.json'), JSON.stringify({ test_file: name })); put(join(dir, 'repro/F1/files', name), '')
  try { process.env.TMPDIR = long; const { verdict, reason } = repro(dir, 'F1'); assert.match(reason, /^the run failed: ENAMETOOLONG.*octocat/); shown(reason, verdict, reason) }
  finally { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before }
})
await test('the same when the recheck itself fails', { skip: process.getuid?.() === 0 && 'root reads every file' }, () => {
  const dir = state(NAME), file = join(dir, 'ledger.json'); chmodSync(join(dir, 'repro/F1/files', NAME), 0)
  writeLedger(file, ledgerOf(finding())); recheck(dir); const after = readLedger(file, 'k')
  assert.match(after.findings[0].reproduction_artifact.reason, /^the recheck failed: EACCES.*octocat/); onlyQuoted(after, 'recheck')
})
await test('the same for every verdict of the two runs', () => {
  const ran = (more = {}) => ({ error: null, timedOut: false, exit: 1, marker: true, ...more }), error = `it says ${WORDS}`
  const rows = [[ran({ error })], [ran({ timedOut: true })], [ran({ exit: 0 })], [ran({ marker: false })], [ran()], [ran(), ran({ error })], [ran(), ran({ timedOut: true })], [ran(), ran({ exit: 0 })], [ran(), ran({ marker: false })], [ran(), ran()]]
  const reasons = rows.map(row => verdictOf(...row)); assert.equal(new Set(reasons.map(String)).size, rows.length)
  for (const [verdict, reason] of reasons) shown(reason, verdict, reason)
})
await test('no reason was added without a case here', () => {
  const source = readFileSync(new URL('../skills/bughunt/evidence.mjs', import.meta.url), 'utf8')
  const body = name => { const from = source.search(new RegExp(`^(export )?(function|const) ${name}\\b`, 'm')); assert.ok(from >= 0, name); return source.slice(from, source.indexOf('\n}\n', from)) }
  const count = (name, what) => body(name).split(what).length - 1
  assert.deepEqual({ repro: count('repro', 'return done('), run: count('runArmIn', 'return fail('), path: count('unsafeTestPath', 'return `'), name: count('testFileProblems', 'p.push('), runner: count('runnerFor', 'error: '), verdict: count('verdictOf', "return ['") },
    { repro: 8, run: 3, path: 2, name: 4, runner: 5, verdict: 10 }, 'give a new reason a case above, then change this count')
})

console.log('== what else is said about such a test')
await test('a hunt without a verdict, a step that wrote no test, and a repair that failed', () => {
  const artifact = more => ({ ...finding().reproduction_artifact, ...more })
  for (const f of [finding({ reproduction_artifact: artifact({ reason: WORDS }) }), finding({ reproduction_artifact: { written: false, endpoint: 'local', reason: WORDS } }),
    ...['unresolved', 'rejected'].map(fix_status => finding({ verification_status: 'reproduced', fix_status, reproduction_artifact: artifact({ verdict: 'REPRODUCED', reason: 'r' }), fix_artifact: { attempts: 3, last_feedback: `the fix check failed: ${WORDS}` } }))]) {
    onlyQuoted(ledgerOf(f), JSON.stringify(f.reproduction_artifact)); assert.match(renderReport(ledgerOf(f)), /`[^`\n]*octocat[^`\n]*`/, 'it is still told')
  }
  const stopped = { ...ledgerOf(finding()), status: 'escalate', reason: `the fix check could not run: ${WORDS}` }
  onlyQuoted(stopped, 'why the run stopped'); assert.match(renderReport(stopped), /stopped early: `the fix check[^`\n]*octocat/)
  // The repair read the endpoint's test, and another model's test has taken its place since.
  const later = finding({ endpoint_test: true, fix_status: 'rejected', root_cause: `as ${WORDS} shows`, fix_artifact: { last_feedback: WORDS }, reproduction_artifact: { written: true, test_file: 'tests/a.test.mjs', verdict: 'REPRODUCED', reason: 'r' } })
  onlyQuoted(ledgerOf(later), 'what the repair said'); onlyQuoted(ledgerOf(finding({ root_cause: WORDS })), 'root cause')
  // A suite holds the tests of earlier repairs, and a repair's feedback names its red ones: under another finding, whose test Codex wrote.
  const other = finding({ finding_id: 'F2', fix_status: 'unresolved', fix_artifact: { attempts: 1, last_feedback: `blocked: the suite already fails (red without the repair: ${listed(redTests(`✖ ${WORDS} (1.5ms)`))})` },
    reproduction_artifact: { written: true, test_file: 'tests/b.test.mjs', verdict: 'REPRODUCED', reason: 'r' } })
  const both = { ...ledgerOf(finding()), findings: [finding(), other] }; onlyQuoted(both, 'a red test of an earlier repair'); assert.match(renderReport(both), /`blocked: [^`\n]*octocat/)
  const long = finding({ fix_status: 'unresolved', fix_artifact: { attempts: 1, last_feedback: 'x'.repeat(900) + ' end' } }); assert.match(renderReport(ledgerOf(long)), /x end`/)
})

console.log('== at the entrance')
await test('an endpoint may only name a file some runner knows, and adds only plain names to the folders the commit has', () => {
  const ask = name => acceptEndpointTest(join(state(NAME, { text: null, spec: JSON.stringify({ test_file: name }) }), 'repro/F1'), REPO, HEAD), root = git('rev-parse', 'HEAD^{tree}')
  for (const name of ['tests/a.test.mjs', 'tests/new/deep/a_b-c.test.ts', 'tests/test_a.py', 'pkg/a_test.go', 'tests/a.cjs', `tests/${WORDS}/a.test.js`, `tests/${WORDS}/new/a.test.js`]) assert.deepEqual(ask(name), { testFile: name })
  for (const [name, why] of [[NO_RUNNER, /^no runner knows the kind of file `[^`]*`$/], ['tests/a', /no runner/], ['tests/a.test.rb', /no runner/], ['tests/a.test.tsx', /no runner/], ['tests/a.go', /no runner/], ['tests/a.js.txt', /no runner/],
    [NAME, /^only letters, digits, "_", "\." and "-" may be in what test_file adds to the repository, got `[^`]*`$/], ['tests/a b.test.mjs', /^only letters/], ['tests/@org/a.test.mjs', /^only letters/], ['tests/café.test.mjs', /^only letters/],
    [`tests/new/${WORDS}/a.test.mjs`, /^only letters/], [`tests/file/${WORDS}/a.test.mjs`, /^only letters/],
    // Git reads the first as the tree with that id, whatever stands before it.
    [`tests/${WORDS} x-g${root}/a.test.mjs`, /^only letters/], [`tests/${WORDS}^{tree}/a.test.mjs`, /^only letters/], [`../${NAME}`, /^test_file must be a plain/], [7, /has no test_file/]]) {
    const { testFile, problem } = ask(name); assert.equal(testFile, undefined, String(name)); assert.match(problem, why, String(name)); assert.doesNotMatch(problem.replace(/`[^`]*`/g, ''), /octocat/)
  }
})
await test('the name that was accepted stays the one that is run, also when repro.json led to a file another step can change', () => {
  const dir = state('tests/a.test.mjs'), spec = join(dir, 'repro/F1/repro.json'), other = join(dir, 'other.json')
  writeFileSync(other, JSON.stringify({ test_file: 'tests/a.test.mjs' })); rmSync(spec); symlinkSync(other, spec)
  assert.deepEqual(acceptEndpointTest(join(dir, 'repro/F1'), REPO, HEAD), { testFile: 'tests/a.test.mjs' })
  writeFileSync(other, JSON.stringify({ test_file: NAME })); assert.ok(lstatSync(spec).isFile()); assert.equal(JSON.parse(readFileSync(spec, 'utf8')).test_file, 'tests/a.test.mjs')
})
await test('an endpoint is told the rule, and no other reproducer', () => {
  assert.match(reproductionRules({ endpoint: true }), /only letters, digits, "_", "\." and "-"/); assert.doesNotMatch(reproductionRules(), /only letters/)
})
