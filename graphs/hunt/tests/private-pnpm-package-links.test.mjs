// pnpm links a package's dependencies next to it, in node_modules/.pnpm/<package>/node_modules. An install that
// changes a transitive dependency replaces such a link, and a run may do that only in its own export.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

// Stands in for an install that moves a's dependency from b@1.0.0 to b@1.1.0, so the test needs no pnpm.
const suite = `import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
const store = 'node_modules/.pnpm'
mkdirSync(store + '/b@1.1.0/node_modules/b', { recursive: true })
writeFileSync(store + '/b@1.1.0/node_modules/b/index.js', "module.exports = '1.1.0'")
mkdirSync(store + '/a@1.0.0/node_modules', { recursive: true })
rmSync(store + '/a@1.0.0/node_modules/b', { force: true })
symlinkSync('../../b@1.1.0/node_modules/b', store + '/a@1.0.0/node_modules/b')
`

await test('a suite that relinks a dependency of a pnpm package leaves the repo\'s own link as it was', { skip: NO_ISOLATION }, () => {
  const root = mkdtempSync(join(tmpdir(), 'private-pnpm-links-'))
  try {
    const repo = join(root, 'repo'), store = join(repo, 'node_modules/.pnpm')
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(repo, '.gitignore'), 'node_modules\n')
    put(join(repo, 'package.json'), '{"type":"module","scripts":{"test":"node suite.test.mjs"}}')
    put(join(repo, 'suite.test.mjs'), suite)
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')

    // The user's install, laid out as pnpm does it: a@1.0.0 depends on b@1.0.0.
    const dependency = join(store, 'a@1.0.0/node_modules/b'), installed = '../../b@1.0.0/node_modules/b'
    put(join(store, 'a@1.0.0/node_modules/a/index.js'), "module.exports = require('b')")
    put(join(store, 'b@1.0.0/node_modules/b/index.js'), "module.exports = '1.0.0'")
    symlinkSync(installed, dependency)
    symlinkSync('.pnpm/a@1.0.0/node_modules/a', join(repo, 'node_modules/a'))

    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
    const { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
    git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
    put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    // PASS means the suite ran to its end, so it did replace the link it sees.
    const checked = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8' })
    assert.match(checked.stdout, /^FIX: PASS F1$/m, checked.stdout + checked.stderr)

    assert.equal(readlinkSync(dependency), installed, 'a suite run replaced a dependency link inside the repo\'s own node_modules/.pnpm/a@1.0.0')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
