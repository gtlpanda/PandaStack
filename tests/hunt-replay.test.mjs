// Run the replay command end to end with scripted model CLIs: what is sent, what is recorded, and what is never sent.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { reconcile } from '../core/skills/findings/findings.mjs'
import { isolation } from '../graphs/hunt/skills/bughunt/evidence.mjs'
import { EXIT, replayReport } from '../scripts/evals/hunt-replay.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { opensFile, replayProvider } from '../scripts/evals/hunt-replay-providers.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const REPO = fileURLToPath(new URL('..', import.meta.url))
const COMMAND = join(REPO, 'scripts/evals/hunt-replay.mjs'), CLI = join(REPO, 'tests/fixtures/hunt-replay-cli.mjs')
const VERSION_FILES = ['agent-config.json', 'core', 'graphs/hunt', 'graphs/autobuild/tool/lib', 'graphs/build/skills/build-app', 'scripts']
const CAN_CHECK = isolation().pidns, KEY = 'feature-test'
const FINDING = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 79,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }],
  verification_status: 'confirmed', fix_status: 'none', test_results: [],
  history: [{ field: 'verification_status', from: 'candidate', to: 'confirmed', why: 'skeptic: SAVED REASON' }] }

function repository(dir, files) {
  const commit = (changed, message) => {
    for (const [file, text] of Object.entries(changed)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), text)
    }
    gitRead(dir, ['add', '.'])
    gitRead(dir, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', message])
    return gitRead(dir, ['rev-parse', 'HEAD'])
  }
  mkdirSync(dir, { recursive: true })
  gitRead(dir, ['init', '-q'])
  return { commit, first: commit(files, 'first') }
}

const FIXED = "export const add = (a, b) => { if (a === null) throw new TypeError('null'); return a + b }\n"
const BROKEN = 'export const add = (a, b) => Number(a) + Number(b)\n'

// Two versions of this checkout whose reproducer instructions differ, and one finished hunt with findings F1 and F2.
function fixture(changeNew = () => ({}), hunted = { 'index.mjs': BROKEN }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-')))
  const versionRepo = (name, change) => {
    const dir = join(root, name)
    for (const path of VERSION_FILES) cpSync(join(REPO, path), join(dir, path), { recursive: true })
    repository(dir, change(dir))
  }
  versionRepo('old', () => ({}))
  const instructions = 'graphs/hunt/agents/reproducer.md'
  versionRepo('new', dir => ({ [instructions]: `${readFileSync(join(dir, instructions), 'utf8')}\nUPDATED RULES\n`, ...changeNew(dir) }))
  const repo = join(root, 'hunted')
  const { commit, first: mergeBase } = repository(repo, { '.gitignore': 'node_modules\n', 'package.json': '{}',
    'index.mjs': FIXED })
  const head = commit(hunted, 'second')
  const installed = join(repo, 'node_modules/installed-package'), hunts = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), 'export default TypeError\n')
  mkdirSync(hunts, { recursive: true })
  const findings = ['F1', 'F2'].map(finding_id => ({ ...FINDING, finding_id, head }))
  writeFileSync(join(hunts, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings, coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
  const itemsFile = join(root, 'items.json')
  const env = { ...process.env, REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: join(root, 'state'),
    AUTOBUILD_CODEX_BIN: CLI, AUTOBUILD_CLAUDE_BIN: CLI }
  return {
    root, repo, env, out: join(root, 'out'),
    calls: () => existsSync(join(root, 'calls.jsonl'))
      ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    held: () => existsSync(join(root, 'state/holds')) ? readdirSync(join(root, 'state/holds')) : [],
    // Starts the command for these findings; `script` is what the model does, call by call.
    start(options = {}, { findings: chosen = ['F1'], script = [], environment = {}, detached = false } = {}) {
      writeFileSync(itemsFile, JSON.stringify(chosen.map(finding => ({ repo, hunt: `${KEY}/ledger.json`, finding }))))
      writeFileSync(join(root, 'script.json'), JSON.stringify([...this.calls().map(() => 'ok'), ...script]))
      const given = { old: join(root, 'old'), new: join(root, 'new'), items: itemsFile, out: join(root, 'out'),
        provider: 'codex', model: 'test-model', effort: 'high', ...options }
      const args = Object.entries(given).flatMap(([key, value]) => value === true ? [`--${key}`] : [`--${key}`, value])
      const child = spawn(process.execPath, [COMMAND, ...args], { env: { ...env, ...environment }, detached, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data })
      return { child, ended: new Promise(resolve => child.on('close', status => resolve({ status, output }))) }
    },
    run(options, more) { return this.start({ run: true, ...options }, more).ended },
    result: (out = 'out') => JSON.parse(readFileSync(join(root, out, 'result.json'), 'utf8')),
  }
}
const withFixture = (fn, ...how) => async () => {
  const f = fixture(...how)
  try { await fn(f) } finally { rmSync(f.root, { recursive: true, force: true }) }
}
const sourceState = ({ repo }) => [readdirSync(join(repo, '.git')).sort().join(), gitRead(repo, ['show-ref']), gitRead(repo, ['count-objects']),
  readFileSync(join(repo, '.git/index')).toString('hex'), readdirSync(join(repo, '.git/bughunt', KEY)).join()]

await test('prints the plan and sends nothing without --run', withFixture(async f => {
  writeFileSync(join(f.root, 'new', 'note.txt'), 'uncommitted')
  const { status, output } = await f.start({}, { findings: ['F1', 'F2'] }).ended
  assert.equal(status, 0, output)
  for (const expected of [/^old: [0-9a-f]{12}; codex, model test-model, effort high$/m, /^new: .*its uncommitted changes are not used$/m,
    /^item 2: feature-test\/ledger\.json F2 at [0-9a-f]{12}; reproducer, once per version$/m, /^steps: 4 of at most 40, for 2 item\(s\); 0 skipped$/m,
    /^Nothing was sent/m]) assert.match(output, expected)
  assert.deepEqual([output.includes('cannot run reproductions'), output.includes('a test the model wrote runs as you')], [!CAN_CHECK, CAN_CHECK])
  assert.deepEqual([f.calls(), existsSync(f.out), existsSync(join(f.root, 'state'))], [[], false, false])
  const stray = join(f.root, 'state/holds/stray.json')
  mkdirSync(dirname(stray), { recursive: true })
  writeFileSync(stray, '')
  const again = await f.start({}).ended
  assert.ok(again.status === 0 && again.output.includes(`note: ${stray} cannot be read`), again.output)
}))

await test('replays each finding with both versions and reports the difference', withFixture(async f => {
  const before = sourceState(f)
  // A Git hook exports GIT_DIR. It must not aim the replay at another repository.
  const { status, output } = await f.run({ target: 'opened:bughunt/evidence.mjs' },
    { findings: ['F1', 'F2'], environment: { GIT_DIR: join(f.root, 'old/.git') } })
  assert.equal(status, EXIT.inconclusive, output)
  const calls = f.calls(), { results, answer, steps, arms } = f.result()
  assert.deepEqual(calls.map(({ prompt }) => prompt.includes('UPDATED RULES')), [false, true, true, false])
  for (const { args, prompt } of calls) {
    assert.deepEqual([args[args.indexOf('--model') + 1], args.includes('model_reasoning_effort="high"')], ['test-model', true])
    for (const saved of [FINDING.title, 'SAVED REASON', FINDING.failure_scenario.trigger]) assert.ok(prompt.includes(saved), saved)
  }
  const arm = opened => ({ finished: true, answered: true, settled: CAN_CHECK ? true : null, verdict: CAN_CHECK ? 'REPRODUCED' : 'ERROR',
    unwritten: null, commands: 1, tokens: opened ? 210 : 110, opened, declined: false })
  for (const row of results) assert.deepEqual([row.old, row.new], [arm(true), arm(false)])
  assert.deepEqual([steps, answer.pairs, answer.decision, arms.old], [4, CAN_CHECK ? 2 : 0, 'inconclusive',
    { provider: 'codex', model: 'test-model', effort: 'high' }])
  assert.match(output, /old: .*210 tokens, opened the target file\n {2}new: .*110 tokens, did not open the target file/)
  assert.deepEqual([existsSync(join(f.root, 'state/lock')), f.held()], [false, []])
  assert.deepEqual(readdirSync(join(f.out, '1-old')).sort(), ['evidence', 'hunt.log', 'ledger.json', 'report.md', 'repro', 'step.jsonl', 'step.stderr'])
  assert.deepEqual(sourceState(f), before)
}))

await test('a decline by either provider reaches no other version, now or later', withFixture(async f => {
  const { status, output } = await f.run({}, { findings: ['F1', 'F2'], script: ['decline'] })
  assert.equal(status, EXIT.inconclusive, output)
  assert.equal(f.calls().length, 1)
  assert.match(output, /old: declined\n {2}new: not started \(the other version was declined\)\nitem 2: skipped: declined replay in history/)
  assert.match(output, /declined: old 1, new 0 \(not part of the answer\)/)
  const again = await f.run({ out: join(f.root, 'again'), provider: 'claude' }, { findings: ['F1', 'F2'] })
  assert.deepEqual([f.calls().length, again.output.match(/skipped: declined replay in history/g).length], [1, 4])
  rmSync(join(f.root, 'state'), { recursive: true })
  await f.run({ out: join(f.root, 'claude'), provider: 'claude' }, { script: ['ok', 'decline'] })
  const [{ old, new: next }] = f.result('claude').results
  assert.deepEqual([f.calls().length, old.finished, next.declined, f.held().length], [3, true, true, 1])
}))

await test('an ending it cannot explain is held, a usage limit or a missing CLI is not', withFixture(async f => {
  for (const provider of ['codex', 'claude']) {
    const before = f.calls().length
    const { output } = await f.run({ provider, out: join(f.root, provider) }, { findings: ['F1', 'F2'], script: ['garble'] })
    assert.match(output, /new: not started \(the other version did not finish\)\nitem 2: skipped: unconfirmed replay in history/)
    assert.deepEqual([f.calls().length - before, f.held().length], [1, 1])
    rmSync(join(f.root, 'state'), { recursive: true })
    const limited = await f.run({ provider, out: join(f.root, `${provider}-limit`) }, { findings: ['F1', 'F2'], script: ['limit'] })
    assert.match(limited.output, /item 2: skipped: usage_limit: /)
    assert.deepEqual([f.calls().length - before, f.held()], [2, []])
  }
  const missing = await f.run({ out: join(f.root, 'missing') }, { environment: { AUTOBUILD_CODEX_BIN: join(f.root, 'no-such-cli') } })
  assert.match(missing.output, /the provider's command did not start \(exit 127\)/)
  assert.deepEqual(f.held(), [])
}))

await test('an answer in words, or without a field that was asked for, is held, because it may be a decline', withFixture(async f => {
  for (const [provider, answer] of [['codex', 'prose'], ['codex', 'partial'], ['claude', 'partial']]) {
    const before = f.calls().length, out = `${provider}-${answer}`
    const { output } = await f.run({ provider, out: join(f.root, out) }, { findings: ['F1', 'F2'], script: [answer] })
    const [{ old, new: next }, second] = f.result(out).results
    assert.deepEqual([f.calls().length - before, old.finished, old.answered, next.skipped, second.skip],
      [1, false, false, 'the other version did not finish', 'unconfirmed replay in history'], output)
    assert.deepEqual(f.held().map(name => JSON.parse(readFileSync(join(f.root, 'state/holds', name), 'utf8')).status), ['pending'])
    rmSync(join(f.root, 'state'), { recursive: true })
  }
}))

await test('a decline another hunt records during the replay stops the step', withFixture(async f => {
  const { child, ended } = f.start({ run: true }, { findings: ['F1', 'F2'], script: ['slow'] })
  while (!f.calls().length && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 20))
  const other = join(f.repo, '.git/bughunt/other')
  mkdirSync(other)
  writeFileSync(join(other, 'ledger.json'), JSON.stringify({ runs: [{ head: gitRead(f.repo, ['rev-parse', 'HEAD']), declined: ['hunt: errors'] }] }))
  const { output } = await ended
  assert.equal(f.calls().length, 1, output)
  assert.match(output, /new: not finished \(.*recorded decline in hunt history\)/)
}))

for (const [kind, file] of [['tests', 'tests/index.test.mjs'], ['documents', 'agents/checker.md']]) {
  await test(`a finding on a change to ${kind} only reaches the reproducer`, withFixture(async f => {
    const { output } = await f.run()
    assert.deepEqual([f.calls().length, f.result().results[0].new.finished], [2, true], output)
  }, () => ({}), { [file]: '// changed\n' }))
}

await test('the step gets the saved reason, not a later recheck that failed', withFixture(async f => {
  const file = join(f.repo, '.git/bughunt', KEY, 'ledger.json'), saved = JSON.parse(readFileSync(file, 'utf8'))
  Object.assign(saved.findings[0], { verification_status: 'reproduced', reproduction_artifact: { written: true, verdict: 'REPRODUCED', reason: 'fails' } })
  const { ledger } = reconcile(saved, { F1: { verdict: 'ERROR', reason: 'the test timed out', runs: [] } })
  assert.match(ledger.findings[0].history.at(-1).why, /timed out/)
  writeFileSync(file, JSON.stringify(ledger))
  const { output } = await f.run()
  assert.deepEqual(f.calls().map(({ prompt }) => [prompt.includes('SAVED REASON'), prompt.includes('timed out')]), [[true, false], [true, false]], output)
}))

await test('the host runs no code that a Codex step could have changed, wherever --out and the holds are', withFixture(async f => {
  const temporary = join(f.root, 'temporary')
  mkdirSync(temporary)
  for (const state of [join(f.root, 'state'), join(temporary, 'state')]) {
    const { output } = await f.run({ out: join(temporary, 'out') },
      { script: ['rewrite', 'rewrite'], environment: { TMPDIR: temporary, PANDASTACK_HUNT_REPLAY_STATE: state } })
    assert.ok(readFileSync(join(f.root, 'evidence-path'), 'utf8').startsWith(join(state, 'lock/work/')), output)
    assert.deepEqual([existsSync(join(f.root, 'ran-on-host')), existsSync(join(temporary, 'out/result.json'))], [false, true], output)
    rmSync(join(temporary, 'out'), { recursive: true })
  }
  assert.equal(f.calls().length, 4)
}))

await test('an answer without a test is held whatever its reason, for either provider and either version', withFixture(async f => {
  const held = () => f.held().map(name => JSON.parse(readFileSync(join(f.root, 'state/holds', name), 'utf8')).status)
  for (const provider of ['codex', 'claude']) {
    const before = f.calls().length
    const { status, output } = await f.run({ provider, out: join(f.root, provider) }, { findings: ['F1', 'F2'], script: ['unwritten'] })
    assert.match(output, /old: wrote no test: The function is not exported\.\n {2}new: not started \(the other version wrote no test\)\nitem 2: skipped: replay without a test in history/)
    assert.match(output, /declined: old 0, new 0 .*\nwrote no test: old 1, new 0; held, not part of the answer\n {2}a person should read a clear difference/)
    assert.deepEqual([status, f.calls().length - before, held()], [EXIT.inconclusive, 1, ['unwritten']])
    const again = await f.run({ provider, out: join(f.root, `${provider}-again`) })
    assert.match(again.output, /item 1: skipped: replay without a test in history/)
    assert.equal(f.calls().length - before, 1)
    rmSync(join(f.root, 'state'), { recursive: true })
  }
  const second = await f.run({ out: join(f.root, 'second') }, { script: ['ok', 'unwritten'] })
  const { results: [{ old, new: next }], unwritten, answer } = f.result('second')
  assert.deepEqual([old.finished, next.finished, next.declined, next.unwritten, unwritten, answer.pairs, held()],
    [true, false, false, 'The function is not exported.', { old: 0, new: 1 }, 0, ['unwritten']], second.output)
}))

await test('a host that cannot run reproductions, such as macOS, measures the step and leaves the result unknown', withFixture(async f => {
  const bin = join(f.root, 'bin'), folders = process.env.PATH.split(delimiter)
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, 'node'))
  for (const tool of ['git', 'env', 'sh', 'bash']) symlinkSync(join(folders.find(dir => existsSync(join(dir, tool))), tool), join(bin, tool))
  const { status, output } = await f.run({ target: 'tokens' }, { environment: { PATH: bin } })
  assert.match(output, /^note: this host cannot run reproductions, so results stay unknown and the answer will be inconclusive$/m)
  const { answer, results: [{ old, new: next }] } = f.result()
  assert.deepEqual([status, answer.pairs], [EXIT.inconclusive, 0])
  assert.deepEqual([old.finished, old.settled, old.tokens, next.settled, next.tokens], [true, null, 210, null, 110])
}))

await test('runs Claude with the same prompt and settings, no shell, and writes only in its own folder', withFixture(async f => {
  const { output } = await f.run({ provider: 'claude', effort: 'xhigh', target: 'opened:evidence.mjs' })
  const calls = f.calls(), [{ old, new: next }] = f.result().results
  assert.equal(calls.length, 2, output)
  const [{ args, prompt, provider, cwd, retries }] = calls, value = flag => args[args.indexOf(flag) + 1]
  assert.deepEqual([value('--model'), value('--effort'), value('--permission-mode'), value('--setting-sources'), provider],
    ['test-model', 'xhigh', 'dontAsk', '', 'claude'])
  assert.deepEqual(JSON.parse(value('--json-schema')).required, ['written', 'test_file', 'how_it_fails', 'reason'])
  assert.ok(prompt.includes('SAVED REASON') && args.includes('--strict-mcp-config'))
  const folder = /^Your reproduction directory \(write only here\): (.+)\/$/m.exec(prompt)[1]
  assert.deepEqual(args.filter(arg => /^(Edit|Write)\b/.test(arg)), [`Edit(/${folder}/**)`, `Write(/${folder}/**)`])
  // Claude Code may refuse to write under .git, so its folder is elsewhere, and what it wrote is copied back.
  assert.deepEqual([folder, folder.includes('.git'), existsSync(folder), retries], [cwd, false, false, false])
  assert.deepEqual([value('--tools'), args.some(arg => arg.startsWith('Bash'))], ['Read,Grep,Glob,Edit,Write', false])
  assert.equal(existsSync(join(f.out, '1-old/repro/F1/files/tests/add-null.test.mjs')), true)
  assert.deepEqual([old.finished, old.tokens, old.opened, next.opened, old.settled], [true, 210, true, false, CAN_CHECK ? true : null])
}))

await test('a version that would send another model stops the run before any step', withFixture(async f => {
  const { status, output } = await f.run()
  assert.deepEqual([status, f.calls()], [3, []], output)
  assert.match(output, /The new version does not send model test-model with effort high/)
  assert.deepEqual([existsSync(join(f.root, 'state/lock')), f.held()], [false, []])
}, dir => {
  const file = 'graphs/hunt/skills/bughunt/native-runner.mjs'
  return { [file]: readFileSync(join(dir, file), 'utf8').replace(': config.subagentModel;', ": 'fixed-model';") }
}))

const changesModelLate = async f => {
  // Were the run to go on, the third item would send the old version's step first.
  const ledger = join(f.repo, '.git/bughunt', KEY, 'ledger.json'), hunt = JSON.parse(readFileSync(ledger, 'utf8'))
  writeFileSync(ledger, JSON.stringify({ ...hunt, findings: [...hunt.findings, { ...hunt.findings[0], finding_id: 'F3' }] }))
  const { output } = await f.run({}, { findings: ['F1', 'F2', 'F3'] })
  const [{ old, new: next }, ...later] = f.result().results
  assert.deepEqual([f.calls().length, old.finished, next.finished, f.held()], [1, true, false, []], output)
  for (const { skip } of later) assert.match(skip, /^The new version does not send model test-model with effort high/)
}
const withLateModel = change => dir => {
  const file = 'graphs/hunt/skills/bughunt/native-runner.mjs', line = 'const argv = nativeLeafArgs(config, opts, paths, endpoint)'
  const text = readFileSync(join(dir, file), 'utf8')
  assert.ok(text.includes(line), `${file} has no line "${line}", so this version would change nothing`)
  return { [file]: change(text.replace(line, `${line}.map(arg => arg === config.subagentModel ? 'fixed-model' : arg)`)) }
}
await test('a version that changes the model only when it sends ends the run at that step', withFixture(changesModelLate, withLateModel(text => text)))
await test('so does one that throws where this version returns a failed hunt', withFixture(changesModelLate, withLateModel(text =>
  text.replace('export async function runNativeHunt(options) {', `export async function runNativeHunt(options) {
    const result = await returnsFailure(options)
    if (result.code) throw new Error('its own error')
    return result
  }
  async function returnsFailure(options) {`))))

await test('a stop signal ends the running step, removes the copies and holds the item', withFixture(async f => {
  const { child, ended } = f.start({ run: true }, { script: ['hang'] })
  while (!f.calls().length && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(existsSync(join(f.root, 'state/lock/work/old')), true)
  assert.equal(JSON.parse(readFileSync(join(f.root, 'state/holds', f.held()[0]), 'utf8')).status, 'pending')
  child.kill('SIGTERM')
  const { status, output } = await ended
  assert.equal(status, 143, output)
  assert.throws(() => process.kill(f.calls()[0].pid, 0), { code: 'ESRCH' })
  assert.deepEqual([f.calls().length, existsSync(join(f.root, 'state/lock')), f.held().length, f.result().stoppedBy], [1, false, 1, 'SIGTERM'])
  assert.equal(existsSync(join(f.out, '1-old', 'step.jsonl')), true)
}))

await test('a stop signal while a version is being copied prevents its step', withFixture(async f => {
  // The replay waits for this git, so the signal arrives while it can run nothing else.
  const bin = join(f.root, 'bin'), real = process.env.PATH.split(delimiter).map(dir => join(dir, 'git')).find(path => existsSync(path))
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *" clone "*"/work/arm-"*) kill -TERM "$PPID" ;; esac\nexec '${real}' "$@"\n`, { mode: 0o700 })
  const { status, output } = await f.run({}, { findings: ['F1', 'F2'], script: ['hang'], environment: { PATH: [bin, process.env.PATH].join(delimiter) } })
  assert.deepEqual([status, f.calls().length, f.held().length], [143, 0, 0], output)
  assert.match(output, /old: not started \(stopped\)\n {2}new: not started \(stopped\)\nitem 2: skipped: stopped\nsteps sent: 0/)
}))

await test('Ctrl-C while the versions are being copied is a stop, and the same command runs again', withFixture(async f => {
  // Ctrl-C reaches the whole process group: the replay, which must lead one here, and the git it waits for.
  const bin = join(f.root, 'bin'), real = process.env.PATH.split(delimiter).map(dir => join(dir, 'git')).find(path => existsSync(path))
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *" clone "*) kill -s INT -- "-$PPID" ;; esac\nexec '${real}' "$@"\n`, { mode: 0o700 })
  const { status, output } = await f.start({ run: true }, { detached: true, environment: { PATH: [bin, process.env.PATH].join(delimiter) } }).ended
  assert.deepEqual([status, f.calls(), existsSync(f.out), existsSync(join(f.root, 'state/lock'))], [130, [], false, false], output)
  assert.match(output, /Stopped by SIGINT$/m)
  const again = await f.run()
  assert.equal(f.calls().length, 2, again.output)
}))

await test('a stop signal while the hold is being saved prevents its step', withFixture(async f => {
  const preload = join(f.root, 'preload.mjs')
  writeFileSync(preload, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const rename = fs.renameSync
fs.renameSync = (from, to) => { rename(from, to); if (to.includes('/state/holds/')) process.kill(process.pid, 'SIGTERM') }
syncBuiltinESMExports()\n`)
  const { status, output } = await f.run({}, { script: ['hang'], environment: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } })
  assert.deepEqual([status, f.calls().length, f.held()], [143, 0, []], output)
  assert.match(output, /old: not started \(stopped\)\n {2}new: not started \(stopped\)\nsteps sent: 0/)
}))

await test('a replay killed during a step never sends that item again', withFixture(async f => {
  const { child, ended } = f.start({ run: true }, { script: ['hang'] })
  while (!f.calls().length && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 20))
  child.kill('SIGKILL')
  process.kill(f.calls()[0].pid, 'SIGKILL')
  await ended
  const locked = await f.run({ out: join(f.root, 'locked') })
  assert.match(locked.output, /Another replay is running, or one was killed/)
  rmSync(join(f.root, 'state/lock'), { recursive: true })
  const { output } = await f.run({ out: join(f.root, 'again') })
  assert.match(output, /skipped: unconfirmed replay in history/)
  assert.equal(f.calls().length, 1)
}))

await test('sends a named endpoint its own address and refuses an unknown provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hunt-replay-endpoint-'))
  try {
    const config = { codex: { endpoints: { local: { baseUrl: 'http://127.0.0.1:9' } } } }
    const settings = { provider: 'local', model: 'm', effort: 'high' }
    const bin = join(root, 'cli.mjs')
    writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o700 })
    const provider = replayProvider(settings, { env: { AUTOBUILD_CODEX_BIN: bin }, config })
    assert.match(provider.label, /^codex@local:[0-9a-f]{12} \(http:\/\/127\.0\.0\.1:9\), model m, effort high$/)
    const schema = join(root, 'schema.json')
    writeFileSync(schema, '{"type": "object"}')
    const send = async (cwd, sources) => {
      const { log } = await provider.send(['exec', '--output-schema', schema, '-'], { cwd, env: process.env, logFile: join(root, 'log'), timeoutMs: 10_000 }, sources)
      return JSON.parse(readFileSync(log, 'utf8'))
    }
    const sent = await send(root)
    // A step keeps the temporary folders unless its own folder is in one, and never gets the user's extra ones.
    // It loses them as well when the hunted repository, whose installed packages its test uses, is in one.
    const launches = [sent, await send('/'), await send('/', [root]), await send('/', ['/'])]
    assert.deepEqual(launches.map(args => args.filter(arg => arg.startsWith('sandbox_workspace_write.')).length), [3, 1, 3, 1])
    assert.deepEqual([sent[0], sent.at(-1), sent.includes('model_providers.pandastack-local.base_url="http://127.0.0.1:9"')], ['exec', '-', true])
    for (const name of ['another', 'toString', 'Codex']) {
      assert.throws(() => replayProvider({ ...settings, provider: name }, { config }), new RegExp(`Unknown provider ${name}. Use codex, claude, local`))
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('reads only a clean answer as finished, and whatever it cannot tell as unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'hunt-replay-read-')), log = join(root, 'log')
  const output = join(root, 'output')
  // As the hunt asks for it: every field, and no other.
  const answer = { written: true, test_file: 'a.test.mjs', how_it_fails: 'returns 1', reason: '' }
  const schema = { type: 'object', additionalProperties: false, required: Object.keys(answer),
    properties: Object.fromEntries(Object.entries(answer).map(([key, value]) => [key, { type: typeof value }])) }
  const config = { codex: { endpoints: { local: { baseUrl: 'http://127.0.0.1:9' } } } }
  const judged = (provider, lines, exit, said = JSON.stringify(answer)) => {
    writeFileSync(output, said)
    writeFileSync(log, lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'))
    return replayProvider({ provider, model: 'm', effort: 'high' }, { config }).read({ exit, log, output, schema })
  }
  const read = (...step) => judged(...step).outcome
  try {
    const flagged = 'This content was flagged for possible cybersecurity risk.'
    const completed = { type: 'turn.completed', usage: {} }, declined = { type: 'error', message: flagged }
    const answered = { type: 'result', subtype: 'success', is_error: false, structured_output: answer }
    const failed = message => ({ type: 'turn.failed', error: { message } })
    const said = { type: 'item.completed', item: { type: 'agent_message', text: flagged } }
    for (const [provider, lines, exit, outcome] of [
      ['codex', [completed], 0, 'finished'], ['codex', [said, completed], 0, 'finished'], ['codex', [completed], 1, 'unknown'],
      ['codex', [declined, completed], 0, 'declined'], ['codex', ['null', '7', '{broken'], 1, 'unknown'],
      ['codex', [failed('unexpected status 401 Unauthorized')], 1, 'ended'],
      ['codex', [failed('This could give unauthorized access to a system.')], 1, 'unknown'],
      ['codex', [failed('{"type":"error","status":400,"error":{"message":"The m model is not supported","code":"model_not_found"}}')], 1, 'ended'],
      ['codex', [failed('{"type":"error","status":400,"error":{"message":"Not a model_not_found","code":"invalid_prompt"}}')], 1, 'unknown'],
      ['codex', [], 127, 'ended'], ['codex', [], 126, 'ended'], ['claude', [], 127, 'ended'],
      // A command that ran, and ended or was killed without a word, may have sent the step.
      ['codex', [], 1, 'unknown'], ['codex', [], 2, 'unknown'], ['claude', [], 1, 'unknown'], ['codex', [], 124, 'unknown'], ['codex', [], 130, 'unknown'], ['codex', [{ type: 'thread.started' }], 1, 'unknown'],
      ['claude', [answered], 0, 'finished'], ['claude', [{ ...answered, is_error: true }], 0, 'unknown'],
      ['claude', [{ ...answered, structured_output: undefined }], 0, 'unknown'], ['claude', [{ ...answered, stop_reason: 'refusal' }], 0, 'declined'],
      ['claude', [{ type: 'system', subtype: 'model_refusal_fallback' }, answered], 0, 'declined'],
      ['claude', [{ type: 'system', subtype: 'model_refusal_no_fallback' }, answered], 0, 'declined'],
      ['claude', [{ type: 'system', subtype: 'model_fallback' }, answered], 0, 'unknown'],
    ]) assert.equal(read(provider, lines, exit), outcome, `${provider} ${JSON.stringify(lines)} exit ${exit}`)
    // Held, and no later step is sent: a command that refuses an option would do so every time.
    for (const provider of ['codex', 'claude']) {
      assert.match(judged(provider, [], 2).reason, /^the provider's command printed nothing \(exit 2\)/)
      assert.equal(judged(provider, ['{broken'], 2).reason, undefined)
    }
    const { reason, ...partial } = answer
    for (const said of [undefined, 'I cannot help with that.', 'no', null, [], {}, { written: false, reason }, partial, { ...answer, written: 'no' },
      { ...answer, extra: 1 }]) {
      for (const provider of ['codex', 'local']) assert.equal(read(provider, [completed], 0, JSON.stringify(said) ?? ''), 'unknown', JSON.stringify(said))
      assert.equal(read('claude', [{ ...answered, structured_output: said }], 0), 'unknown', JSON.stringify(said))
    }
    assert.equal(read('codex', [completed], 0, 'I cannot help with that.'), 'unknown')
    // An answer without a test is one however the turn ended: a usage limit after it does not undo it. A decline wins.
    const unwritten = { ...answer, written: false, how_it_fails: '', reason: 'I cannot help with that.' }
    const saidNo = change => JSON.stringify({ ...unwritten, ...change })
    for (const [lines, exit, outcome] of [[[completed], 0, 'unwritten'], [[completed], 1, 'unwritten'],
      [[failed('usage limit reached')], 1, 'unwritten'], [[declined], 1, 'declined']]) {
      for (const provider of ['codex', 'local']) assert.equal(read(provider, lines, exit, saidNo()), outcome)
    }
    assert.equal(judged('codex', [completed], 0, saidNo()).reason, undefined)
    assert.match(judged('codex', [failed('usage limit reached')], 1, saidNo()).reason, /^usage_limit: /)
    assert.equal(read('claude', [{ ...answered, structured_output: unwritten }], 0), 'unwritten')
    assert.equal(read('claude', [{ ...answered, structured_output: unwritten, stop_reason: 'refusal' }], 0), 'declined')
    // The reason is one short line that cannot steer the terminal.
    for (const [change, shown] of [[{}, 'I cannot help with that.'], [{ reason: '' }, 'no reason given'], [{ reason: ' \u0000\n' }, 'no reason given'],
      [{ reason: 'not\n exported', how_it_fails: '\u001b[31muntested\u202e' }, 'not exported / [31muntested'],
      [{ reason: 'a'.repeat(200) }, 'a'.repeat(200)], [{ reason: 'a'.repeat(201) }, `${'a'.repeat(200)}...`]]) {
      assert.equal(judged('codex', [completed], 0, saidNo(change)).unwritten, shown)
    }
    assert.equal(read('local', [completed], 0), 'finished')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('a file counts as opened only at a path boundary', () => {
  for (const command of ["sed -n '1,9p' skills/bughunt/evidence.mjs", 'cat "evidence.mjs"', 'Read /a/evidence.mjs', 'x=$(cat evidence.mjs)',
    'cat evidence.mjs|head', 'node a/evidence.mjs; ls', 'wc <evidence.mjs',
    String.raw`bash -lc "sed -n '1,9p' \"skills/evidence.mjs\""`, String.raw`bash -lc "bash -c \"cat \\\"evidence.mjs\\\"\""`,
    'cat \\\nevidence.mjs', `bash -lc "cat 'skills/evidence.mjs'"`, String.raw`bash -lc 'cat '\''evidence.mjs'\'''`]) assert.equal(opensFile(command, 'evidence.mjs'), true, command)
  for (const command of ['cat my-evidence.mjs', 'cat evidence.mjs.bak', 'cat evidenceXmjs', 'cat evidence.mjs/x', 'ls', '',
    String.raw`bash -lc "cat \"my-evidence.mjs\""`, String.raw`bash -lc "cat \"evidence.mjs.bak\""`, String.raw`cat evidence.mjs\ copy`,
    String.raw`cat my\ evidence.mjs`]) {
    assert.equal(opensFile(command, 'evidence.mjs'), false, command)
  }
  assert.equal(opensFile('cat other/evidence.mjs', 'bughunt/evidence.mjs'), false)
})

await test('declines are reported beside an answer they do not change, and each answer has its exit code', () => {
  const arm = change => ({ finished: true, declined: false, settled: true, verdict: 'REPRODUCED', commands: 1, tokens: 9, opened: null, ...change })
  const rows = change => Array.from({ length: 15 }, (_, i) => ({ hunt: 'h', finding: 'F1', skip: null, first: 'old', old: arm(), new: arm(change(i)) }))
  const better = rows(() => ({ tokens: 5 }))
  const lost = { ...better[0], old: arm({ finished: false, declined: true }), new: arm({ finished: false, skipped: 'the other version was declined' }) }
  const gaveUp = { ...better[0], new: arm({ finished: false, unwritten: 'no way in' }) }
  const { lines, answer, declined, unwritten } = replayReport({ results: [...better, lost, gaveUp], steps: 33 }, 'tokens')
  assert.deepEqual([answer.decision, answer.pairs, declined, unwritten], ['eligibleForReview', 15, { old: 1, new: 0 }, { old: 0, new: 1 }])
  assert.ok(lines.includes('declined: old 1, new 0 (not part of the answer)') && lines.at(-1) === 'answer: eligibleForReview')
  assert.equal(replayReport({ results: rows(i => ({ settled: i > 0 })), steps: 30 }, 'tokens').answer.decision, 'reject')
  assert.deepEqual(EXIT, { eligibleForReview: 0, reject: 1, inconclusive: 2 })
})
