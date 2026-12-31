// Run the replay command end to end with a scripted model CLI, on a host that reaches its namespace limit during the new
// version's evidence recheck: the isolation probe still gets a namespace, the test itself does not. That host never ran the
// test, so the pair is not a complete pair.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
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

// The real unshare, except for the new version's `evidence.mjs recheck` process: its first namespace, the isolation probe,
// is given, and every later one fails as unshare does at the kernel's limit. `probed` and `refusals` record both.
const unshareAtLimit = (probed, refusals) => `#!/bin/sh
case "$(tr '\\0' ' ' < /proc/$PPID/cmdline)" in
  */new/graphs/hunt/skills/bughunt/evidence.mjs\\ recheck\\ *)
    if [ -e '${probed}' ]; then
      echo refused >> '${refusals}'
      echo 'unshare: unshare failed: No space left on device' >&2
      exit 1
    fi
    echo given > '${probed}' ;;
esac
PATH='${process.env.PATH}'
exec unshare "$@"
`

await test('a pair whose new test got no namespace after a good isolation probe is left out, not counted as a loss', () => {
  // Not in the temporary folder: a run gets an empty one, and the packages of this project would be missing there.
  const root = realpathSync(mkdtempSync('/var/tmp/hunt-replay-namespace-limit-'))
  try {
    const at = name => join(root, name)
    versionRepo(at('old'))
    versionRepo(at('new'), read => ({ [INSTRUCTIONS]: `${read(INSTRUCTIONS)}\nUPDATED RULES\n` }))
    huntedRepo(at('hunted'))
    writeFileSync(at('items.json'), JSON.stringify([{ repo: at('hunted'), hunt: `${KEY}/ledger.json`, finding: 'F1' }]))
    mkdirSync(at('bin'))
    writeFileSync(at('bin/unshare'), unshareAtLimit(at('probed'), at('refusals')), { mode: 0o700 })

    const { stdout, stderr } = spawnSync(process.execPath, [COMMAND, '--old', at('old'), '--new', at('new'), '--items', at('items.json'),
      '--out', at('out'), '--provider', 'codex', '--model', 'test-model', '--effort', 'high', '--run'],
    { encoding: 'utf8', env: { ...process.env, PATH: [at('bin'), process.env.PATH].join(delimiter), REPLAY_FAKE_DIR: root,
      PANDASTACK_HUNT_REPLAY_STATE: at('state'), AUTOBUILD_CODEX_BIN: CLI } })
    const output = `${stdout}${stderr}`
    assert.ok(existsSync(at('out/result.json')), `the replay left no result\n${output}`)
    const { answer, results: [{ old, new: next }] } = JSON.parse(readFileSync(at('out/result.json'), 'utf8'))

    // Both versions wrote the same good test, and this host could run the old version's.
    assert.deepEqual([old.finished, next.finished], [true, true], output)
    assert.equal(old.settled, CAN_CHECK ? true : null, output)
    // The new version's recheck passed its probe, and then its test got no namespace.
    assert.deepEqual([existsSync(at('probed')), existsSync(at('refusals'))], [CAN_CHECK, CAN_CHECK], output)

    const { reason } = JSON.parse(readFileSync(at('out/1-new/evidence/F1.json'), 'utf8'))
    assert.deepEqual({ settled: next.settled, pairs: answer.pairs, losses: answer.losses }, { settled: null, pairs: 0, losses: 0 },
      `this host never ran the new version's test (${reason}), but the result counts against that version\n${output}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
