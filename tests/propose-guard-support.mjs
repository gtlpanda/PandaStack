// A small repository for the tests of the propose guard, and one change to it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { guardChange, wordsIn } from '../scripts/propose-guard.mjs'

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
    put('docs/shown.md', 'It reads /home/shown/path.txt and says five words, of a message here.\nIt calls readFile(x, { yz }) and has nothing to do.\nMore new ones: open f, assert match out, read docs/notes/x.txt or config now.\n')
    put('scripts/locked.mjs', 'x\n')
    put('tests/old.test.mjs', 'old\n')
    const base = commit()
    // `own` is given: the names of this machine and its user decide no test.
    const guard = (from, to, { names = [], reports = [], own = [] } = {}) => guardChange({ repo: root, base: from, commit: to, names, reports, own })
    // The same change on a base that has each of its words, but no two of them together: what is refused then is refused as it is written.
    const guardWritten = (from, to, given) => {
      const apart = [...new Set(wordsIn(git('diff', '--no-renames', '--text', from, to)))].join(' 0\n')
      const [base, changed] = [from, to].map(at => { git('checkout', '-q', '--detach', at); put('docs/words.md', apart + '\n'); return commit() })
      return guard(base, changed, given)
    }
    const made = edit => { git('checkout', '-q', '--detach', base); edit(); return commit() }
    const change = (edit, names, reports, own) => guard(base, made(edit), { names, reports, own })
    const changeWritten = (edit, names, reports, own) => guardWritten(base, made(edit), { names, reports, own })
    return fn({ root, git, put, commit, change, changeWritten, made, guard, guardWritten, base })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

export const refused = (result, pattern) => {
  assert.equal(result.refusals.length, 1, JSON.stringify(result.refusals))
  assert.match(result.refusals[0], pattern)
}
