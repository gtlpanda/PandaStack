// gate-carry-base-race.test.mjs - the merge hook (gate.mjs) while another process in the same clone fetches the base.
// The hook carries a hunt across a merge of the base only against the live base: the commit whose merge policy it reads
// must itself be the branch's tip on GitHub, not only origin/<base> as it stands after someone else's fetch.
// Runs under node --test and the workflow harness. The fixture is a real temp repo with a fake gh.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import nodeTest from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'

const test = process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url ? nodeTest : workflowTest
const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const POLICY = '.pandastack/merge-policy.json'
const URL_7 = 'https://github.com/o/r/pull/7'
const TIP_READ = 'api --hostname github.com repos/o/r/branches/main --jq .commit.sha'

// PR 7 (feat into main): hunted at head, then main's tip was merged into it (merged). origin/main is that tip.
// decide(live, fetched) is the gate's answer to the merge when GitHub's main is at live. With fetched, another process
// fetches while gh reads the branch: origin/main is at fetched by the time gh answers.
function fixture(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-base-race-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
  const commit = (path, text) => { put(join(repo, path), text); git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD') }
  try {
    git('init', '-q', '-b', 'main')
    commit('a.js', 'a\n')
    const base = commit(POLICY, J({ version: 1, carryOver: true }))
    git('switch', '-qc', 'feat')
    const head = commit('a.js', 'changed\n')
    git('switch', '-q', 'main')
    const tip = commit('c.js', 'c\n')
    git('switch', '-q', 'feat')
    git('merge', '-q', '--no-edit', 'main')
    const merged = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/main', tip)
    put(join(repo, '.git/bughunt/pr-7/ledger.json'), J({ version: 1, key: 'pr-7', target: { kind: 'pr', pr: 7, head, mergeBase: base, url: URL_7 },
      findings: [], coverage: [], routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
    const view = J({ number: 7, headRefOid: merged, headRefName: 'feat', baseRefName: 'main', url: URL_7 })
    const decide = (live, fetched = null) => {
      const gh = join(root, 'gh')
      writeFileSync(gh, `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const line = process.argv.slice(2).join(' ')
if (line.startsWith('pr view 7 ')) { process.stdout.write(${J(view)}); process.exit(0) }
if (line !== ${J(TIP_READ)}) { process.stderr.write('no answer for ' + line); process.exit(1) }
const fetched = ${J(fetched)}
if (fetched !== null) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  const r = spawnSync('git', ['-C', ${J(repo)}, 'update-ref', 'refs/remotes/origin/main', fetched], { env, stdio: 'inherit' })
  if (r.status !== 0) process.exit(1)
}
process.stdout.write(${J(live)} + '\\n')
`)
      chmodSync(gh, 0o755)
      return gateDecision(`gh pr merge 7 --merge --match-head-commit ${merged}`, repo, { env: { ...process.env, PANDASTACK_REVIEW_GATE: '', GH_REPO: '', GH_HOST: '', PANDASTACK_GATE_GH: gh } })
    }
    work({ git, commit, tip, decide })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a fetch of the base during the merge check never lets the policy of the older base carry the hunt', () => fixture(({ git, commit, tip, decide }) => {
  assert.equal(decide(tip), null, 'origin/main is GitHub\'s tip and its policy carries: the merge is allowed')
  // main moves on GitHub and turns carry-over off. This clone's origin/main is still the old tip when the check starts.
  git('switch', '-q', 'main')
  const newer = commit(POLICY, J({ version: 1, carryOver: false }))
  git('switch', '-q', 'feat')
  assert.equal(git('rev-parse', 'refs/remotes/origin/main'), tip)
  const raced = decide(newer, newer)
  assert.match(String(raced), /no finished \/bughunt covers PR #7/,
    `the merge is allowed on a carried hunt although GitHub's base has turned carry-over off (gate answered: ${raced})`)
  assert.equal(git('rev-parse', 'refs/remotes/origin/main'), newer, 'the other process fetched the base during the check')
}))
