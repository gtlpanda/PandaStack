// A gate decision that cannot read the git fact it needs denies (merge-policy P7b1a hunt F2). The gate runs git
// with no inherited GIT_* and no user or system config, so git can refuse a repository the user's own git
// accepts (a global safe.directory for a checkout another uid owns). A test cannot own a file as another uid,
// so it makes git refuse the repository the same way for every caller: an unknown repository format version.
import { join } from 'node:path'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
function fixture(work) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'gate-unreadable-')))
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  const decide = command => gateDecision(command, repo, { env: { PANDASTACK_REVIEW_GATE: '1', PANDASTACK_GATE_GH: '/no/real/gh' } })
  try {
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    git('remote', 'add', 'origin', 'git@github.com:acme/widget.git')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    work({ git, decide, refuse: () => git('config', 'core.repositoryformatversion', '99') })
  } finally { rmSync(repo, { recursive: true, force: true }) }
}

await test('a push the gate cannot place, because git will not read the repository, is denied (P7b1a hunt F2)', () => fixture(({ decide, refuse }) => {
  assert.match(decide('git push'), /default branch/, 'readable: on main, a bare push is denied for what it is')
  refuse()
  for (const cmd of ['git push', 'git push origin HEAD', 'git push origin @', 'git push -u origin HEAD', 'git push origin feat', 'git push origin trunk']) {
    assert.match(String(decide(cmd)), /cannot read this repository/, cmd)
  }
  assert.equal(decide('git push --dry-run origin main'), null, 'a dry run sends nothing')
}))
