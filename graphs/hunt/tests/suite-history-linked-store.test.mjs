// A repo can borrow objects from a store by a path that goes through a link in a shared folder. The run of a suite sees the
// store but not that link, so Git in the run must not be led there: it would complain at each command.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const BUGHUNT = join(REPO, 'graphs/hunt/skills/bughunt')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

// The store lies in a folder that is not shared. Nothing is written in the one of this machine: the test mounts an empty
// folder in memory there, which only its own processes see.
const STORE = '/var/tmp'
const inStore = command => ['-cm', '--keep-caps', 'sh', '-c',
  `mount -n -t tmpfs -o mode=1777 tmpfs ${STORE} && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"`, 'sh', ...command]
// Whether this machine can limit what a run writes, asked as in file-limit.mjs. But "/" can be read-only already, as it is
// where this test itself runs limited: then there is nothing to change.
const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _
  case $options in ro|ro,*) ;; *) mount -n -o "remount,bind,ro\${options#rw}" / /;; esac; }`
const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')
const NO_STORE = NO_LIMIT || (spawnSync('unshare', inStore(['true'])).status === 0 ? false : `this machine cannot mount a folder at ${STORE} without root`)

const SUITE = (first, readable) => `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
const stderr = (...args) => spawnSync('git', args, { encoding: 'utf8' }).stderr
test('Git has nothing to complain about', () => {
  assert.equal(stderr('status', '--porcelain'), '')
  assert.equal(stderr('cat-file', '-e', '${first}'), '')
  ${readable ? `assert.equal(spawnSync('git', ['cat-file', '-e', '${first}']).status, 0, 'the older commit can be read')` : ''}
})\n`

// Repairs nothing real in a repo that borrows the objects of <STORE>/main, and returns what the check says. `by`: whether the
// repo names that store by its own 'path', through a 'link' in the temporary folder, through an 'inner' link in the repo, or
// through a 'chain' of the two. Or by a link that a run gets back, because a 'tool' on PATH lies behind it; or by an inner link
// with '..' in its text, after another link ('dots'). The older commit must be readable where the run sees the whole way.
const READABLE = ['path', 'inner', 'tool', 'dots']
function checked(by) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'suite-linked-store-'))), main = join(STORE, 'main'), repo = join(root, 'other')
  try {
    mkdirSync(main)
    git(main, 'init', '-q', '-b', 'main')
    put(join(main, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    put(join(main, 'value.mjs'), 'export const value = "of the first commit"\n')
    git(main, 'add', '.'); git(main, 'commit', '-qm', 'first')
    const first = git(main, 'rev-parse', 'HEAD')
    git(root, 'clone', '-q', '--shared', main, repo)
    symlinkSync(STORE, join(root, 'code'))
    const named = { path: main, link: join(root, 'code/main'), tool: join(root, 'code/main') }[by] ?? join(repo, '.git/store')
    if (by === 'inner' || by === 'chain') symlinkSync(by === 'inner' ? main : join(root, 'code/main'), named)
    if (by === 'dots') { mkdirSync(join(STORE, 'deep')); symlinkSync(join(STORE, 'deep'), join(repo, '.git/m')); symlinkSync('m/../main', named) }
    if (by === 'tool') { mkdirSync(join(STORE, 'tools')); env.PATH = `${join(root, 'code/tools')}:${env.PATH}` }
    writeFileSync(join(repo, '.git/objects/info/alternates'), join(named, '.git/objects') + '\n')
    git(repo, 'checkout', '-q', '-b', 'feature')
    put(join(repo, 'value.mjs'), 'export const value = "of the feature"\n')
    put(join(repo, 'tests/suite.test.mjs'), SUITE(first, READABLE.includes(by)))
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'feature')
    const intake = spawnSync(process.execPath, [join(BUGHUNT, 'intake.mjs'), repo], { encoding: 'utf8', env })
    assert.equal(intake.status, 0, intake.stderr + intake.stdout)
    const state = dirname(intake.stdout.split('\n')[0])
    git(repo, 'worktree', 'add', '-q', '-b', 'bughunt/' + JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')).key, join(state, 'fix'), 'feature')
    put(join(state, 'fix/value.mjs'), 'export const value = "of the repair"\n')
    return spawnSync(process.execPath, [join(BUGHUNT, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8', env }).stdout
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// This file runs itself where the store is mounted.
function checkedInStore(by) {
  const r = spawnSync('unshare', inStore([process.execPath, fileURLToPath(import.meta.url), 'checked', by]), { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  return r.stdout
}

if (process.argv[2] === 'checked') process.stdout.write(checked(process.argv[3]))
else await test('Git in the suite does not complain about a borrowed store that the repo reaches through a link in a shared folder', { skip: NO_STORE }, () => {
  const PASS = /the suite passes\nFIX: PASS F1\n$/
  const direct = checkedInStore('path')
  assert.doesNotMatch(direct, /FILES: not limited/, direct)
  assert.match(direct, PASS, `the suite must pass where the repo names the store by its own path:\n${direct}`)
  const linked = checkedInStore('link')
  assert.match(linked, PASS, `BUGHUNT-F3 Git in the suite is led to a store by a link that the run does not have:\n${linked}`)
  for (const by of ['inner', 'chain', 'tool', 'dots']) { const out = checkedInStore(by); assert.match(out, PASS, `${by}:\n${out}`) }
})
