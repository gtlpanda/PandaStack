// A replay gives the test of a finding the same packages as a normal hunt, also when Git tracks a node_modules link.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NO_ISOLATION } from '../graphs/hunt/tests/isolation.mjs'
import { copyHunted, REPLAY_BASE, REPLAY_BRANCH } from '../scripts/evals/hunt-replay-copy.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const HUNT = fileURLToPath(new URL('../graphs/hunt/skills/bughunt', import.meta.url))
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

// The saved reproduction. It fails without its marker when the run gets the packages that the link leads to.
const REPRODUCTION = `import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { sum } from '../sum.mjs'
const packages = new URL('../node_modules', import.meta.url)
assert.deepEqual(existsSync(packages) ? readdirSync(packages) : [], [], 'the run has packages from the tracked link')
assert.equal(sum(2, 2), 4, 'BUGHUNT-F1 sum subtracts')
`

function intake(repo, branch, base) {
  const { stdout, stderr } = spawnSync(process.execPath, [join(HUNT, 'intake.mjs'), repo, '--branch', branch, '--base', base], { encoding: 'utf8' })
  assert.match(stdout, /^INTAKE: OK/m, stdout + stderr)
  return dirname(stdout.split('\n')[0])
}

function reproduce(state) {
  put(join(state, 'repro/F1/repro.json'), JSON.stringify({ test_file: 'tests/f1.test.mjs' }))
  put(join(state, 'repro/F1/files/tests/f1.test.mjs'), REPRODUCTION)
  const { stdout, stderr } = spawnSync(process.execPath, [join(HUNT, 'evidence.mjs'), 'repro', state, 'F1'], { encoding: 'utf8' })
  const verdict = /^EVIDENCE: (\S+) F1$/m.exec(stdout)?.[1]
  assert.ok(verdict, stdout + stderr)
  return { verdict, output: stdout.trim() }
}

// One finding, run by a normal hunt of the repository and by a hunt of its replay copy.
function bothHunts(root, linkIsInHuntedCommit) {
  const repo = join(root, 'source'), copy = join(root, 'copy')
  put(join(root, 'shared/node_modules/outer/index.js'), 'export default 4\n')
  put(join(repo, 'package.json'), '{"type":"module"}')
  gitRead(repo, ['init', '-q', '-b', 'main'])
  const commit = message => {
    gitRead(repo, ['add', '-f', '.'])
    gitRead(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', message])
    return gitRead(repo, ['rev-parse', 'HEAD'])
  }
  const link = () => symlinkSync('../shared/node_modules', join(repo, 'node_modules'))

  put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
  if (linkIsInHuntedCommit) link()
  const mergeBase = commit('base')
  gitRead(repo, ['checkout', '-q', '-b', 'feature'])
  put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
  const head = commit('feature')
  const normalState = intake(repo, 'feature', 'main')
  if (!linkIsInHuntedCommit) {
    gitRead(repo, ['checkout', '-q', '-b', 'links'])
    link()
    commit('a link')
  }
  assert.ok(existsSync(join(repo, 'node_modules/outer')), 'the tracked link leads to the shared packages')

  copyHunted({ root: repo, common: join(repo, '.git') }, { head, mergeBase }, copy)
  return { normal: reproduce(normalState), replay: reproduce(intake(copy, REPLAY_BRANCH, REPLAY_BASE)) }
}

await test('a replay follows a tracked node_modules link only where a normal hunt does', { skip: NO_ISOLATION }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-copy-tracked-link-')))
  try {
    const cases = { 'link in the hunted commit': bothHunts(join(root, 'hunted'), true),
      'link only in the current checkout': bothHunts(join(root, 'checkout'), false) }
    const verdicts = hunt => Object.fromEntries(Object.entries(cases).map(([name, hunts]) => [name, hunts[hunt].verdict]))
    assert.deepEqual(verdicts('replay'), verdicts('normal'),
      `BUGHUNT-F2 a replay follows a tracked node_modules link that a normal hunt refuses: ${JSON.stringify(cases, null, 2)}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('a replay copy gets no packages through a tracked link below a folder that the user moved', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-copy-moved-folder-')))
  try {
    const repo = join(root, 'source')
    put(join(root, 'shared/node_modules/outer/index.js'), '')
    for (const app of ['app', 'own']) put(join(repo, app, 'package.json'), '{}')
    symlinkSync(join(root, 'shared/node_modules'), join(repo, 'app/node_modules'))
    gitRead(repo, ['init', '-q', '-b', 'main'])
    gitRead(repo, ['add', '-f', '.'])
    gitRead(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'base'])
    const head = gitRead(repo, ['rev-parse', 'HEAD'])
    symlinkSync(join(root, 'shared/node_modules'), join(repo, 'own/node_modules')) // the user's own: not tracked
    mkdirSync(join(root, 'data'))
    for (const app of ['app', 'own']) { renameSync(join(repo, app), join(root, 'data', app)); symlinkSync(join(root, 'data', app), join(repo, app)) }

    const copy = join(root, 'copy')
    // The commit without the link: what is in the copy then came from the user's folders.
    gitRead(repo, ['checkout', '-q', '--orphan', 'plain'])
    gitRead(repo, ['rm', '-q', '--cached', 'app/node_modules'])
    gitRead(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'plain'])
    const plain = gitRead(repo, ['rev-parse', 'HEAD'])
    gitRead(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    gitRead(repo, ['read-tree', head])
    copyHunted({ root: repo, common: join(repo, '.git') }, { head: plain, mergeBase: plain }, copy)
    assert.deepEqual(['app', 'own'].map(app => existsSync(join(copy, app, 'node_modules/outer'))), [false, true])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
