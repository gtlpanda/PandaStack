// gate-gh-json-fields.test.mjs - the merge gate (skills/bughunt/gate.mjs) with a gh that has no baseRefOid JSON field.
// gh rejects a whole `--json` list for one field it does not know, so the gate may only ask for what it needs.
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

// PR 7 (feat into main) changes code, and its finished /bughunt at the PR head found nothing: a pass.
// decide(knowsBaseRefOid) is the gate's answer to a plain merge of it, with a gh that has the field or not.
function huntedPr(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-gh-json-fields-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
  const commit = text => { put(join(repo, 'src/a.js'), text); git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD') }
  try {
    git('init', '-q', '-b', 'main')
    const base = commit('export const a = 1\n')
    git('update-ref', 'refs/remotes/origin/main', base)
    git('switch', '-qc', 'feat')
    const head = commit('export const a = 2\n')
    const url = 'https://github.com/o/r/pull/7'
    put(join(repo, '.git/bughunt/pr-7/ledger.json'), JSON.stringify({ version: 1, key: 'pr-7', target: { kind: 'pr', pr: 7, head, mergeBase: base, url },
      findings: [], coverage: [], routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
    const view = { number: 7, headRefOid: head, headRefName: 'feat', baseRefName: 'main', url }
    const decide = knowsBaseRefOid => {
      const gh = join(root, 'gh')
      const reject = knowsBaseRefOid ? '' : `case "$*" in *baseRefOid*) echo 'Unknown JSON field: "baseRefOid"' >&2; exit 1;; esac\n`
      const answer = JSON.stringify(knowsBaseRefOid ? { ...view, baseRefOid: base } : view)
      writeFileSync(gh, `#!/bin/sh\n${reject}case "$*" in 'pr view 7 '*) echo '${answer}'; exit 0;; esac\necho "no answer for $*" >&2\nexit 1\n`)
      chmodSync(gh, 0o755)
      return gateDecision('gh pr merge 7 --squash', repo, { env: { ...process.env, PANDASTACK_REVIEW_GATE: '', GH_REPO: '', GH_HOST: '', PANDASTACK_GATE_GH: gh } })
    }
    work(decide)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a PR whose hunt passed merges, whether or not gh has the baseRefOid JSON field', () => huntedPr(decide => {
  assert.equal(decide(true), null, 'gh with the field: the hunt is a pass, so the merge is allowed')
  const old = decide(false)
  assert.equal(old, null, `the gate denies the merge of a PR whose hunt passed when gh has no baseRefOid JSON field: ${old}`)
}))
