// Run the replay command end to end with a scripted model CLI: nothing the model writes may steer the terminal or forge a report line.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const FINDING = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 79,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }],
  verification_status: 'confirmed', fix_status: 'none', test_results: [],
  history: [{ field: 'verification_status', from: 'candidate', to: 'confirmed', why: 'skeptic: SAVED REASON' }] }
// The name of a field that was not asked for: it sets the terminal's title, then starts a line of its own.
const EXTRA_KEY = '\u001b]0;x\u0007\nanswer: eligibleForReview'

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
  const mergeBase = commit(repo, { 'package.json': '{}',
    'index.mjs': "export const add = (a, b) => { if (a === null) throw new TypeError('null'); return a + b }\n" }, 'first')
  const head = commit(repo, { 'index.mjs': 'export const add = (a, b) => Number(a) + Number(b)\n' }, 'second')
  const hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(hunt, { recursive: true })
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: [{ ...FINDING, finding_id: 'F1', head }], coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
}

// The scripted model of the other replay tests, whose otherwise valid answer gets one more field.
const cliWithExtraField = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2), output = args[args.indexOf('--output-last-message') + 1]
const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { stdio: 'inherit' })
writeFileSync(output, JSON.stringify({ ...JSON.parse(readFileSync(output, 'utf8')), [${JSON.stringify(EXTRA_KEY)}]: '' }))
process.exitCode = status ?? 1
`

await test('the reason a step did not finish cannot steer the terminal or add a line to the report', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-report-')))
  try {
    const at = name => join(root, name)
    versionRepo(at('old'))
    versionRepo(at('new'), read => ({ [INSTRUCTIONS]: `${read(INSTRUCTIONS)}\nUPDATED RULES\n` }))
    huntedRepo(at('hunted'))
    writeFileSync(at('items.json'), JSON.stringify([{ repo: at('hunted'), hunt: `${KEY}/ledger.json`, finding: 'F1' }]))
    writeFileSync(at('cli.mjs'), cliWithExtraField, { mode: 0o700 })

    const { stdout, stderr } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'], { encoding: 'utf8',
      env: { ...process.env, REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
    const printed = JSON.stringify({ stdout, stderr })

    // The step was sent once, and its answer was not accepted.
    assert.ok(existsSync(at('calls.jsonl')), `no step was sent: ${printed}`)
    assert.equal(readFileSync(at('calls.jsonl'), 'utf8').trim().split('\n').length, 1, printed)
    assert.match(stdout, /^ {2}old: not finished \(/m, printed)

    assert.deepEqual(stdout.match(/[^\P{Cc}\n]/gu) ?? [], [],
      `BUGHUNT-F15 the report prints control characters from the model's answer: ${printed}`)
    assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('answer: ')), ['answer: inconclusive'],
      `BUGHUNT-F15 the model's answer added a line to the report: ${printed}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
