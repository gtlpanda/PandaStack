// A user can move a tracked folder to another disk and leave a link in its place. Git does not track that link, so a run
// still gets the packages that are installed behind it.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }) }
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

// Stands in for vitest. A start script that is a file, as pnpm makes it, is copied into the export, so the run can start it
// although it does not see the folder behind the link.
const vitest = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
process.exit(spawnSync(process.execPath, ['--test', process.argv[3]], { stdio: 'inherit' }).status)
`

await test('the packages behind a link that the user put in place of a tracked folder are linked', { skip: NO_ISOLATION }, () => {
  const root = mkdtempSync(join(tmpdir(), 'user-link-'))
  try {
    const repo = join(root, 'repo'), app = join(repo, 'app'), moved = join(root, 'data/app')
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(repo, '.gitignore'), 'node_modules\n')
    put(join(app, 'package.json'), '{"type":"module","devDependencies":{"vitest":"1.0.0"}}')
    put(join(app, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(app, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')
    const state = dirname(run(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])

    put(join(app, 'node_modules/.bin/vitest'), vitest, 0o755)
    mkdirSync(dirname(moved))
    renameSync(app, moved)
    symlinkSync(moved, app)
    // Git tracks files below app, and no link.
    assert.doesNotMatch(git('ls-files', '--stage'), /^120000 /m)

    put(join(state, 'repro/F2/repro.json'), JSON.stringify({ test_file: 'app/tests/sum.test.mjs' }))
    put(join(state, 'repro/F2/files/app/tests/sum.test.mjs'), "import assert from 'node:assert/strict'\nimport { sum } from '../sum.mjs'\nassert.equal(sum(2, 2), 4, 'BUGHUNT-F2 sum subtracts')\n")
    const result = spawnSync(process.execPath, [join(skill, 'evidence.mjs'), 'repro', state, 'F2'], { encoding: 'utf8' })
    const out = result.stdout + result.stderr
    assert.doesNotMatch(out, /vitest is not installed/, `BUGHUNT-F1 the user's own link in place of a tracked folder is taken for a committed one, so its packages are not linked:\n${out}`)
    assert.match(out, /^EVIDENCE: REPRODUCED F2$/m, out)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
