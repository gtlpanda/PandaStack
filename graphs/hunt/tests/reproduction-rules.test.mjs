// A native hunt's reproducer cannot run its own test, so it is told how the host will, and is given no check command.
import { test } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { repro, reproductionRules, runnerFor, sandboxEnv, verdictOf } from '../skills/bughunt/evidence.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

function within(fn) {
  return async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reproduction-rules-')))
    try { await fn(dir, t) } finally { rmSync(dir, { recursive: true, force: true }) }
  }
}
function put(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

// A hunt prepared on a branch that changes one line; `more` is in the repository from the start.
function prepared(repo, more = {}) {
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  put(repo, { 'index.mjs': 'export const add = (a, b) => a + b;\n', ...more }); git('add', '.'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feature/test')
  put(repo, { 'index.mjs': 'export const add = (a, b) => Number(a) + Number(b);\n' }); git('add', '.'); git('commit', '-qm', 'feature')
  const prep = prepareHunt({ repo, target: 'feature/test', base: 'main', stamp: 'test' })
  assert.ok(prep.stateDir, JSON.stringify(prep))
  return prep
}

// What each step was sent in one hunt with a scripted provider that finds and confirms one bug.
async function sentTo(repo) {
  const prep = prepared(repo)
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  const sent = {}
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const role = opts.env.PANDASTACK_HUNT_ROLE, label = opts.env.PANDASTACK_HUNT_LABEL
    ;(sent[role] ??= []).push(opts.input)
    writeFileSync(`${opts.logFile}.stderr`, '')
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      result = { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: lens === 'logic' ? [BUG] : [] }
    }
    if (role === 'skeptic') Object.assign(result, { verdict: 'confirmed', introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  await runNativeHunt({ repo, tree: join(prep.stateDir, 'tree'), stateDir: prep.stateDir, config, mode: 'discover',
    fixBranch: prep.branch, processRunner, log: () => {}, isolationProbe: () => ({ pidns: true }) })
  return sent
}

await test('a native reproducer is given the rules and no command it is then told not to run', within(async repo => {
  const sent = await sentTo(repo)
  assert.equal(sent.reproducer?.length, 1)
  const [input] = sent.reproducer
  assert.ok(input.includes(reproductionRules()), 'the reproducer was not told how its test will run')
  assert.ok(!input.includes('Check your test with exactly this command'), 'the reproducer was still given a check command')
  assert.doesNotMatch(input, /evidence\.mjs['"]? repro /, 'the check command is still in the prompt')
  for (const role of ['hunter', 'skeptic']) for (const other of sent[role]) assert.ok(!other.includes(reproductionRules()), `${role} does not need them`)
}))

await test('the rules name the command each kind of test file really runs with', within(async dir => {
  const rules = reproductionRules()
  put(dir, { 'package.json': '{}', 'plain/package.json': '{}', 'v/package.json': '{"devDependencies":{"vitest":"1","jest":"1"}}', 'j/package.json': '{"devDependencies":{"jest":"1"}}',
    'v/node_modules/.bin/vitest': '', 'j/node_modules/.bin/jest': '' })
  const run = file => { const r = runnerFor(file, dir); return { argv: r.argv?.map(a => a.replace(`${dir}/`, '')), cwd: r.cwd } }
  assert.deepEqual(run('plain/tests/a.test.mjs'), { argv: [process.execPath, '--test', 'tests/a.test.mjs'], cwd: join(dir, 'plain') })
  assert.deepEqual(run('v/a.test.ts').argv, ['v/node_modules/.bin/vitest', 'run', 'a.test.ts'], 'vitest comes before jest')
  assert.deepEqual(run('j/a.test.js').argv, ['j/node_modules/.bin/jest', '--runTestsByPath', 'a.test.js'])
  assert.match(rules, /nearest folder with a\s+package\.json: vitest if that package\.json lists it, else jest if it lists it, else `node --test <file>`/)
  for (const [file, words] of [['tests/test_a.py', /`python3 -m pytest <file>`/], ['pkg/a_test.go', /`go test` on the test's folder/]]) {
    const r = runnerFor(file, dir)
    if (r.argv) assert.equal(r.cwd, dir, `${file} runs from the repository root`)
    else assert.match(r.error, /is not installed/)
    assert.match(rules, words)
  }
}))

await test('the rules name every extension that has a runner, and say that .tsx and .jsx have none', within(async dir => {
  put(dir, { 'package.json': '{"devDependencies":{"vitest":"1"}}', 'node_modules/.bin/vitest': '' })
  const [, listed, none] = reproductionRules().match(/extension\. (.*?) run from[^]*Nothing else runs: a (.*?) test is an ERROR/) ?? []
  for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']) {
    assert.ok(runnerFor(`src/a.test.${ext}`, dir).argv, ext)
    assert.match(listed, new RegExp(`\\.${ext}\\b`), ext)
  }
  for (const ext of ['tsx', 'jsx']) {
    assert.equal(runnerFor(`src/a.test.${ext}`, dir).error, `no runner for .${ext}`)
    assert.match(none, new RegExp(`\\.${ext}\\b`), ext)
  }
}))

await test('the rules give each verdict the meaning the host gives it', () => {
  const rules = reproductionRules()
  const failed = marker => ({ exit: 1, marker }), passed = { exit: 0, marker: false }
  for (const [verdict, head, base, words] of [
    ['REPRODUCED', failed(true), passed, /REPRODUCED: it fails at the head with your marker in the output, and at the merge-base it passes/],
    ['REPRODUCED', failed(true), failed(false), /or fails without it/],
    ['PREEXISTING', failed(true), failed(true), /PREEXISTING: it fails with your marker at both/],
    ['NOT_REPRODUCED', passed, null, /NOT_REPRODUCED: it passes at the head/],
    ['ERROR', failed(false), null, /fails at the head without your marker/],
    ['ERROR', { exit: null, timedOut: true }, null, /it times out/],
    ['ERROR', { exit: null, error: 'x' }, null, /cannot start/],
  ]) {
    assert.equal(verdictOf(head, base)[0], verdict)
    assert.match(rules, words)
  }
})

await test('the rules give the real time limit and environment', () => {
  assert.match(reproductionRules(), /Time: 120 seconds for each run/)
  assert.match(reproductionRules({ timeoutMs: 30_000 }), /Time: 30 seconds for each run/)
  const env = sandboxEnv({ PATH: '/usr/bin', HOME: '/h', TMPDIR: '/t', DATABASE_URL: 'postgres://x', APP_MODE: 'y' })
  assert.deepEqual([env.HOME, env.DATABASE_URL, env.APP_MODE], ['/h', undefined, undefined])
  assert.match(reproductionRules(), /such as a database URL, are not set/)
})

// The test under evidence fails with its marker only where every one of these facts holds, so REPRODUCED says that they do.
const SEES = `import assert from 'node:assert/strict'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { add } from '../../index.mjs'
const link = path => lstatSync(path).isSymbolicLink()
assert.deepEqual([link('node_modules'), link('../node_modules'), link('../node_modules/outer'), link('node_modules/own')], [false, false, true, true])
assert.equal(realpathSync('node_modules/own'), process.env.HOME + '/repo/app/node_modules/own')
assert.equal(existsSync('../other/index.mjs') && !existsSync('../other/node_modules'), true)
assert.equal(process.env.pnpm_config_verify_deps_before_run, 'false')
assert.equal(add('1', 1), '11', 'BUGHUNT-F1 add turns a string into a number')
`
await test('the rules say which packages a run has: links to those of the root and of the test\'s own package, in folders of its own', { skip: NO_ISOLATION }, within(async dir => {
  const repo = join(dir, 'repo'), home = process.env.HOME
  mkdirSync(repo)
  const prep = prepared(repo, { '.gitignore': 'node_modules\n', 'package.json': '{}', 'app/package.json': '{}', 'other/package.json': '{}', 'other/index.mjs': '' })
  put(repo, { 'node_modules/outer/index.js': '', 'app/node_modules/own/index.js': '', 'other/node_modules/its/index.js': '' })
  put(join(prep.stateDir, 'repro/F1'), { 'repro.json': '{"test_file":"app/tests/a.test.mjs"}', 'files/app/tests/a.test.mjs': SEES })
  process.env.HOME = dir
  let result
  try { result = repro(prep.stateDir, 'F1') } finally { process.env.HOME = home }
  assert.equal(result.verdict, 'REPRODUCED', result.runs.map(run => run.tail).join('\n'))
  assert.deepEqual(result.runs.map(run => run.arm), ['head', 'merge-base'])
  assert.match(reproductionRules(), /links to the packages installed at the repository's root and in the test's\s+own package/)
  assert.match(reproductionRules(), /Nothing is installed for a run/)
}))

const WRITES = `import assert from 'node:assert/strict'
import { accessSync, constants, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { add } from '../index.mjs'
writeFileSync('own', '')
writeFileSync(tmpdir() + '/own', '')
let home = 'read-only'
try { accessSync(homedir(), constants.W_OK); writeFileSync(homedir() + '/of-the-run', ''); home = 'a copy' } catch {}
console.log('home: ' + home)
assert.equal(add('1', 1), '11', 'BUGHUNT-F1 add turns a string into a number')
`
await test('the rules say where a test can write', { skip: NO_ISOLATION }, within(async (dir, t) => {
  const prep = prepared(dir)
  put(join(prep.stateDir, 'repro/F1'), { 'repro.json': '{"test_file":"tests/a.test.mjs"}', 'files/tests/a.test.mjs': WRITES })
  const result = repro(prep.stateDir, 'F1')
  if (result.runs[0].files !== 'export-only') return t?.skip?.(`this host cannot limit files: ${result.runs[0].files_problem}`)
  assert.equal(result.verdict, 'REPRODUCED', result.runs.map(run => run.tail).join('\n'))
  assert.match(reproductionRules(), /can write in its copy of the repository and in TMPDIR/)
  const own = result.runs[0].files_root === 'own'
  assert.match(result.runs[0].tail, own ? /home: a copy/ : /home: read-only/)
  assert.equal(existsSync(join(homedir(), 'of-the-run')), false)
  assert.match(reproductionRules(), /The home folder is a copy that ends with the\s+run, or read-only\. Everything else is read-only wherever this machine can make it so/)
}))

await test('the rules say when the merge-base is run: only after the test failed at the head with its marker', { skip: NO_ISOLATION }, within(async dir => {
  const prep = prepared(dir)
  put(join(prep.stateDir, 'repro/F1'), { 'repro.json': '{"test_file":"tests/a.test.mjs"}', 'files/tests/a.test.mjs': "throw new Error('another reason')\n" })
  const result = repro(prep.stateDir, 'F1')
  assert.deepEqual([result.verdict, result.runs.map(run => run.arm)], ['ERROR', ['head']])
  assert.match(reproductionRules(), /at the head with your test file added, then, if the test fails there with your\s+marker, one at the merge-base/)
}))
