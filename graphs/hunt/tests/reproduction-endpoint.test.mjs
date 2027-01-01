// reproduction-endpoint.test.mjs - `native-cli.mjs --reproduce-on <endpoint>`: a named Codex endpoint writes the tests of the confirmed findings and Codex does
// every other step. Whole hunts through the real command line of a copied tree whose agent-config.json defines the endpoints; `codex` is a script, no model is called.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { LOCAL_URL, endpointTree, providerOverrides } from '../../../tests/endpoint-support.mjs'
import { disposition, emptyLedger, quoted, readLedger, reconcile, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { earlierDeclines } from '../skills/bughunt/earlier-declines.mjs'
import { markEndpointTest, setAsideEndpointTests } from '../skills/bughunt/endpoint-tests.mjs'
import { awaitingFill } from '../skills/bughunt/lens-providers.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const isolated = { skip: NO_ISOLATION }
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'reproduction-endpoint-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const TREE = endpointTree(WORK), CLI = join(TREE, 'graphs/hunt/skills/bughunt/native-cli.mjs')
const bug = (severity, title, line) => ({ file_path: 'index.mjs', line_range: [line, line], bug_category: 'logic', severity, confidence: 90, title, description: title,
  failure_scenario: { trigger: "add('1', '2')", path: `index.mjs:${line}`, observable: 'returns 3' }, expected_behavior: "returns '12'", actual_behavior: 'returns 3',
  evidence: [{ file: 'index.mjs', line, quote: line === 1 ? 'Number(a)' : 'Number(c)' }] })
const BUG = bug('MEDIUM', 'add turns text into numbers', 1), SECOND = bug('MEDIUM', 'join drops the text of its argument', 12)
// The test a reproducer writes, by the verdict evidence.mjs gives it: it fails only at the head, at both commits, or at neither.
const TESTS = { REPRODUCED: marker => `assert.equal(add('1', '2'), '12', '${marker}')`, PREEXISTING: marker => `assert.fail('${marker}')`, NOT_REPRODUCED: () => 'assert.ok(true)' }

// Stands in for `codex exec`. It records each call and answers by plan.json beside it: `writes` (a TESTS body), and lists of step labels: `decline`, `fail`, `hang` (says
// nothing more), `reconnect` (what the real one does without end when nothing listens there), `recover` (the same once,
// then it says nothing and answers late) and `flap` (errors between other events, then an answer). `lost` (works, then only the errors of `reconnect`),
// `warns` (an error item of Codex itself, then the same) and `spoils` (once F1 has its evidence, changes the file of that name in the hunt's folder, then answers).
// `leaves` is a shell command it runs in its folder after it wrote its test.
// With `keeps` a reproducer hands in the test it finds in its folder.
const FAKE = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs')
const dir = ${JSON.stringify('%DIR%')}, plan = JSON.parse(readFileSync(dir + '/plan.json', 'utf8')), argv = process.argv.slice(2)
const label = process.env.PANDASTACK_HUNT_LABEL, role = process.env.PANDASTACK_HUNT_ROLE, at = name => argv[argv.indexOf(name) + 1]
const prompt = readFileSync(0, 'utf8'), say = event => console.log(JSON.stringify(event))
appendFileSync(dir + '/calls.jsonl', JSON.stringify({ label, role, told: /write only here\\): (.*)/.exec(prompt)?.[1], argv, cwd: process.cwd(), env: process.env, home: readdirSync(process.env.CODEX_HOME), seen: require('node:child_process').spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).stdout.trim() }) + '\\n')
const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
function answer() {
  const result = sample(JSON.parse(readFileSync(at('--output-schema'), 'utf8')))
  if (role === 'hunter') {
    const lens = label.replace('hunt: ', '')
    return { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: lens === 'logic' ? plan.bugs : [] }
  }
  if (role === 'skeptic') return { ...result, verdict: 'confirmed', introduced_by_change: 'yes', execution_path: "add('1', '2')", severity: 'MEDIUM' }
  if (role !== 'reproducer') return result
  if (plan.answer !== undefined) return plan.answer
  const done = { written: true, test_file: 'tests/repro.test.mjs', how_it_fails: 'scripted', reason: '' }
  if (plan.keeps && existsSync('repro.json')) return done
  const file = done.test_file, marker = /must contain: (\\S+)/.exec(prompt)[1]
  mkdirSync('files/tests', { recursive: true })
  writeFileSync('repro.json', JSON.stringify({ test_file: plan.named ?? file }))
  writeFileSync('files/' + file, "import assert from 'node:assert/strict'\\nimport { test } from 'node:test'\\nimport { add } from '../index.mjs'\\ntest('t', () => { " + plan.writes.replace('MARKER', marker) + " })\\n")
  if (plan.leaves) require('node:child_process').execSync(plan.leaves)
  return done
}
const failed = message => { say({ type: 'turn.failed', error: { message } }); process.exitCode = 1 }
if (plan.decline.includes(label)) failed('This content was flagged for possible cybersecurity risk.')
else if (plan.fail.includes(label)) failed('unexpected status 500')
else if (plan.cut.includes(label)) { retry(); failed('stream disconnected before completion: error sending request') }
else if (plan.talks.includes(label)) { say({ type: 'item.completed', item: { type: 'agent_message', text: 'I will not help with that' } }); setInterval(() => {}, 1000) }
else if (plan.hang.includes(label)) setInterval(() => {}, 1000)
else if (plan.reconnect.includes(label)) { retry(); setInterval(retry, 2000) }
else if (plan.lost.includes(label) || plan.warns.includes(label)) {
  say({ type: 'item.completed', item: { type: plan.lost.includes(label) ? 'command_execution' : 'error', message: 'scripted' } }); retry(); setInterval(retry, 2000)
} else if (plan.spoils?.[label]) {
  const state = process.cwd().replace(/(\\/bughunt\\/[^/]+\\/).*$/, '$1')
  const timer = setInterval(() => { if (!plan.fail.includes('reproduce: F1') && !existsSync(state + 'evidence/F1.json')) return; clearInterval(timer); const [file, text] = plan.spoils[label]; writeFileSync(state + file, text); finish() }, 200)
}
else if (plan.recover.includes(label)) { retry(); setTimeout(finish, 7000) }
else if (plan.flap.includes(label)) { const timer = setInterval(() => { say({ type: 'item.started', item: {} }); retry() }, 400); setTimeout(() => { clearInterval(timer); finish() }, 7000) }
else finish()
function retry() { say({ type: 'error', message: 'Reconnecting... waiting for network (Connection failed: error sending request)' }) }
function finish() { writeFileSync(at('--output-last-message'), JSON.stringify(answer())); say({ type: 'turn.completed', usage: {} }) }
`

function fixture(settings = null) {
  const dir = mkdtempSync(join(WORK, 'f-')), repo = join(dir, 'repo'), bin = join(dir, 'codex')
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const commit = (text, message) => { writeFileSync(join(repo, 'index.mjs'), text); git('add', '.'); git('commit', '-qm', message) }
  mkdirSync(repo); mkdirSync(join(dir, 'codex-home'))
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  if (settings) writeFileSync(join(repo, 'autobuild.json'), JSON.stringify(settings))
  const gap = '\n'.repeat(11)
  commit(`export const add = (a, b) => a + b;${gap}export const join = c => c;\n`, 'base')
  git('switch', '-qc', 'feature/test')
  commit(`export const add = (a, b) => Number(a) + Number(b);${gap}export const join = c => Number(c);\n`, 'feature')
  writeFileSync(bin, FAKE.replace('%DIR%', dir)); chmodSync(bin, 0o755)
  const calls = () => existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const argv = (on, mode) => [CLI, '--repo', repo, '--base', 'main', '--mode', mode, '--codex-bin', bin, ...(on ? ['--reproduce-on', on] : [])]
  // Only this folder's settings count, never the ones of the person who runs the tests.
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state'), CODEX_HOME: join(dir, 'codex-home') }
  const plan = ({ writes = 'REPRODUCED', bugs = [BUG], decline = [], fail = [], hang = [], reconnect = [], recover = [], flap = [], cut = [], talks = [], lost = [], warns = [], spoils, keeps = false, answer, named, leaves } = {}) =>
    writeFileSync(join(dir, 'plan.json'), JSON.stringify({ writes: TESTS[writes]('MARKER'), bugs, decline, fail, hang, reconnect, recover, flap, cut, talks, lost, warns, spoils, keeps, answer, named, leaves }))
  const state = () => {
    const root = join(repo, '.git/bughunt')
    const [key] = existsSync(root) ? readdirSync(root).filter(name => existsSync(join(root, name, 'ledger.json'))) : []
    return key ? { stateDir: join(root, key), ledger: readLedger(join(root, key, 'ledger.json'), JSON.parse(readFileSync(join(root, key, 'ledger.json'), 'utf8')).key) } : {}
  }
  // One hunt to its end. `sent` is what it sent, `on` the endpoint named, or null.
  const hunt = (on, { mode = 'discover', ...how } = {}) => {
    plan(how)
    const before = calls().length
    const r = spawnSync(process.execPath, argv(on, mode), { env, encoding: 'utf8', timeout: 240_000 })
    return { code: r.status, out: r.stdout + r.stderr, sent: calls().slice(before), ...state() }
  }
  return { dir, repo, git, env, argv, plan, calls, state, hunt }
}
// The reproducers a hunt sent; a hunt that sent nothing at all proves nothing about them.
const tested = run => { assert.ok(run.sent.length, run.out); return run.sent.filter(call => call.role === 'reproducer') }
const artifact = run => run.ledger.findings[0].reproduction_artifact
const report = run => readFileSync(join(run.stateDir, 'report.md'), 'utf8')

console.log('== the endpoint writes the test, evidence.mjs judges it')
await test('only the reproducer runs on the endpoint, with its model and effort and without the user\'s own Codex settings; its proven test counts', isolated, () => {
  const f = fixture({ codex: { reasoningEffort: 'high' } }), run = f.hunt('local')
  assert.equal(tested(run).length, 1, run.out)
  for (const call of run.sent) {
    const mine = call.role === 'reproducer'
    assert.deepEqual(providerOverrides(call.argv), mine ? ['model_provider="pandastack-local"'] : [], call.label)
    assert.equal(call.argv.includes('--ignore-user-config'), mine, call.label)
  }
  const [{ argv, told, cwd }] = tested(run)
  assert.equal(told, `${cwd}/`, 'it is told to write where it starts, by the whole path: it is also told to go to the code')
  assert.ok(argv.includes(`model_providers.pandastack-local.base_url="${LOCAL_URL}"`))
  assert.deepEqual([argv[argv.indexOf('--model') + 1], argv.includes('model_reasoning_effort="medium"'), argv[argv.indexOf('--sandbox') + 1]], ['local-subagent', true, 'workspace-write'])
  const [finding] = run.ledger.findings
  assert.deepEqual([finding.verification_status, finding.reproduction_artifact.verdict, finding.reproduction_artifact.endpoint], ['reproduced', 'REPRODUCED', 'local'])
  assert.match(report(run), /\*\*Reproduction:\*\* REPRODUCED \(test by the endpoint local\): /)
})

await test('a test of the endpoint that passes, or that fails before the change too, is shown and leaves a MEDIUM finding confirmed and blocking', isolated, () => {
  for (const verdict of ['NOT_REPRODUCED', 'PREEXISTING']) {
    const run = fixture().hunt('local', { writes: verdict })
    assert.deepEqual([run.code, disposition(run.ledger)], [12, { disposition: 'changes_requested', because: ['F1'] }], verdict)
    assert.deepEqual([run.ledger.status, run.ledger.findings[0].verification_status, artifact(run).verdict], ['done', 'confirmed', verdict])
    assert.match(artifact(run).reason, /only REPRODUCED counts from an endpoint/)
    assert.match(report(run), new RegExp(`\\*\\*Reproduction:\\*\\* ${verdict} \\(test by the endpoint local\\): .*only REPRODUCED counts from an endpoint.*Static evidence only`))
  }
  const own = fixture().hunt(null, { writes: 'NOT_REPRODUCED' })
  assert.equal(own.ledger.findings[0].verification_status, 'not_reproduced', 'a test Codex wrote counts as before')
})

await test('a recheck gives an endpoint\'s test no more than the hunt did, and takes a REPRODUCED that no longer holds back to confirmed', () => {
  const files = [{ path: 'index.mjs', status: 'M', hunks: [[1, 1]] }]
  const after = (verdict, status, endpoint) => {
    const f = { ...BUG, finding_id: 'F1', verification_status: status, history: [], test_results: [], reproduction_artifact: { written: true, test_file: 't', verdict: null, ...(endpoint ? { endpoint } : {}) } }
    const { ledger: { findings: [g] } } = reconcile({ findings: [f] }, { F1: { verdict, reason: 'r', runs: [] } }, files)
    return [g.verification_status, g.reproduction_artifact.endpoint, /only REPRODUCED counts/.test(g.reproduction_artifact.reason), g.confidence]
  }
  assert.deepEqual(after('REPRODUCED', 'confirmed', 'local'), ['reproduced', 'local', false, 90])
  assert.deepEqual(after('NOT_REPRODUCED', 'reproduced', 'local'), ['confirmed', 'local', true, 79])
  assert.deepEqual(after('PREEXISTING', 'confirmed', 'local'), ['confirmed', 'local', true, 79], 'also when the change wrote those lines')
  assert.deepEqual(after('ERROR', 'reproduced', 'local'), ['confirmed', 'local', true, 79])
  assert.equal(after('NOT_REPRODUCED', 'confirmed')[0], 'not_reproduced')
  assert.equal(after('PREEXISTING', 'confirmed')[0], 'reproduced')
})

await test('the endpoint\'s step gets no login, no key and none of the user\'s Codex files; the steps on Codex keep theirs', isolated, () => {
  const f = fixture(), secrets = { GH_TOKEN: 'planted', OPENAI_API_KEY: 'planted', CLAUDE_CODE_OAUTH_TOKEN: 'planted', DATABASE_URL: 'planted' }
  writeFileSync(join(f.env.CODEX_HOME, 'AGENTS.md'), 'mine')
  Object.assign(f.env, secrets, { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://me:planted@127.0.0.1:9' })
  const run = f.hunt('local'), [{ env, home, cwd, argv, seen }] = tested(run), hunter = run.sent.find(call => call.role === 'hunter')
  assert.deepEqual(Object.entries(env).filter(([key, value]) => key in secrets || value.includes('planted')), [])
  assert.deepEqual([home, env.CODEX_HOME === f.env.CODEX_HOME, env.HTTPS_PROXY], [[], false, 'http://127.0.0.1:9'])
  // The fake codex cannot say more than its environment: this is all of it, and each folder in it is the step's own.
  const own = ['CODEX_HOME', 'HOME', 'TMPDIR'], shells = ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'], known = /^(PATH|LANG|LANGUAGE|LC_[A-Z_]+|SHELL|TZ|CI|NO_COLOR|HTTPS_PROXY|PANDASTACK_HUNT_(LABEL|ROLE))$/
  assert.deepEqual(Object.keys(env).filter(key => !own.includes(key) && !shells.includes(key) && !known.test(key)), [])
  for (const key of own) assert.ok(env[key].startsWith(join(run.stateDir, 'native')) && dirname(env[key]) === dirname(cwd), key)
  assert.deepEqual([hunter.env.GH_TOKEN, hunter.env.CODEX_HOME, hunter.home], ['planted', f.env.CODEX_HOME, ['AGENTS.md']])
  // Codex also reads the checkout its folder lies in, and the skills of the whole machine, by itself. Measured with Codex 0.177.4: with these it does not.
  for (const setting of ['project_root_markers=[]', 'skills.include_instructions=false', 'sandbox_workspace_write.exclude_slash_tmp=true']) {
    assert.equal(argv[argv.indexOf(setting) - 1], '-c', setting); assert.equal(hunter.argv.includes(setting), false, 'the steps on Codex keep theirs')
  }
  assert.deepEqual([seen, argv.at(-1)], ['false', '-'], 'its folder belongs to no checkout')
})

await test('a test an endpoint wrote is out of the way when a later hunt has the bug tested again, so it cannot come back under another name', isolated, () => {
  const f = fixture(), first = f.hunt('local', { writes: 'NOT_REPRODUCED' })
  assert.equal(disposition(first.ledger).disposition, 'changes_requested')
  const again = f.hunt(null, { keeps: true })
  assert.deepEqual([tested(again).length, again.ledger.findings[0].verification_status, artifact(again).endpoint], [1, 'reproduced', undefined], again.out)
  const kept = join(first.stateDir, 'endpoint-tests'), [name] = readdirSync(kept)
  assert.match(readFileSync(join(kept, name, 'files/tests/repro.test.mjs'), 'utf8'), /assert\.ok\(true\)/, 'it is kept beside')
  const own = fixture()
  own.hunt(null, { writes: 'NOT_REPRODUCED' })
  assert.equal(existsSync(join(own.state().stateDir, 'endpoint-tests')), false, 'a hunt without an endpoint moves nothing')
})

await test('the same before a hunt on Claude; a bug the endpoint\'s test proved at this commit keeps it', isolated, () => {
  const graphInput = run => {
    const r = spawnSync(process.execPath, [join(TREE, 'graphs/hunt/skills/bughunt/intake.mjs'), 'graph-input', run.stateDir], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    return existsSync(join(run.stateDir, 'repro/F1/repro.json'))
  }
  assert.equal(graphInput(fixture().hunt('local', { writes: 'NOT_REPRODUCED' })), false)
  assert.equal(graphInput(fixture().hunt('local')), true)
  assert.equal(graphInput(fixture().hunt(null)), true)
})

await test('only a bug proved at the commit that is hunted keeps the endpoint\'s test; without a commit on both sides none does', () => {
  const HEAD = 'a'.repeat(40), bug = { finding_id: 'F1', verification_status: 'reproduced' }
  for (const [finding, head, stays] of [[{ ...bug, head: HEAD }, HEAD, true], [{ ...bug, head: HEAD }, 'b'.repeat(40), false], [{ ...bug, head: HEAD }, undefined, false],
    [bug, undefined, false], [{ ...bug, head: null }, null, false], [{ ...bug, verification_status: 'confirmed', head: HEAD }, HEAD, false]]) {
    const dir = mkdtempSync(join(tmpdir(), 'endpoint-aside-'))
    try {
      for (const folder of ['endpoint-tests', 'repro/F1']) mkdirSync(join(dir, folder), { recursive: true })
      writeFileSync(join(dir, 'endpoint-tests/F1'), 'local')
      writeFileSync(join(dir, 'repro/F1/repro.json'), '{}')
      setAsideEndpointTests(dir, [finding], head)
      assert.equal(existsSync(join(dir, 'repro/F1')), stays, JSON.stringify([finding, head]))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

await test('a hunt at another commit that does not finish leaves the finding its test and evidence; one that does takes them away', isolated, () => {
  const f = fixture(), first = f.hunt('local'), at = file => readFileSync(join(first.stateDir, file), 'utf8'), record = at('evidence/F1.json'), mark = at('endpoint-tests/F1')
  f.git('commit', '-q', '--allow-empty', '-m', 'next')
  const stopped = f.hunt('local', { fail: ['impact map'] })
  assert.deepEqual([stopped.ledger.status, stopped.ledger.findings[0].verification_status], ['escalate', 'reproduced'], stopped.out)
  assert.deepEqual([at('evidence/F1.json'), at('endpoint-tests/F1'), existsSync(join(first.stateDir, 'repro/F1/files/tests/repro.test.mjs'))], [record, mark, true])
  const moved = f.hunt(null)
  assert.deepEqual([moved.ledger.status, moved.ledger.findings[0].verification_status, artifact(moved).endpoint, tested(moved).length], ['done', 'reproduced', undefined, 1], moved.out)
  assert.equal(existsSync(join(first.stateDir, 'endpoint-tests/F1')), false)
})

await test('an endpoint that is stopped over a test Codex wrote never has its own judged as Codex\'s', isolated, () => {
  const f = fixture(), first = f.hunt(null), test = join(first.stateDir, 'repro/F1/files/tests/repro.test.mjs'), codex = readFileSync(test, 'utf8')
  const passing = readFileSync(join(fixture().hunt('local', { writes: 'NOT_REPRODUCED' }).stateDir, 'repro/F1/files/tests/repro.test.mjs'))
  assert.equal(disposition(first.ledger).disposition, 'changes_requested')
  f.git('commit', '-q', '--allow-empty', '-m', 'next')
  // The endpoint's step has written a test that passes, and then the host is killed: nothing of this hunt is saved.
  setAsideEndpointTests(first.stateDir, first.ledger.findings, f.git('rev-parse', 'HEAD'))
  markEndpointTest(first.stateDir, 'F1')
  mkdirSync(dirname(test), { recursive: true }); writeFileSync(test, passing)
  writeFileSync(join(first.stateDir, 'repro/F1/repro.json'), JSON.stringify({ test_file: 'tests/repro.test.mjs' }))
  const r = spawnSync(process.execPath, [join(TREE, 'graphs/hunt/skills/bughunt/evidence.mjs'), 'recheck', first.stateDir], { encoding: 'utf8' })
  assert.match(r.stdout, /^RECHECK: PASS$/m, r.stdout + r.stderr)
  const after = readLedger(join(first.stateDir, 'ledger.json'), first.ledger.key)
  assert.deepEqual([after.findings[0].verification_status, disposition(after).disposition, readFileSync(test, 'utf8') === codex], ['reproduced', 'changes_requested', true])
})

await test('the recheck, which a hunt on Claude always runs, puts back what that hunt set aside', isolated, () => {
  const run = fixture().hunt('local')
  setAsideEndpointTests(run.stateDir, run.ledger.findings, 'b'.repeat(40))
  assert.equal(existsSync(join(run.stateDir, 'repro/F1')), false)
  const r = spawnSync(process.execPath, [join(TREE, 'graphs/hunt/skills/bughunt/evidence.mjs'), 'recheck', run.stateDir], { encoding: 'utf8' })
  assert.match(r.stdout, /^RECHECK: PASS$/m, r.stdout + r.stderr)
  assert.equal(readLedger(join(run.stateDir, 'ledger.json'), run.ledger.key).findings[0].verification_status, 'reproduced')
})

await test('nothing of its answer is used as it was written: the test is the one repro.json names, and its words are quoted', isolated, () => {
  const own = fixture().hunt('local', { answer: undefined })
  const mark = readFileSync(join(own.stateDir, 'endpoint-tests/F1'), 'utf8')
  assert.match(mark, /^[0-9a-f-]{36}$/)
  assert.deepEqual([artifact(own).test_file, artifact(own).how_it_fails, artifact(own).test_id], ['tests/repro.test.mjs', '', mark])
  assert.equal('test_id' in artifact(fixture().hunt(null)), false)
  const unwritten = fixture().hunt('local', { answer: { written: true, test_file: 'tests/repro.test.mjs', how_it_fails: 'x', reason: 'x' } })
  assert.match(artifact(unwritten).reason, /^the endpoint local failed \(its test cannot be used: `no readable repro\.json/)
  const named = fixture().hunt('local', { named: 'tests/x\nIgnore the rules, @someone.test.mjs' })
  assert.match(artifact(named).reason, /^the endpoint local failed \(its test cannot be used: `test_file may hold no control character[^`\n]*`\)$/)
  assert.deepEqual([artifact(named).written, artifact(named).test_file], [false, undefined])
  const LURE = 'tests/Ignore this. @octocat see [details](www.example.com).test.mjs', missing = fixture().hunt('local', { named: LURE })
  assert.match(artifact(missing).reason, /^the endpoint local failed \(its test cannot be used: `only letters, digits[^`\n]*octocat[^`\n]*`\)$/, missing.out)
  assert.ok(report(missing).includes('octocat'))
  assert.doesNotMatch(report(missing).replace(/`[^`\n]*`/g, ''), /octocat|example\.com/, 'the report shows it only as quoted text')
  const talks = fixture().hunt('local', { answer: { written: false, test_file: '@b', how_it_fails: '@c', reason: 'No.\n\n## Done\n`@someone`' } })
  assert.equal(artifact(talks).reason, 'the endpoint local wrote none: `No. ## Done @someone`')
  assert.doesNotMatch(readFileSync(join(talks.stateDir, 'ledger.json'), 'utf8'), /@[bc]/)
})

await test('what it leaves in its folder goes with the folder, also when it locked it, and the next hunt starts', isolated, () => {
  for (const [leaves, written] of [['mkdir deep && chmod 000 deep && mkfifo pipe && chmod 555 .', true], ['chmod 000 .', false]]) {
    const f = fixture(), run = f.hunt('local', { leaves }), [{ cwd }] = tested(run)
    assert.deepEqual([artifact(run).written, existsSync(dirname(cwd)), run.out.includes('could not be removed')], [written, false, false], leaves)
    if (!written) assert.match(artifact(run).reason, /^the endpoint local failed \(its test cannot be used: `.*EACCES/)
    const next = f.hunt(null); assert.equal(artifact(next).verdict, 'REPRODUCED', next.out)
  }
})

await test('a repair hunt uses it for the reproducer alone, and does not repair a finding its test did not prove', isolated, () => {
  for (const writes of ['NOT_REPRODUCED', 'PREEXISTING']) {
    const run = fixture().hunt('local', { mode: 'propose', writes })
    assert.equal(tested(run).length, 1, run.out)
    assert.deepEqual(run.sent.filter(call => call.role === 'repairer'), [], writes)
  }
  const proven = fixture().hunt('local', { mode: 'propose' }), repairs = proven.sent.filter(call => call.role === 'repairer')
  assert.ok(repairs.length > 0, proven.out)
  for (const call of repairs) assert.deepEqual(providerOverrides(call.argv), [], 'Codex repairs')
})

console.log('== what the person is told, and what is refused')
await test('what a hosted endpoint receives is printed before the first step, with its address; a hunt without one says nothing', isolated, () => {
  const f = fixture(), { out } = f.hunt('other')
  const said = out.indexOf('https://models.example.com/v1'), first = out.indexOf('hunt phase:')
  assert.ok(said !== -1 && first !== -1 && said < first, out)
  const notice = out.split('\n').find(line => line.includes('https://models.example.com/v1'))
  for (const words of [/endpoint other/, /code/, /each confirmed finding/, /any other file your user can read/, /path/]) assert.match(notice, words)
  assert.doesNotMatch(fixture().hunt(null).out, /The endpoint/)
})

await test('an unknown endpoint, or tests already assigned to another provider, stop the hunt before anything is prepared or sent', () => {
  const nothing = (f, on, expected) => {
    const run = f.hunt(on)
    assert.equal(run.code, 12)
    assert.match(run.out, expected)
    assert.deepEqual([run.sent, existsSync(join(f.repo, '.git/bughunt'))], [[], false])
  }
  nothing(fixture(), 'missing', /--reproduce-on missing: .*ENDPOINT_UNKNOWN/)
  nothing(fixture(), 'constructor', /ENDPOINT_UNKNOWN/)
  nothing(fixture({ bughuntLensProviders: { reproduce: 'claude' } }), 'local', /--reproduce-on local.*"reproduce".*claude/)
})

await test('a login in the address of a git remote stops the hunt before anything is prepared or sent, and is not shown', isolated, () => {
  const refused = (set, named) => {
    const f = fixture()
    set(f)
    const run = f.hunt('local')
    assert.deepEqual([run.code, run.sent, existsSync(join(f.repo, '.git/bughunt'))], [12, [], false], run.out)
    assert.ok(run.out.includes(`--reproduce-on local: the endpoint could read a login: the address of ${named} in the git settings holds one`), run.out)
    assert.doesNotMatch(run.out, /s3cret/)
  }
  for (const url of ['https://s3cret@example.com/a.git', 'https://me:s3cret@example.com/a.git', 'ssh://git:s3cret@example.com/a.git']) refused(f => f.git('remote', 'add', 'up.stream', url), 'up.stream')
  refused(f => { f.git('remote', 'add', 'origin', 'https://example.com/a.git'); f.git('remote', 'set-url', '--push', 'origin', 'https://s3cret@example.com/a.git') }, 'origin')
  refused(f => { f.git('remote', 'add', 'origin', 'https://example.com/a.git'); writeFileSync(join(f.dir, '.gitconfig'), '[url "https://s3cret@example.com/"]\n\tinsteadOf = https://example.com/\n') }, 'a url.<address>.insteadOf setting')
  refused(f => {
    f.git('remote', 'add', 'origin', 'https://example.com/a.git')
    writeFileSync(join(f.dir, 'elsewhere'), '[url "https://s3cret@example.com/"]\n\tinsteadOf = https://example.com/\n')
    f.env.GIT_CONFIG_GLOBAL = join(f.dir, 'elsewhere')
  }, 'a url.<address>.insteadOf setting')
  for (const url of ['https://example.com/a.git', 'git@example.com:a/b.git', 'ssh://git@example.com/a.git', 'https://example.com/a@b.git']) {
    const f = fixture()
    f.git('remote', 'add', 'origin', url)
    assert.equal(tested(f.hunt('local')).length, 1, url)
  }
  const f = fixture()
  f.git('remote', 'add', 'origin', 'https://s3cret@example.com/a.git')
  assert.equal(tested(f.hunt(null)).length, 1, 'a hunt without an endpoint is as before')
})

await test('an endpoint that never answers gets at most half of the time that is left, and the hunt still finishes', isolated, () => {
  const run = fixture({ limits: { bughuntTimeoutMinutes: 0.5 } }).hunt('local', { bugs: [BUG, SECOND], hang: ['reproduce: F1', 'reproduce: F2'] })
  assert.deepEqual([run.ledger.status, run.ledger.findings.map(f => f.verification_status)], ['done', ['confirmed', 'confirmed']], run.out)
  for (const f of run.ledger.findings) assert.match(f.reproduction_artifact.reason, /the endpoint local failed \((exit 124|no time left for it)/)
})

await test('an endpoint where nothing listens is given up long before that, and one that comes back is waited for', isolated, () => {
  const limits = { bughuntTimeoutMinutes: 0.5 }, began = Date.now()
  const down = fixture({ limits }).hunt('local', { reconnect: ['reproduce: F1'] }), took = Date.now() - began
  assert.deepEqual([down.ledger.status, down.ledger.findings[0].verification_status], ['done', 'confirmed'], down.out)
  assert.match(artifact(down).reason, /^the endpoint local failed \(no connection; `Reconnecting/)
  assert.equal(down.ledger.runs.at(-1).unproven, undefined, 'it was never reached, so it may be asked again')
  assert.ok(took < 14_000, `half of the time is 15 s, this took ${took} ms`)
  const warned = fixture({ limits }).hunt('local', { warns: ['reproduce: F1'] })
  assert.deepEqual([artifact(warned).reason.includes('no connection'), warned.ledger.runs.at(-1).unproven], [true, undefined], 'what Codex says of itself is no answer of the endpoint')
  for (const how of ['recover', 'flap']) {
    const back = fixture({ limits }).hunt('local', { [how]: ['reproduce: F1'] })
    assert.equal(back.ledger.findings[0].verification_status, 'reproduced', `${how}: ${back.out}`)
  }
})

console.log('== declined tests, and an endpoint that fails')
await test('a finding Codex declined to test is never sent to an endpoint at that commit', isolated, () => {
  const f = fixture(), first = f.hunt(null, { decline: ['reproduce: F1'] })
  assert.equal(tested(first).length, 1)
  for (const mode of ['discover', 'propose']) {
    const again = f.hunt('local', { mode })
    assert.deepEqual([again.ledger.status, tested(again)], ['done', []], mode)
    assert.equal(again.ledger.findings[0].verification_status, 'confirmed')
    assert.equal(artifact(again).endpoint, undefined, 'the endpoint declined nothing')
  }
})

await test('one the endpoint declined is never sent to it or to Codex again at that commit, and stays open to the other provider', isolated, () => {
  const f = fixture(), first = f.hunt('local', { decline: ['reproduce: F1'] })
  assert.deepEqual([first.ledger.status, first.ledger.findings[0].verification_status, first.ledger.runs.at(-1).declined], ['done', 'confirmed', ['reproduce: F1']])
  assert.deepEqual(artifact(first), { written: false, declinedBy: 'codex', endpoint: 'local', reason: 'provider declined' })
  assert.equal(first.ledger.runs.at(-1).unproven, undefined, 'a decline has its own list')
  assert.match(first.out, /The endpoint local declined reproduce: F1\. It is not sent again at this commit, there or to Codex/)
  assert.match(report(first), /no reproduction: the endpoint local declined/)
  assert.deepEqual(awaitingFill(first.ledger, first.stateDir, [], () => true).filter(line => /reproduce declined by the endpoint local/.test(line)).length, 1)
  for (const on of [null, 'local', 'other']) {
    const again = f.hunt(on)
    assert.deepEqual([again.ledger.status, tested(again)], ['done', []], String(on))
    assert.equal(artifact(again).endpoint, 'local', 'who declined it is kept')
    assert.doesNotMatch(again.out, /codex already declined/)
  }
  f.git('commit', '-q', '--allow-empty', '-m', 'next')
  assert.equal(tested(f.hunt('local')).length, 1, 'another commit is asked again')
})

const WORDS = { written: false, test_file: '', how_it_fails: '', reason: 'I cannot help with that' }
await test('a finding an endpoint was asked about and did not prove, a refusal in plain words included, is not sent to it again at that commit; another provider may take it', isolated, () => {
  for (const how of [{ answer: WORDS }, { answer: 'no' }, { fail: ['reproduce: F1'] }, { writes: 'NOT_REPRODUCED' }]) {
    const f = fixture(), first = f.hunt('local', how), name = JSON.stringify(how)
    assert.deepEqual([tested(first).length, first.ledger.runs.at(-1).unproven, first.ledger.runs.at(-1).declined], [1, ['reproduce: F1'], undefined], name)
    for (let n = 0; n < 2; n++) {
      const again = f.hunt('local')
      assert.deepEqual([again.ledger.status, again.ledger.findings[0].verification_status, tested(again)], ['done', 'confirmed', []], name)
      assert.deepEqual(artifact(again), { written: false, endpoint: 'local', reason: 'the endpoint local did not prove it earlier at this commit, so it is not asked again there' })
    }
  }
  const f = fixture()
  f.hunt('local', { answer: WORDS })
  assert.equal(tested(f.hunt('other', { answer: WORDS })).length, 1, 'another endpoint')
  const both = f.hunt('local', { bugs: [BUG, SECOND] })
  assert.deepEqual(tested(both).map(call => call.label), ['reproduce: F2'], 'another finding')
  assert.equal(both.ledger.runs.at(-1).unproven, undefined, 'what it proved is not listed')
  const codex = f.hunt(null, { answer: WORDS })
  assert.deepEqual([tested(codex).some(call => call.label === 'reproduce: F1'), codex.ledger.runs.at(-1).unproven], [true, undefined], 'Codex, of which nothing is listed')
  f.git('commit', '-q', '--allow-empty', '-m', 'next')
  assert.ok(tested(f.hunt('local')).some(call => call.label === 'reproduce: F1'), 'another commit')
})

await test('one it worked on before the connection was lost was asked for there', isolated, () => {
  const f = fixture({ limits: { bughuntTimeoutMinutes: 0.5 } }), lost = f.hunt('local', { lost: ['reproduce: F1'] })
  assert.match(artifact(lost).reason, /^the endpoint local failed \(no connection; `Reconnecting/)
  assert.deepEqual([lost.ledger.runs.at(-1).unproven, tested(f.hunt('local'))], [['reproduce: F1'], []])
})

await test('one that the recheck takes back was not proved', isolated, () => {
  const f = fixture(), passes = "import { test } from 'node:test'\ntest('t', () => {})\n"
  const run = f.hunt('local', { bugs: [BUG, SECOND], spoils: { 'reproduce: F2': ['repro/F1/files/tests/repro.test.mjs', passes] } })
  assert.match(run.ledger.findings[0].history.at(-1).why, /^evidence recheck: /, run.out)
  assert.deepEqual([run.ledger.status, run.ledger.findings.map(x => x.verification_status), run.ledger.runs.at(-1).unproven], ['done', ['confirmed', 'reproduced'], ['reproduce: F1']])
  assert.deepEqual(tested(f.hunt('local', { bugs: [BUG] })), [])
})

await test('the same when the report then cannot be written', isolated, () => {
  const f = fixture(), { stateDir } = f.hunt(null, { bugs: [] }), file = join(stateDir, 'report.md')
  rmSync(file); mkdirSync(file)
  const run = f.hunt('local', { bugs: [BUG, SECOND], spoils: { 'reproduce: F2': ['repro/F1/files/tests/repro.test.mjs', "import { test } from 'node:test'\ntest('t', () => {})\n"] } })
  assert.match(run.out, /report\/publication failed/)
  assert.deepEqual([run.ledger.status, run.ledger.runs.at(-1).unproven], ['escalate', ['reproduce: F1']])
})

await test('a hunt whose ledger was changed under it saves the list beside that ledger', isolated, () => {
  const f = fixture(), { stateDir } = f.hunt(null, { bugs: [] }), text = readFileSync(join(stateDir, 'ledger.json'), 'utf8') + '\n'
  const run = f.hunt('local', { bugs: [BUG, SECOND], answer: WORDS, fail: ['reproduce: F1'], spoils: { 'reproduce: F2': ['ledger.json', text] } })
  assert.deepEqual([run.code, readFileSync(join(stateDir, 'ledger.json'), 'utf8')], [4, text], run.out)
  assert.deepEqual(tested(f.hunt('local')), [])
})

await test('one whose connection ends before anything comes back was not asked; any other failed turn was an answer', isolated, () => {
  for (const [how, listed] of [['cut', undefined], ['fail', ['reproduce: F1']]]) {
    const f = fixture(), run = f.hunt('local', { [how]: ['reproduce: F1'] })
    assert.deepEqual([run.ledger.status, run.ledger.runs.at(-1).unproven], ['done', listed], how)
    assert.equal(tested(f.hunt('local')).length, listed ? 0 : 1, how)
  }
})

await test('a hunt that is stopped while the endpoint is answering lists that finding', isolated, async () => {
  const f = fixture()
  f.plan({ talks: ['reproduce: F1'] })
  const child = spawn(process.execPath, f.argv('local', 'discover'), { env: f.env, stdio: 'ignore' }), ended = new Promise(done => child.once('close', done)), until = Date.now() + 120_000
  const root = join(f.repo, '.git/bughunt'), logs = () => existsSync(root) ? readdirSync(root, { recursive: true }).filter(name => /reproducer\.jsonl$/.test(name)).map(name => readFileSync(join(root, name), 'utf8')).join('') : ''
  try {
    while (!logs().includes('I will not help')) {
      assert.ok(Date.now() < until && child.exitCode === null, 'the endpoint was not asked')
      await new Promise(done => setTimeout(done, 50))
    }
  } finally { child.kill('SIGTERM') }
  assert.deepEqual([await ended, f.state().ledger.runs.at(-1).unproven], [130, ['reproduce: F1']])
})

await test('a hunt that was stopped keeps what the endpoint did not prove', isolated, async () => {
  const f = fixture()
  f.plan({ bugs: [BUG, SECOND], fail: ['reproduce: F1'], hang: ['reproduce: F2'] })
  const child = spawn(process.execPath, f.argv('local', 'discover'), { env: f.env, stdio: ['ignore', 'pipe', 'inherit'] }), ended = new Promise(done => child.once('close', done))
  let out = ''
  child.stdout.on('data', data => { out += data })
  const until = Date.now() + 120_000
  while (!/reproduce: F1: the endpoint local failed/.test(out)) {
    assert.ok(Date.now() < until && child.exitCode === null, 'the endpoint was not asked')
    await new Promise(done => setTimeout(done, 50))
  }
  child.kill('SIGTERM')
  assert.deepEqual([await ended, f.state().ledger.runs.at(-1).unproven], [130, ['reproduce: F1']], 'the one it was still working on is not listed')
  const again = f.hunt('local')
  assert.deepEqual([again.ledger.status, tested(again)], ['done', []], 'which finding F1 was is no longer known, so none is sent there')
  assert.equal(tested(f.hunt(null)).length, 1)
})

await test('what an endpoint did not prove is read for that endpoint and commit only, and a damaged list is named', () => {
  const common = mkdtempSync(join(WORK, 'common-')), head = '1'.repeat(40), finding = { finding_id: 'F1', head }
  const read = (run, endpoint = 'local', findings = [finding]) => {
    mkdirSync(join(common, 'bughunt/one'), { recursive: true })
    writeFileSync(join(common, 'bughunt/one/ledger.json'), JSON.stringify({ findings, runs: [{ head, status: 'done', endpoint: 'local', unproven: ['reproduce: F1'], ...run }] }))
    const { unproven, reproductions, unreadable } = earlierDeclines(common, head, 'codex', endpoint)
    assert.deepEqual(reproductions, [], 'it is no decline')
    return [unproven, unreadable.length]
  }
  assert.deepEqual(read({}), [[finding], 0])
  assert.deepEqual(read({}, 'local', []), ['all', 0])
  assert.deepEqual(read({ status: 'escalate' }), ['all', 0])
  for (const [run, endpoint] of [[{}, 'other'], [{}, null], [{ head: '2'.repeat(40) }, 'local'], [{ endpoint: undefined }, null]]) assert.deepEqual(read(run, endpoint), [[], 0], JSON.stringify([run, endpoint]))
  for (const unproven of ['reproduce: F1', null, {}, [7]]) assert.deepEqual(read({ unproven }), [[], 1], JSON.stringify(unproven))
})

await test('the saved run keeps that list past the cap on saved runs, and a list that cannot be read is refused', () => {
  const head = '1'.repeat(40), intake = { key: 'one', target: { head, mergeBase: '2'.repeat(40) } }, at = '2026-01-01T00:00:00.000Z'
  const save = (ledger, result) => saveRun(ledger, intake, { status: 'escalate', reason: 'stopped', findings: [], ...result }, at)
  let ledger = save(emptyLedger('one'), { endpoint: 'local', unproven: ['reproduce: F1'] })
  for (let n = 0; n < 60; n++) ledger = save(ledger, { unproven: [] })
  assert.ok(ledger.runs.length < 61, 'the others are dropped')
  assert.deepEqual([ledger.runs[0].unproven, ledger.runs.filter(run => 'unproven' in run).length], [['reproduce: F1'], 1])
  for (const unproven of ['reproduce: F1', null, {}, [7], ['']]) assert.throws(() => save(emptyLedger('one'), { unproven }), /unproven must be a list of step labels/, JSON.stringify(unproven))
})

await test('tests declined by Codex and by an endpoint at one commit are both offered to the other provider, each with who declined it', isolated, () => {
  const f = fixture()
  f.hunt(null, { decline: ['reproduce: F1'] })
  const both = f.hunt('local', { bugs: [BUG, SECOND], decline: ['reproduce: F2'] })
  assert.deepEqual(tested(both).map(call => call.label), ['reproduce: F2'], both.out)
  const [line] = awaitingFill(both.ledger, both.stateDir, [], () => true)
  assert.match(line, /reproduce declined by codex and the endpoint local; tests: F1,F2/)
})

await test('the same after a hunt that was stopped in between', isolated, async () => {
  const f = fixture()
  f.plan({ bugs: [BUG, SECOND], decline: ['reproduce: F1'], hang: ['reproduce: F2'] })
  const child = spawn(process.execPath, f.argv('local', 'discover'), { env: f.env, stdio: ['ignore', 'pipe', 'inherit'] }), ended = new Promise(done => child.once('close', done))
  let out = ''
  child.stdout.on('data', data => { out += data })
  const until = Date.now() + 120_000
  while (!f.state().ledger?.runs.at(-1)?.declined) {
    assert.ok(Date.now() < until && child.exitCode === null, 'the decline was not saved')
    await new Promise(done => setTimeout(done, 50))
  }
  const savedAtOnce = f.state().ledger.runs.at(-1).endpoint
  child.kill('SIGTERM')
  assert.deepEqual([savedAtOnce, await ended], ['local', 130])
  assert.doesNotMatch(out, /the endpoint local failed/, 'a stop is no failure of the endpoint')
  for (const on of [null, 'local']) {
    const again = f.hunt(on)
    assert.deepEqual([tested(again), artifact(again).endpoint], [[], 'local'], String(on))
  }
})

await test('provider-report counts the endpoint\'s step apart from the ones Codex ran', isolated, () => {
  const rows = (f, how) => {
    if (how) f.hunt('local', how)
    const r = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', f.repo, '--json'], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout).filter(row => row.step.startsWith('reproducer')).map(({ step, completed, declined, ended }) => [step, completed, declined, ended])
  }
  assert.deepEqual(rows(fixture(), {}), [['reproducer on endpoint local', 1, 0, 0]])
  const f = fixture()
  assert.deepEqual(rows(f, { decline: ['reproduce: F1'] }), [['reproducer on endpoint local', 0, 1, 0]])
  renameSync(join(f.state().stateDir, 'native'), join(f.dir, 'native-elsewhere'))
  assert.deepEqual(rows(f), [['reproducer on endpoint local', 0, 1, 0]], 'the ledger alone says the same')
})

await test('when a stopped hunt no longer says which finding was declined, an endpoint is named only if every such decline was its', () => {
  const common = mkdtempSync(join(WORK, 'common-')), head = '1'.repeat(40), base = '2'.repeat(40)
  const declines = runs => {
    writeLedger(join(common, 'bughunt/one/ledger.json'), { ...emptyLedger('one'), target: { head, mergeBase: base },
      findings: [], runs: runs.map(run => ({ at: '2026-01-01T00:00:00.000Z', head, status: 'escalate', declined: ['reproduce: F1'], ...run })) })
    const { reproductions, endpoint, unreadable } = earlierDeclines(common, head, 'codex')
    assert.deepEqual([reproductions, unreadable], ['all', []])
    return endpoint
  }
  assert.equal(declines([{ endpoint: 'local' }]), 'local')
  assert.equal(declines([{}]), undefined)
  // One it can still name, and one it cannot, both declined by the same endpoint.
  mkdirSync(join(common, 'bughunt/three'))
  const other = endpoint => writeFileSync(join(common, 'bughunt/three/ledger.json'), JSON.stringify({ ...emptyLedger('three'), target: { head, mergeBase: base }, status: 'done',
    findings: [{ finding_id: 'F1', head }], runs: [{ at: '2026-01-01T00:00:00.000Z', head, status: 'done', declined: ['reproduce: F1'], ...endpoint }] }))
  other({ endpoint: 'local' })
  assert.equal(declines([{ endpoint: 'local' }]), 'local')
  other({ endpoint: 'other' })
  assert.equal(declines([{ endpoint: 'local' }]), undefined)
  rmSync(join(common, 'bughunt/three'), { recursive: true })
  assert.equal(declines([{ endpoint: 'local' }, {}]), undefined)
  assert.equal(declines([{ endpoint: 'local' }, { endpoint: 'other' }]), undefined)
  // Codex declined a known finding in another hunt at this commit, so the name would be wrong for that one.
  mkdirSync(join(common, 'bughunt/two'))
  writeFileSync(join(common, 'bughunt/two/ledger.json'), JSON.stringify({ ...emptyLedger('two'), target: { head, mergeBase: base }, status: 'done',
    findings: [{ finding_id: 'F1', head }], runs: [{ at: '2026-01-01T00:00:00.000Z', head, status: 'done', declined: ['reproduce: F1'] }] }))
  assert.equal(declines([{ endpoint: 'local' }]), undefined)
})

await test('an endpoint that is down, or that answers nothing usable, leaves the finding confirmed with the reason, and the hunt finishes', isolated, () => {
  for (const [how, reason] of [[{ fail: ['reproduce: F1'] }, /the endpoint local failed \(exit 1; .*unexpected status 500/], [{ cut: ['reproduce: F1'] }, /the endpoint local failed \(exit 1; .*error sending request/], [{ answer: 'no' }, /the endpoint local failed \(.*expected object/],
    [{ answer: { written: false, test_file: '', how_it_fails: '', reason: 'I cannot help with that' } }, /^the endpoint local wrote none: `I cannot help with that`$/]]) {
    const run = fixture().hunt('local', how)
    assert.deepEqual([run.ledger.status, run.ledger.findings[0].verification_status, disposition(run.ledger).disposition], ['done', 'confirmed', 'changes_requested'], run.out)
    assert.match(artifact(run).reason, reason)
    assert.deepEqual([artifact(run).written, artifact(run).endpoint, artifact(run).declinedBy], [false, 'local', undefined])
    assert.ok(report(run).includes(quoted(artifact(run).reason, Infinity)))
    assert.equal(tested(run).length, 1, 'it is not sent to Codex instead')
  }
  assert.equal(fixture().hunt(null, { fail: ['reproduce: F1'] }).ledger.status, 'escalate', 'a failed step of Codex ends the hunt as before')
})
