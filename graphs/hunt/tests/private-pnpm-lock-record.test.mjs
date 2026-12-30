// pnpm keeps its record of what is installed in node_modules/.pnpm/lock.yaml. A suite that installs or removes
// packages rewrites that record, and only the run's own copy of it may change.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// Stands in for an install, so the test needs no pnpm: a plain write to the record, which follows a link at that path.
const suite = `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('node_modules/.pnpm', { recursive: true })
writeFileSync('node_modules/.pnpm/lock.yaml', 'by the run')
`

await test('a suite that rewrites pnpm\'s lock.yaml record leaves the repo\'s own record as it was', { skip: NO_ISOLATION }, () => {
  const root = mkdtempSync(join(tmpdir(), 'private-pnpm-lock-'))
  try {
    const repo = join(root, 'repo'), record = join(repo, 'node_modules/.pnpm/lock.yaml')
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
    put(record, 'the record')

    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
    const { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), fix = join(state, 'fix')
    git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
    put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    // PASS means the suite ran to its end, so its write to the record took place.
    const checked = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8' })
    assert.match(checked.stdout, /^FIX: PASS F1$/m, checked.stdout + checked.stderr)

    assert.equal(readFileSync(record, 'utf8'), 'the record', 'a suite run wrote through a link into the repo\'s own node_modules/.pnpm/lock.yaml')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
