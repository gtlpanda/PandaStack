// Run the replay command end to end with a scripted model CLI that leaves a file or folder nobody can read beside its
// test. The logs of that step cannot be copied whole, which must not cost the replay the answer it already has.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const REPO = fileURLToPath(new URL('..', import.meta.url))
const COMMAND = join(REPO, 'scripts/evals/hunt-replay.mjs'), CLI = join(REPO, 'tests/fixtures/hunt-replay-cli.mjs')
const VERSION_FILES = ['agent-config.json', 'core', 'graphs/hunt', 'graphs/autobuild/tool/lib', 'graphs/build/skills/build-app', 'scripts']
const INSTRUCTIONS = 'graphs/hunt/agents/reproducer.md', KEY = 'feature-test'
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
  // The scripted model's test imports this package.
  const installed = join(repo, 'node_modules/installed-package'), hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), 'export default TypeError\n')
  mkdirSync(hunt, { recursive: true })
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: [{ ...FINDING, head }], coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
}

// The scripted model of the other replay tests, which also leaves an unreadable entry in its reproduction folder.
const cliWithLocked = kind => `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const prompt = readFileSync(0, 'utf8')
const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { input: prompt, stdio: ['pipe', 'inherit', 'inherit'] })
const locked = join(/^Your reproduction directory \\(write only here\\): (.+)\\/$/m.exec(prompt)[1], 'locked')
${{ folder: 'mkdirSync(locked)', file: "writeFileSync(locked, 'left by the step')", pipe: "spawnSync('mkfifo', [locked])" }[kind]}
chmodSync(locked, 0o000)
process.exitCode = status ?? 1
`

// Links are not followed.
function makeRemovable(folder) {
  chmodSync(folder, 0o700)
  for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) makeRemovable(join(folder, entry.name))
}

for (const kind of ['file', 'folder', 'pipe']) await test(`a step that leaves an unreadable ${kind} beside its test keeps its finished answer`, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-locked-')))
  try {
    const at = name => join(root, name)
    versionRepo(at('old'))
    versionRepo(at('new'), read => ({ [INSTRUCTIONS]: `${read(INSTRUCTIONS)}\nUPDATED RULES\n` }))
    huntedRepo(at('hunted'))
    writeFileSync(at('items.json'), JSON.stringify([{ repo: at('hunted'), hunt: `${KEY}/ledger.json`, finding: 'F1' }]))
    writeFileSync(at('cli.mjs'), cliWithLocked(kind), { mode: 0o700 })

    const { stdout, stderr, status, signal } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'],
    { encoding: 'utf8', env: { ...process.env, REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
    const output = `${stdout}${stderr}exit ${status}, signal ${signal}`
    assert.ok(existsSync(at('out/result.json')), `BUGHUNT-F19 the replay left no result\n${output}`)
    const { results: [{ old, new: next }] } = JSON.parse(readFileSync(at('out/result.json'), 'utf8'))
    assert.equal(old.finished, true, `BUGHUNT-F19 a log copy that failed replaced the finished answer of the old version\n${output}`)
    assert.equal(next.finished, true, `BUGHUNT-F19 the new version must be replayed and keep its finished answer too\n${output}`)
    assert.equal(readFileSync(at('calls.jsonl'), 'utf8').trim().split('\n').length, 2, `BUGHUNT-F19 one step is sent per version\n${output}`)
    assert.deepEqual(readdirSync(at('state/holds')), [], `BUGHUNT-F19 a finished item is not left held\n${output}`)
  } finally {
    makeRemovable(root)
    rmSync(root, { recursive: true, force: true })
  }
})
