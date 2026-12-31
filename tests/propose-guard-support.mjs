// A small repository for the tests of the propose guard, and one change to it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { guardChange } from '../scripts/propose-guard.mjs'

export const TOOL = 'core/skills/gtm-brief/gtm-brief.mjs'
// Without GIT_DIR and the like: with them, as in a hook, these commands would write to the repository they name.
export const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }

export function repository(fn) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'propose-guard-')))
  const git = (...args) => {
    const run = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'core.excludesFile=/dev/null', ...args],
      { encoding: 'utf8', env: gitEnv })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout.trim()
  }
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  const commit = () => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'x'); return git('rev-parse', 'HEAD') }
  try {
    git('init', '-q', '--template=')
    put('autobuild.json', JSON.stringify({ frozen: ['spec', 'scripts/locked.mjs', 'tests/locked.test.mjs'] }))
    put('spec/offering-capabilities.json', JSON.stringify({ status: 'ok', assets: [{ source: 'a', sha256: 'a'.repeat(64) }] }))
    put(TOOL, 'one\ntwo\nthree\npublic-project\n')
    put('docs/shown.md', 'It reads /home/shown/path.txt and says five words, of a message here.\nIt calls readFile(x, { yz }) and has nothing to do.\n')
    put('scripts/locked.mjs', 'x\n')
    put('tests/old.test.mjs', 'old\n')
    const base = commit()
    // `own` is given: the names of this machine and its user decide no test.
    const change = (edit, names = [], reports = [], own = []) => {
      git('checkout', '-q', '--detach', base)
      edit()
      return guardChange({ repo: root, base, commit: commit(), names, reports, own })
    }
    return fn({ root, git, put, change, base })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

export const refused = (result, pattern) => {
  assert.equal(result.refusals.length, 1, JSON.stringify(result.refusals))
  assert.match(result.refusals[0], pattern)
}
