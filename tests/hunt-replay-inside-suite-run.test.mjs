// The replay tests are part of this repo's own suite, and a hunt runs that suite with its files limited (evidence.mjs
// runSuiteIn). They must be able to make their fixtures there.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as evidence from '../graphs/hunt/skills/bughunt/evidence.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const REPO = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const REPLAY_TEST = 'prints the plan and sends nothing without --run'

// Whether this machine can make such mounts, asked without the code under test: a fault there must fail, not skip.
const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" / /; }`
const NO_LIMIT = !evidence.isolation().pidns ? 'a suite run needs Linux namespace isolation (bughunt evidence.mjs)'
  : spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
    ? false : 'this machine cannot make mounts read-only without root'

await test('a replay test can make its fixture inside the suite run of a hunt', { skip: NO_LIMIT }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'replay-in-suite-')))
  try {
    // As runSuiteIn does it: the suite's copy of the repo and the capture folder are the run's own; `repo` is the user's checkout.
    const capture = join(root, 'capture'), repo = join(root, 'repo')
    for (const folder of [capture, repo]) mkdirSync(folder)
    // A version of evidence.mjs without limitFiles runs its suites unlimited.
    const files = evidence.limitFiles ? evidence.limitFiles([REPO, capture], repo) : { args: null }
    if (evidence.limitFiles) assert.ok(files.args, files.problem)
    const [program, ...args] = evidence.wrapIsolation([process.execPath, '--test-reporter=tap', `--test-name-pattern=${REPLAY_TEST}`,
      join(REPO, 'tests/hunt-replay.test.mjs')], 60_000, files.args)
    const result = spawnSync(program, args, { cwd: REPO, env: { ...evidence.sandboxEnv(), ...files.env }, encoding: 'utf8', timeout: 75_000 })
    const output = result.stdout + result.stderr
    assert.doesNotMatch(output, /EROFS[^\n]*mkdtemp/, `BUGHUNT-F11 the replay fixture cannot be made in a hunt's suite run: its folder is read-only there\n${output}`)
    assert.equal(result.status, 0, output)
    assert.match(output, new RegExp(`^ok \\d+ - ${REPLAY_TEST}$`, 'm'), output)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
