// The ignored .dev-native-projects-* folders four suites make in the checkout root. A stopped run leaves its folder
// there, and nothing removes another run's folder: no scan can prove that no process still uses it. So the one-copy
// guard of graphs/build/tests/limits.test.mjs must pass beside one, only read the checkout, and never reach a remote.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitEnv } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { test, summary } from '../scripts/workflow-harness.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const LIMITS = 'core/skills/native-runtime/limits.mjs'

// A small checkout of what the build limits suite needs; run() runs that suite in it and returns its output.
async function inCheckout(work) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'scratch-guards-')))
  const { GIT_NO_LAZY_FETCH, ...env } = gitEnv() // as a caller without that variable
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, env, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const run = () => {
    const r = spawnSync(process.execPath, ['graphs/build/tests/limits.test.mjs'], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 })
    return r.stdout + r.stderr
  }
  try {
    for (const dir of ['core', 'graphs', 'scripts']) cpSync(join(ROOT, dir), join(repo, dir), { recursive: true, filter: from => basename(from) !== 'node_modules' })
    copyFileSync(join(ROOT, 'agent-config.json'), join(repo, 'agent-config.json'))
    writeFileSync(join(repo, '.gitignore'), '/.dev-native-projects-*/\n')
    git('init', '-q')
    await work({ repo, git, run })
  } finally {
    chmodSync(repo, 0o700)
    rmSync(repo, { recursive: true, force: true })
  }
}
const PASSES = /^ {2}ok {3}one copy/m, FAILS = /^ {2}FAIL one copy/m

await test('the one-copy guard skips a scratch folder in the checkout root, and still finds any other copy', () => inCheckout(({ repo, run }) => {
  const copy = to => { mkdirSync(dirname(join(repo, to)), { recursive: true }); copyFileSync(join(repo, LIMITS), join(repo, to)) }
  copy('.dev-native-projects-abc123/kit/limits.mjs')
  assert.match(run(), PASSES)
  for (const other of ['graphs/copy.mjs', '.dev-native-projects-copy.mjs', 'graphs/.dev-native-projects-abc123/copy.mjs', '.dev-native-other/copy.mjs']) {
    copy(other)
    assert.match(run(), FAILS, other)
    rmSync(join(repo, other))
  }
}))

// Root, or a process with CAP_DAC_OVERRIDE, writes to a read-only folder all the same, so ask instead of assuming.
const probe = realpathSync(mkdtempSync(join(tmpdir(), 'scratch-guards-probe-')))
chmodSync(probe, 0o500)
const denied = spawnSync(process.execPath, ['--eval', 'fs.mkdirSync("made")'], { cwd: probe, encoding: 'utf8' })
const writable = existsSync(join(probe, 'made')) ? 'this account can write to a read-only folder' : false
chmodSync(probe, 0o700); rmSync(probe, { recursive: true, force: true })

await test('the one-copy guard passes in a checkout it cannot write to', { skip: writable }, () => inCheckout(({ repo, run }) => {
  assert.match(denied.stderr, /EACCES/)
  chmodSync(repo, 0o500)
  assert.throws(() => mkdirSync(join(repo, 'made')), { code: 'EACCES' })
  assert.match(run(), PASSES)
}))

await test('the one-copy guard writes nothing to the checkout, whoever runs it', () => inCheckout(({ repo, run }) => {
  const changed = () => ['', 'core', 'graphs', 'graphs/build/tests', dirname(LIMITS), '.git'].map(dir => statSync(join(repo, dir), { bigint: true }).mtimeNs)
  const before = changed()
  assert.match(run(), PASSES)
  assert.deepEqual(changed(), before)
}))

await test('the one-copy guard never contacts a remote, even when a sparse partial clone lacks a tracked .gitignore', () => inCheckout(({ repo, git, run }) => {
  const contacted = join(repo, '.git', 'contacted')
  mkdirSync(join(repo, 'graphs/sparse'))
  writeFileSync(join(repo, 'graphs/sparse/.gitignore'), 'only-here\n')
  git('add', '.'); git('commit', '-qm', 'all')
  const blob = git('rev-parse', 'HEAD:graphs/sparse/.gitignore')
  git('update-index', '--skip-worktree', 'graphs/sparse/.gitignore')
  rmSync(join(repo, 'graphs/sparse/.gitignore'))
  rmSync(join(repo, '.git/objects', blob.slice(0, 2), blob.slice(2)))
  writeFileSync(join(repo, 'graphs/sparse/untracked.txt'), '')
  appendFileSync(join(repo, '.git/config'), `[remote "origin"]\n\turl = file://${repo}/none\n\tpromisor = true\n\tpartialclonefilter = blob:none\n\tuploadpack = "touch '${contacted}'; false"\n`)
  const said = run()
  assert.equal(existsSync(contacted), false, 'the remote was contacted')
  assert.match(said, PASSES)
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
