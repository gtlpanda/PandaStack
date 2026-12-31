// Run the replay command end to end with a scripted model CLI whose new version writes a bad test: it leaves a read-only
// folder with a file in it where it ran, and does not notice the bug. This host could run it, so the pair is a loss.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolation } from '../graphs/hunt/skills/bughunt/evidence.mjs'
import { unlock } from '../scripts/evals/hunt-replay-copy.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const REPO = fileURLToPath(new URL('..', import.meta.url))
const COMMAND = join(REPO, 'scripts/evals/hunt-replay.mjs'), CLI = join(REPO, 'tests/fixtures/hunt-replay-cli.mjs')
const VERSION_FILES = ['agent-config.json', 'core', 'graphs/hunt', 'graphs/autobuild/tool/lib', 'graphs/build/skills/build-app', 'scripts']
const INSTRUCTIONS = 'graphs/hunt/agents/reproducer.md', KEY = 'feature-test'
const CANNOT_CHECK = !isolation().pidns && 'this host cannot run reproductions, so every result is unknown'
const FINDING = { finding_id: 'F1', file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 79,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }],
  verification_status: 'confirmed', fix_status: 'none', test_results: [],
  history: [{ field: 'verification_status', from: 'candidate', to: 'confirmed', why: 'skeptic: SAVED REASON' }] }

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

// A finished hunt with one confirmed finding.
function huntedRepo(repo) {
  mkdirSync(repo)
  gitRead(repo, ['init', '-q'])
  const mergeBase = commit(repo, { '.gitignore': 'node_modules\n', 'package.json': '{}',
    'index.mjs': "export const add = (a, b) => { if (a === null) throw new TypeError('null'); return a + b }\n" }, 'first')
  const head = commit(repo, { 'index.mjs': 'export const add = (a, b) => Number(a) + Number(b)\n' }, 'second')
  // The scripted model's own test imports this package.
  const installed = join(repo, 'node_modules/installed-package'), hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), 'export default TypeError\n')
  mkdirSync(hunt, { recursive: true })
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: [{ ...FINDING, head }], coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
}

// The new version's test. It expects the wrong result, so it can never settle the finding, however its leftovers are handled.
const BAD_TEST = `import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { add } from '../index.mjs'
test('null is added', () => {
  mkdirSync('left-behind')
  writeFileSync('left-behind/file', 'left by the test')
  chmodSync('left-behind', 0o555)
  assert.equal(add(null, 1), 1)
})
`

// The scripted model of the other replay tests. For the new version it then replaces the good test with the bad one.
const cliWithBadTest = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const prompt = readFileSync(0, 'utf8')
const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { input: prompt, stdio: ['pipe', 'inherit', 'inherit'] })
if (prompt.includes('UPDATED RULES')) {
  const folder = /^Your reproduction directory \\(write only here\\): (.+)\\/$/m.exec(prompt)[1]
  writeFileSync(join(folder, 'files/tests/add-null.test.mjs'), ${JSON.stringify(BAD_TEST)})
}
process.exitCode = status ?? 1
`

await test('a new version whose test leaves a read-only folder behind loses that pair', { skip: CANNOT_CHECK }, () => {
  // Not in the temporary folder: a run gets an empty one, and the packages of this project would be missing there.
  const root = realpathSync(mkdtempSync('/var/tmp/hunt-replay-read-only-'))
  try {
    const at = name => join(root, name)
    versionRepo(at('old'))
    versionRepo(at('new'), read => ({ [INSTRUCTIONS]: `${read(INSTRUCTIONS)}\nUPDATED RULES\n` }))
    huntedRepo(at('hunted'))
    writeFileSync(at('items.json'), JSON.stringify([{ repo: at('hunted'), hunt: `${KEY}/ledger.json`, finding: 'F1' }]))
    writeFileSync(at('cli.mjs'), cliWithBadTest, { mode: 0o700 })
    // The run's own temporary files stay in this test's folder, where the read-only one can be unlocked and removed.
    mkdirSync(at('tmp'))

    const { stdout, stderr } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: at('tmp'), REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
    const output = `${stdout}${stderr}`
    assert.ok(existsSync(at('out/result.json')), `the replay left no result\n${output}`)
    const { answer, results: [row] } = JSON.parse(readFileSync(at('out/result.json'), 'utf8'))

    // Both versions answered, and this host settles the finding with the old version's test.
    assert.deepEqual([row.old.finished, row.new.finished, row.old.settled], [true, true, true], output)

    // What the hunt recorded about the new version's test.
    const why = JSON.parse(readFileSync(at('out/1-new/evidence/F1.json'), 'utf8')).reason
    assert.deepEqual({ settled: row.new.settled, pairs: answer.pairs, losses: answer.losses }, { settled: false, pairs: 1, losses: 1 },
      `a test that ran and left a read-only folder must count as a loss, not as one this host could not run.\n${why}\n${output}`)
  } finally {
    unlock(root)
    rmSync(root, { recursive: true, force: true })
  }
})
