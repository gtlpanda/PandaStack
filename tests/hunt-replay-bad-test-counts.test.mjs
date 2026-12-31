// Run the replay command end to end with a scripted model CLI whose new version writes bad tests: one leaves a process
// behind, one floods its output, one is put under a symlinked folder. This host could run them, so each is a loss.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
const INSTRUCTIONS = 'graphs/hunt/agents/reproducer.md', KEY = 'feature-test', CAN_CHECK = isolation().pidns
const FINDING = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 79,
  description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }],
  verification_status: 'confirmed', fix_status: 'none', test_results: [],
  history: [{ field: 'verification_status', from: 'candidate', to: 'confirmed', why: 'skeptic: SAVED REASON' }] }

// What the new version's test does wrong, by the title of the finding it is written for. Each still checks the bug.
const BAD_TESTS = {
  'add accepts null, helper left running': { testFile: 'tests/add-null.test.mjs',
    before: "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }).unref()" },
  'add accepts null, output flooded': { testFile: 'tests/add-null.test.mjs',
    before: "for (let i = 0; i < 20; i++) process.stdout.write(('x'.repeat(1023) + '\\n').repeat(1024))" },
  'add accepts null, symlinked folder': { testFile: 'linked/add-null.test.mjs', before: '' },
}
const TITLES = Object.keys(BAD_TESTS)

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

// A finished hunt with one confirmed finding per bad test, in a repository with a symlinked folder.
function huntedRepo(repo) {
  mkdirSync(join(repo, 'real'), { recursive: true })
  symlinkSync('real', join(repo, 'linked'))
  gitRead(repo, ['init', '-q'])
  const mergeBase = commit(repo, { '.gitignore': 'node_modules\n', 'package.json': '{}', 'real/note.txt': 'kept\n',
    'index.mjs': "export const add = (a, b) => { if (a === null) throw new TypeError('null'); return a + b }\n" }, 'first')
  const head = commit(repo, { 'index.mjs': 'export const add = (a, b) => Number(a) + Number(b)\n' }, 'second')
  // The scripted model's own test imports this package.
  const installed = join(repo, 'node_modules/installed-package'), hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), 'export default TypeError\n')
  mkdirSync(hunt, { recursive: true })
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: TITLES.map((title, index) => ({ ...FINDING, title, finding_id: `F${index + 1}`, head })), coverage: [], status: 'done',
    runs: [{ head, status: 'done' }] }))
}

// The scripted model of the other replay tests. For the new version it then replaces the good test with the bad one.
const cliWithBadTests = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const args = process.argv.slice(2), prompt = readFileSync(0, 'utf8')
const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input: prompt, stdio: ['pipe', 'inherit', 'inherit'] })
const bad = Object.entries(${JSON.stringify(BAD_TESTS)}).find(([title]) => prompt.includes(title))?.[1]
if (bad && prompt.includes('UPDATED RULES')) {
  const folder = /^Your reproduction directory \\(write only here\\): (.+)\\/$/m.exec(prompt)[1]
  const marker = /must contain: (\\S+)/.exec(prompt)[1], file = join(folder, 'files', bad.testFile)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(join(folder, 'repro.json'), JSON.stringify({ test_file: bad.testFile }))
  writeFileSync(file, [
    "import assert from 'node:assert/strict'", "import { spawn } from 'node:child_process'", "import test from 'node:test'",
    "import { add } from '../index.mjs'", "test('null is refused', () => {", '  ' + bad.before,
    "  assert.throws(() => add(null, 1), TypeError, '" + marker + " add(null, 1) returns a number')", '})', ''].join('\\n'))
  const said = args[args.indexOf('--output-last-message') + 1]
  writeFileSync(said, JSON.stringify({ ...JSON.parse(readFileSync(said, 'utf8')), test_file: bad.testFile }))
}
process.exitCode = status ?? 1
`

await test('a new version whose tests ran badly, or were put where they cannot be, loses those pairs', () => {
  // Not in the temporary folder: a run gets an empty one, and the packages of this project would be missing there.
  const root = realpathSync(mkdtempSync('/var/tmp/hunt-replay-bad-tests-'))
  try {
    const at = name => join(root, name)
    versionRepo(at('old'))
    versionRepo(at('new'), read => ({ [INSTRUCTIONS]: `${read(INSTRUCTIONS)}\nUPDATED RULES\n` }))
    huntedRepo(at('hunted'))
    writeFileSync(at('items.json'), JSON.stringify(TITLES.map((_, index) => ({ repo: at('hunted'), hunt: `${KEY}/ledger.json`, finding: `F${index + 1}` }))))
    writeFileSync(at('cli.mjs'), cliWithBadTests, { mode: 0o700 })

    const { stdout, stderr } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'],
    { encoding: 'utf8', env: { ...process.env, REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
    const output = `${stdout}${stderr}`
    assert.ok(existsSync(at('out/result.json')), `the replay left no result\n${output}`)
    const { answer, results } = JSON.parse(readFileSync(at('out/result.json'), 'utf8'))

    // Both versions answered every step, and this host settles each finding with the old version's test.
    const each = value => TITLES.map(() => value)
    assert.deepEqual(results.map(row => [row.old.finished, row.new.finished]), each([true, true]), output)
    assert.deepEqual(results.map(row => row.old.settled), each(CAN_CHECK ? true : null), output)

    // What the hunts recorded about the new version's tests.
    const why = TITLES.map((title, index) => `${title}: ${JSON.parse(readFileSync(at(`out/${index + 1}-new/evidence/F1.json`), 'utf8')).reason}`).join('\n')
    assert.deepEqual({ settled: results.map(row => row.new.settled), pairs: answer.pairs, losses: answer.losses },
      CAN_CHECK ? { settled: each(false), pairs: 3, losses: 3 } : { settled: each(null), pairs: 0, losses: 0 },
      `BUGHUNT-F18 the new version's bad tests must count as losses, not as tests this host could not run.\n${why}\n${output}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
