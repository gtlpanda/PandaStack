// A user can move a tracked folder to another disk and leave a link in its place. A node_modules link that Git tracks in
// that folder still came with a commit, so a run does not get the packages that it leads to.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { throughCommittedLink } from '../skills/bughunt/evidence.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

// The saved reproduction. It fails without its own marker when the run gets the packages that the link leads to.
const REPRODUCTION = `import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { sum } from '../sum.mjs'
const packages = new URL('../node_modules', import.meta.url)
assert.deepEqual(existsSync(packages) ? readdirSync(packages) : [], [], 'the run has packages from the tracked link')
assert.equal(sum(2, 2), 4, 'BUGHUNT-F1 sum subtracts')
`

await test('a tracked node_modules link in a folder that the user moved and linked back is not followed', { skip: NO_ISOLATION }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moved-tracked-link-')))
  try {
    const repo = join(root, 'repo'), app = join(repo, 'app'), moved = join(root, 'data/app'), shared = join(root, 'shared/node_modules')
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    put(join(shared, 'outer/index.js'), 'export default 4\n')
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(app, 'package.json'), '{"type":"module"}')
    put(join(app, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(app, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')
    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])

    // The branch that is checked out during the hunt tracks the link.
    git('checkout', '-q', '-b', 'links')
    symlinkSync(shared, join(app, 'node_modules'))
    git('add', '-f', 'app/node_modules'); git('commit', '-qm', 'a link')
    mkdirSync(dirname(moved))
    renameSync(app, moved)
    symlinkSync(moved, app)
    assert.match(git('ls-files', '--stage'), /^120000 .*\tapp\/node_modules$/m)
    assert.ok(existsSync(join(app, 'node_modules/outer')), 'the tracked link leads to the shared packages')

    put(join(state, 'repro/F1/repro.json'), JSON.stringify({ test_file: 'app/tests/sum.test.mjs' }))
    put(join(state, 'repro/F1/files/app/tests/sum.test.mjs'), REPRODUCTION)
    const result = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), 'repro', state, 'F1'], { encoding: 'utf8' })
    const out = result.stdout + result.stderr
    const head = JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8')).runs.find(({ arm }) => arm === 'head')
    assert.ok(head, out)
    assert.doesNotMatch(head.tail, /the run has packages from the tracked link/,
      `BUGHUNT-F2 a tracked node_modules link is followed when the user moved its folder and linked it back:\n${out}`)
    assert.match(out, /^EVIDENCE: REPRODUCED F1$/m, out)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Every way to a node_modules below a link of the user. `tracked`: the place of the link that Git tracks, or none.
const WAYS = [
  { name: 'a moved folder without a tracked link', tracked: null, links: [['app', 'MOVED']], asked: 'app/node_modules', through: false },
  { name: 'a moved folder', tracked: 'app/node_modules', links: [['app', 'MOVED']], asked: 'app/node_modules', through: true },
  { name: 'a moved folder further up', tracked: 'libs/app/node_modules', folder: 'libs', links: [['libs', 'MOVED']], asked: 'libs/app/node_modules', through: true },
  { name: 'a link of the user to a moved folder', tracked: 'app/node_modules', links: [['app', 'MOVED'], ['mine', 'app']], asked: 'mine/node_modules', through: true },
  { name: 'a link of the user with .. in it', tracked: 'app/node_modules', links: [['app', 'MOVED'], ['mine', 'app/src/..']], asked: 'mine/node_modules', through: true },
  { name: 'a link of the user beside a tracked one', tracked: 'app/node_modules', links: [['mine', 'other']], asked: 'mine/node_modules', through: false },
]
for (const { name, tracked, folder = 'app', links, asked, through } of WAYS) await test(`Git is asked about the place in the checkout: ${name}`, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moved-tracked-link-')))
  try {
    const repo = join(root, 'repo'), moved = join(root, 'data/moved'), shared = join(root, 'shared/node_modules')
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    put(join(shared, 'outer/index.js'), '')
    const app = tracked ? dirname(tracked) : 'app'
    put(join(repo, app, 'src/index.js'), '')
    mkdirSync(join(repo, 'other/node_modules'), { recursive: true })
    if (tracked) symlinkSync(shared, join(repo, tracked))
    git('init', '-q', '-b', 'main')
    git('add', '-f', '.'); git('commit', '-qm', 'base')
    if (!tracked) symlinkSync(shared, join(repo, app, 'node_modules')) // the user's own, below a folder that Git tracks
    mkdirSync(dirname(moved))
    for (const [link, target] of links) {
      if (target === 'MOVED') renameSync(join(repo, folder), moved)
      symlinkSync(target === 'MOVED' ? moved : target, join(repo, link))
    }
    assert.ok(existsSync(join(repo, asked)))
    assert.equal(throughCommittedLink(repo, join(repo, asked)), through)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
