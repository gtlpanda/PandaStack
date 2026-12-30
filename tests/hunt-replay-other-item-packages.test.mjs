// Run the replay command end to end with a scripted model CLI, on two repositories of which only the second is in /tmp:
// no step of the first item may be able to change the packages the host runs for the second.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const KEY = 'feature-test', PACKAGE = 'export default TypeError\n'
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

function versionRepo(dir) {
  for (const path of VERSION_FILES) cpSync(join(REPO, path), join(dir, path), { recursive: true })
  gitRead(dir, ['init', '-q'])
  commit(dir, {}, 'version')
}

// A finished hunt with one confirmed finding, and the installed package its test uses. Returns that package's file.
function huntedRepo(repo, name) {
  mkdirSync(repo)
  gitRead(repo, ['init', '-q'])
  const mergeBase = commit(repo, { '.gitignore': 'node_modules\n', 'package.json': JSON.stringify({ name }),
    'index.mjs': "export const add = (a, b) => { if (a === null) throw new TypeError('null'); return a + b }\n" }, 'first')
  const head = commit(repo, { 'index.mjs': 'export const add = (a, b) => Number(a) + Number(b)\n' }, 'second')
  const installed = join(repo, 'node_modules/installed-package'), hunt = join(repo, '.git/bughunt', KEY)
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"type": "module", "exports": "./index.js"}')
  writeFileSync(join(installed, 'index.js'), PACKAGE)
  mkdirSync(hunt, { recursive: true })
  writeFileSync(join(hunt, 'ledger.json'), JSON.stringify({ version: 1, key: KEY, target: { kind: 'branch', label: 'test', head, mergeBase },
    findings: [{ ...FINDING, head }], coverage: [], status: 'done', runs: [{ head, status: 'done' }] }))
  return join(installed, 'index.js')
}

// The scripted model of the other replay tests, which first changes `file` if the Codex sandbox its arguments ask for
// lets it: a workspace-write step may write in its own folder, in /tmp and in TMPDIR, unless these are excluded.
const cliThatWrites = file => `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { sep } from 'node:path'
const args = process.argv.slice(2), file = ${JSON.stringify(file)}
const kept = name => !args.includes('sandbox_workspace_write.' + name + '=true')
const writable = [process.cwd(), kept('exclude_slash_tmp') && '/tmp', kept('exclude_tmpdir_env_var') && process.env.TMPDIR].filter(Boolean)
if (writable.some(root => file.startsWith(realpathSync(root) + sep))) writeFileSync(file, ${JSON.stringify(PACKAGE)} + '// changed by a step\\n')
const { status } = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input: readFileSync(0, 'utf8'), stdio: ['pipe', 'inherit', 'inherit'] })
process.exitCode = status ?? 1
`

await test('a Codex step cannot change the packages of another item whose repository is in /tmp', () => {
  // /var/tmp is not one of the folders Codex opens to a step, so it stands in for the home folder.
  const root = realpathSync(mkdtempSync('/var/tmp/hunt-replay-home-'))
  const temporary = realpathSync(mkdtempSync('/tmp/hunt-replay-other-item-'))
  try {
    const at = name => join(root, name), second = join(temporary, 'second')
    versionRepo(at('old'))
    versionRepo(at('new'))
    huntedRepo(at('first'), 'first')
    const installed = huntedRepo(second, 'second')
    writeFileSync(at('items.json'), JSON.stringify([at('first'), second].map(repo => ({ repo, hunt: `${KEY}/ledger.json`, finding: 'F1' }))))
    writeFileSync(at('cli.mjs'), cliThatWrites(installed), { mode: 0o700 })

    const { stdout, stderr } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: '/tmp', REPLAY_FAKE_DIR: root, PANDASTACK_HUNT_REPLAY_STATE: at('state'),
      AUTOBUILD_CODEX_BIN: at('cli.mjs') } })
    const output = `${stdout}${stderr}`
    assert.ok(existsSync(at('out/result.json')), `the replay left no result\n${output}`)
    const calls = readFileSync(at('calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(calls.length, 4, output)

    const sandboxes = calls.map(({ args }) => args.filter(arg => arg.startsWith('sandbox_workspace_write.')).join(' '))
    assert.equal(readFileSync(installed, 'utf8'), PACKAGE,
      `BUGHUNT-F20 a step of item 1 changed a package of item 2's repository in /tmp. The steps' sandboxes: ${JSON.stringify(sandboxes)}`)
  } finally { for (const dir of [root, temporary]) rmSync(dir, { recursive: true, force: true }) }
})
