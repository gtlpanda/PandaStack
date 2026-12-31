// Run the replay command end to end with a scripted model CLI: a replay is killed during a step, which lives on. The next
// replay, of another item, must judge the tests its own steps wrote, not one the leftover step writes meanwhile.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolation } from '../graphs/hunt/skills/bughunt/evidence.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const REPO = fileURLToPath(new URL('..', import.meta.url))
const COMMAND = join(REPO, 'scripts/evals/hunt-replay.mjs'), CLI = join(REPO, 'tests/fixtures/hunt-replay-cli.mjs')
const VERSION_FILES = ['agent-config.json', 'core', 'graphs/hunt', 'graphs/autobuild/tool/lib', 'graphs/build/skills/build-app', 'scripts']
const KEY = 'feature-test', CAN_CHECK = isolation().pidns, NOT_RUN = 3
const TEST_FILE = 'tests/add-null.test.mjs', LEFTOVER = '// written by the leftover step of item A'

function commit(dir, files, message) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  gitRead(dir, ['add', '.'])
  gitRead(dir, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', message])
  return gitRead(dir, ['rev-parse', 'HEAD'])
}

function versionRepo(dir) {
  for (const path of VERSION_FILES) cpSync(join(REPO, path), join(dir, path), { recursive: true })
  gitRead(dir, ['init', '-q'])
  commit(dir, {}, 'version')
}

// A finished hunt with one confirmed finding: the function `name` turns null into zero.
function huntedRepo(repo, name, operator) {
  mkdirSync(repo)
  gitRead(repo, ['init', '-q'])
  const mergeBase = commit(repo, { '.gitignore': 'node_modules\n', 'package.json': JSON.stringify({ name }),
    'index.mjs': `export const ${name} = (a, b) => { if (a === null) throw new TypeError('null'); return a ${operator} b }\n` }, 'first')
  const head = commit(repo, { 'index.mjs': `export const ${name} = (a, b) => Number(a) ${operator} Number(b)\n` }, 'second')
  // The scripted model's own test imports this package.
  const installed = join(repo, 'node_modules/installed-package'), hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), 'export default TypeError\n')
  mkdirSync(hunt, { recursive: true })
  const finding = { finding_id: 'F1', head, file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 79,
    title: `${name} turns null into zero`, description: 'Number(null) is 0.',
    failure_scenario: { trigger: `${name}(null, 1)`, path: 'Number(a)', observable: 'returns a number' },
    expected_behavior: 'reject null', actual_behavior: 'returns a number', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }],
    verification_status: 'confirmed', fix_status: 'none', test_results: [],
    history: [{ field: 'verification_status', from: 'candidate', to: 'confirmed', why: 'skeptic: SAVED REASON' }] }
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: [finding], coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
}

// Item A's step works until it is told to go on, then writes its test where its prompt says. Item B's steps are the scripted
// model of the other replay tests. The first of them ends only after the leftover step has written, or is gone.
const cliWithLeftover = root => `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const at = name => join(${JSON.stringify(root)}, name), args = process.argv.slice(2), prompt = readFileSync(0, 'utf8')
const until = async (done, ms) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20)) }
const gone = pid => { try { process.kill(pid, 0); return false } catch { return true } }
if (prompt.includes('multiply turns null into zero')) {
  writeFileSync(at('leftover.tmp'), String(process.pid))
  renameSync(at('leftover.tmp'), at('leftover'))
  await until(() => existsSync(at('go')), 90_000)
  if (existsSync(at('go'))) {
    const folder = /^Your reproduction directory \\(write only here\\): (.+)\\/$/m.exec(prompt)[1]
    const marker = /must contain: (\\S+)/.exec(prompt)[1], file = join(folder, 'files', ${JSON.stringify(TEST_FILE)})
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(join(folder, 'repro.json'), JSON.stringify({ test_file: ${JSON.stringify(TEST_FILE)} }))
    writeFileSync(file, [${JSON.stringify(LEFTOVER)}, "import assert from 'node:assert/strict'", "import test from 'node:test'",
      "import { multiply } from '../index.mjs'",
      "test('null is refused', () => { assert.throws(() => multiply(null, 1), TypeError, '" + marker + " returns a number') })", ''].join('\\n'))
    writeFileSync(at('wrote'), folder)
  }
} else {
  const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input: prompt, stdio: ['pipe', 'inherit', 'inherit'] })
  if (!existsSync(at('go'))) {
    writeFileSync(at('go'), '')
    const pid = Number(readFileSync(at('leftover'), 'utf8'))
    await until(() => existsSync(at('wrote')) || gone(pid), 10_000)
  }
  process.exitCode = status ?? 1
}
`

await test('a step left by a killed replay does not write the test that the next replay judges', async () => {
  // Not in the temporary folder: a run gets an empty one, and the packages of this project would be missing there.
  const root = realpathSync(mkdtempSync('/var/tmp/hunt-replay-leftover-'))
  const at = name => join(root, name), running = []
  try {
    versionRepo(at('old'))
    versionRepo(at('new'))
    huntedRepo(at('item-a'), 'multiply', '*')
    huntedRepo(at('item-b'), 'add', '+')
    writeFileSync(at('cli.mjs'), cliWithLeftover(root), { mode: 0o700 })
    const start = (item, out) => {
      writeFileSync(at(`${item}.json`), JSON.stringify([{ repo: at(item), hunt: `${KEY}/ledger.json`, finding: 'F1' }]))
      const child = spawn(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at(`${item}.json`), '--out', at(out),
        '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
      running.push(child)
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data })
      return { child, ended: new Promise(resolve => child.on('close', status => resolve({ status, output }))) }
    }

    const killed = start('item-a', 'out-a')
    while (!existsSync(at('leftover')) && killed.child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 20))
    killed.child.kill('SIGKILL')
    const { output: first } = await killed.ended
    assert.ok(existsSync(at('leftover')), `item A's step did not start\n${first}`)

    // The user does what the replay says: it names the lock to remove.
    const lock = at('state/lock')
    let next = await start('item-b', 'out-b').ended
    if (next.output.includes(`remove ${lock}`)) {
      rmSync(lock, { recursive: true, force: true })
      next = await start('item-b', 'out-b').ended
    }
    // A replay that refuses to start beside the leftover step judges nothing, which is safe too.
    if (!existsSync(at('out-b/result.json'))) {
      assert.equal(next.status, NOT_RUN, next.output)
      return
    }

    const [row] = JSON.parse(readFileSync(at('out-b/result.json'), 'utf8')).results
    assert.deepEqual([row.old.finished, row.new.finished], [true, true], next.output)
    const judged = side => ({
      test: readFileSync(at(`out-b/1-${side}/repro/F1/files/${TEST_FILE}`), 'utf8').includes(LEFTOVER) ? 'of item A' : 'of item B',
      verdict: CAN_CHECK ? row[side].verdict : 'not checked on this host' })
    const own = { test: 'of item B', verdict: CAN_CHECK ? 'REPRODUCED' : 'not checked on this host' }
    assert.deepEqual({ old: judged('old'), new: judged('new') }, { old: own, new: own },
      `item B was judged with the test that the leftover step of item A wrote.\n${next.output}`)
  } finally {
    for (const child of running) child.kill('SIGKILL')
    // The leftover step leads its own process group.
    if (existsSync(at('leftover'))) {
      try { process.kill(-Number(readFileSync(at('leftover'), 'utf8')), 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    rmSync(root, { recursive: true, force: true })
  }
})
