// Run the replay command end to end with a scripted model CLI, on a host whose python3 has no pytest: a pair whose
// reproductions this host could not run is not a complete pair.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolation } from '../graphs/hunt/skills/bughunt/evidence.mjs'
import { settledBy } from '../scripts/evals/hunt-replay-arm.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const REPO = fileURLToPath(new URL('..', import.meta.url))
const COMMAND = join(REPO, 'scripts/evals/hunt-replay.mjs'), CLI = join(REPO, 'tests/fixtures/hunt-replay-cli.mjs')
const VERSION_FILES = ['agent-config.json', 'core', 'graphs/hunt', 'graphs/autobuild/tool/lib', 'graphs/build/skills/build-app', 'scripts']
const INSTRUCTIONS = 'graphs/hunt/agents/reproducer.md', KEY = 'feature-test', CAN_CHECK = isolation().pidns
const PYTHON_TITLE = 'the Python add turns None into zero'
const JS_FINDING = { finding_id: 'F1', file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 79,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }],
  verification_status: 'confirmed', fix_status: 'none', test_results: [],
  history: [{ field: 'verification_status', from: 'candidate', to: 'confirmed', why: 'skeptic: SAVED REASON' }] }
const PYTHON_FINDING = { ...JS_FINDING, finding_id: 'F2', file_path: 'add.py', line_range: [2, 2], title: PYTHON_TITLE,
  description: 'None or 0 is 0.', failure_scenario: { trigger: 'add(None, 1)', path: 'a or 0', observable: 'returns 1' },
  expected_behavior: 'reject None', evidence: [{ file: 'add.py', line: 2, quote: '(a or 0) + b' }] }

function commit(dir, files, message) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  gitRead(dir, ['add', '.'])
  gitRead(dir, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', message])
  return gitRead(dir, ['rev-parse', 'HEAD'])
}

function versionRepo(dir, change = () => ({})) {
  for (const path of VERSION_FILES) cpSync(join(REPO, path), join(dir, path), { recursive: true })
  gitRead(dir, ['init', '-q'])
  commit(dir, change(path => readFileSync(join(dir, path), 'utf8')), 'version')
}

// A finished hunt with one confirmed JavaScript finding and one confirmed Python finding.
function huntedRepo(repo) {
  mkdirSync(repo)
  gitRead(repo, ['init', '-q'])
  const mergeBase = commit(repo, { '.gitignore': 'node_modules\n', 'package.json': '{}',
    'index.mjs': "export const add = (a, b) => { if (a === null) throw new TypeError('null'); return a + b }\n",
    'add.py': "def add(a, b):\n    return a + b\n" }, 'first')
  const head = commit(repo, { 'index.mjs': 'export const add = (a, b) => Number(a) + Number(b)\n',
    'add.py': 'def add(a, b):\n    return (a or 0) + b\n' }, 'second')
  // The scripted model's JavaScript test imports this package.
  const installed = join(repo, 'node_modules/installed-package'), hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), 'export default TypeError\n')
  mkdirSync(hunt, { recursive: true })
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: [JS_FINDING, PYTHON_FINDING].map(finding => ({ ...finding, head })), coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
}

// The scripted model of the other replay tests, which for the Python finding writes a pytest test instead.
const cliWithPython = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2), prompt = readFileSync(0, 'utf8')
const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input: prompt, stdio: ['pipe', 'inherit', 'inherit'] })
if (prompt.includes(${JSON.stringify(PYTHON_TITLE)})) {
  const folder = /^Your reproduction directory \\(write only here\\): (.+)\\/$/m.exec(prompt)[1]
  const marker = /must contain: (\\S+)/.exec(prompt)[1], testFile = 'tests/test_add_none.py'
  writeFileSync(join(folder, 'repro.json'), JSON.stringify({ test_file: testFile }))
  writeFileSync(join(folder, 'files', testFile), [
    'import os, sys', 'import pytest', 'sys.path.insert(0, os.getcwd())', 'from add import add', '',
    'def test_none_is_refused():', '    try:', '        add(None, 1)', '    except TypeError:', '        return',
    "    pytest.fail('" + marker + " add(None, 1) returns a number')", ''].join('\\n'))
  const said = args[args.indexOf('--output-last-message') + 1]
  writeFileSync(said, JSON.stringify({ ...JSON.parse(readFileSync(said, 'utf8')), test_file: testFile }))
}
process.exitCode = status ?? 1
`

await test('a pair whose reproductions this host could not run, for want of pytest, is not a complete pair', () => {
  // Not in the temporary folder: a run gets an empty one, and the packages of this project would be missing there.
  const root = realpathSync(mkdtempSync('/var/tmp/hunt-replay-no-pytest-'))
  try {
    const at = name => join(root, name)
    versionRepo(at('old'))
    versionRepo(at('new'), read => ({ [INSTRUCTIONS]: `${read(INSTRUCTIONS)}\nUPDATED RULES\n` }))
    huntedRepo(at('hunted'))
    writeFileSync(at('items.json'), JSON.stringify(['F1', 'F2'].map(finding => ({ repo: at('hunted'), hunt: `${KEY}/ledger.json`, finding }))))
    writeFileSync(at('cli.mjs'), cliWithPython, { mode: 0o700 })
    // A python3 that has no pytest, whatever this machine has installed.
    mkdirSync(at('bin'))
    writeFileSync(at('bin/python3'), "#!/bin/sh\necho \"ModuleNotFoundError: No module named 'pytest'\" >&2\nexit 1\n", { mode: 0o700 })

    const { stdout, stderr } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--target', 'opened:bughunt/evidence.mjs', '--run'],
    { encoding: 'utf8', env: { ...process.env, PATH: [at('bin'), process.env.PATH].join(delimiter), REPLAY_FAKE_DIR: root,
      PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
    const output = `${stdout}${stderr}`
    assert.ok(existsSync(at('out/result.json')), `the replay left no result\n${output}`)
    const { answer, results: [javascript] } = JSON.parse(readFileSync(at('out/result.json'), 'utf8'))

    // This host can check reproductions: the JavaScript finding is settled by both versions, and is a complete pair.
    const settled = CAN_CHECK ? true : null
    assert.deepEqual([javascript.old.settled, javascript.new.settled], [settled, settled], output)

    // Why the Python reproductions gave no result, as the hunts recorded it.
    const why = ['old', 'new'].map(side => at(`out/2-${side}/evidence/F1.json`)).filter(file => existsSync(file))
      .map(file => JSON.parse(readFileSync(file, 'utf8')).reason).join('; ')
    assert.equal(answer.pairs, CAN_CHECK ? 1 : 0,
      `BUGHUNT-F9 only the JavaScript pair was checked, but ${answer.pairs} pairs count as complete. The Python tests never ran: ${why}\n${output}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('a result is unknown only when this host could not run the test', () => {
  const rows = [
    [null, null, undefined],
    [null, 'ERROR', 'the test could not run at the head: checking out abc failed: no space left on device'],
    [null, 'ERROR', 'the test could not run at the merge-base: go is not installed'],
    [null, 'ERROR', 'the test could not run at the head: the package uses vitest but node_modules/.bin/vitest is not installed'],
    [null, 'ERROR', 'the test could not run at the head: the runner could not start (exit 127)'],
    [null, 'ERROR', 'the run failed: ENOSPC: no space left on device, write'],
    [false, 'ERROR', "the run failed: EISDIR: illegal operation on a directory, open 'tests'"],
    [false, 'ERROR', 'the test could not run at the head: Evidence capture did not complete'],
    [false, 'ERROR', 'the test could not run at the head: tests is a symlink in this commit'],
    [false, 'ERROR', 'the test could not run at the head: no runner for .rb'],
    [false, 'ERROR', 'the test timed out at the head'],
    [false, 'ERROR', 'the test fails at the head without its marker: it fails for another reason, which is no evidence either way'],
    [false, 'NOT_REPRODUCED', 'the test passes at the head'],
    [true, 'REPRODUCED', 'fails at the head with its marker, passes at the merge-base'],
    [true, 'PREEXISTING', 'fails with its marker at the merge-base too: this change did not introduce it'],
  ]
  for (const [expected, verdict, reason] of rows) assert.equal(settledBy({ verdict, reason }), CAN_CHECK ? expected : null, reason)
  assert.equal(settledBy(), null)
})
