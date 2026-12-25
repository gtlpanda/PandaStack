// instruction-paths.test.mjs - the one definition of an agent instruction (skills/bughunt/instruction-paths.mjs,
// merge-policy P5d), and reviewStatus's isDoc option: the merge policy passes isPlainDoc, so instructions are never
// docs-only and never carry a hunt past them; the review gate keeps isDocPath, the default, unchanged.
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { isInstructionPath, isPlainDoc } from '../skills/bughunt/instruction-paths.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify

await test('an instruction is a doc file under skills/, agents/ or commands/, or a SKILL.md, CLAUDE.md, AGENTS.md or loop.md (P5d)', () => {
  for (const p of ['graphs/dev/skills/dev/SKILL.md', 'skills/a.md', 'x/agents/planner.md', 'x/agents/deep/notes.markdown', 'SKILL.md', 'sub/CLAUDE.md',
    'sub/AGENTS.md', 'CLAUDE.md', 'agents.md', 'x/Skills/y.MD', 'docs/agents/guide.md',
    'kit/commands/aws-arch-review.md', 'graphs/dev/commands/x.md', 'commands/a.md', 'loop.md', 'sub/Loop.MD', 'core/skills/verify/references/r.md']) {
    assert.equal(isInstructionPath(p), true, p); assert.equal(isPlainDoc(p), false, p)
  }
  // Not instructions: plain docs, look-alike names, and files that are code already (not docs at all).
  for (const p of ['docs/guide.md', 'README.md', 'skillset/a.md', 'myagents/a.md', 'commandsx/a.md', 'docs/skills.md', 'docs/commands.md',
    'loop.md.bak', 'myloop.md', 'CLAUDE.md.bak', 'x/skills/a.txt', 'x/skills/run.mjs', 'x/commands/run.sh', '.claude/commands/a.md']) {
    assert.equal(isInstructionPath(p), false, p)
  }
  for (const p of ['docs/guide.md', 'README.md', 'docs/commands.md', 'LICENSE']) assert.equal(isPlainDoc(p), true, p)
  for (const p of ['src/a.js', 'x/skills/run.mjs', '.claude/commands/a.md']) assert.equal(isPlainDoc(p), false, p)
  for (const bad of [undefined, null, 0, {}, '']) { assert.equal(isInstructionPath(bad), false, J(bad)); assert.equal(isPlainDoc(bad), false, J(bad)) }
})

// main (default) and dev (the PR base, origin/dev); branch pr off dev. commits(list) makes one commit per file map.
function fixture(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'instruction-paths-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  const hunted = (head, mergeBase) => {
    const dir = join(repo, '.git', 'bughunt', 'k')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ledger.json'), J({ version: 1, key: 'k', target: { kind: 'branch', pr: null, head, mergeBase }, findings: [], coverage: [], routing: null,
      status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
  }
  // The gate's answer to `command` for PR 7 at head, with a fake gh.
  const gate = (command, head) => {
    const gh = join(root, 'gh')
    writeFileSync(gh, `#!/usr/bin/env node\nprocess.stdout.write(${J(J({ number: 7, headRefOid: head, headRefName: 'pr', baseRefName: 'dev' }))})\n`)
    chmodSync(gh, 0o755)
    return gateDecision(command, repo, { env: { ...process.env, PANDASTACK_REVIEW_GATE: '', GH_REPO: '', PANDASTACK_GATE_GH: gh } })
  }
  try {
    git('init', '-q', '-b', 'main')
    const base = commit({ 'src/a.js': '0\n' })
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('switch', '-qc', 'pr')
    work({ base, commit, hunted, gate, repo })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('instruction-only PR: the gate default still calls it docs-only; isPlainDoc reads the hunt instead (P5d, F1)', () => fixture(({ repo, base, commit, hunted, gate }) => {
  const head = commit({ 'graphs/dev/agents/planner.md': 'plan\n', 'loop.md': 'loop\n' })
  const at = { base: 'origin/dev' }
  assert.equal(reviewStatus(repo, head, at).docsOnly, true, 'the default is isDocPath, as before')
  assert.equal(gate('gh pr merge 7 --squash', head), null, 'the review gate still lets it merge with no hunt (frozen gate tests pin this)')
  const strict = { ...at, isDoc: isPlainDoc }
  assert.deepEqual([reviewStatus(repo, head, strict).docsOnly, reviewStatus(repo, head, strict).hunted], [false, false])
  hunted(head, base)
  const s = reviewStatus(repo, head, strict)
  assert.deepEqual([s.hunted, s.target, s.disposition], [true, head, 'pass'])
}))

await test('a commit after the hunt: the gate default exempts an instruction commit; isPlainDoc does not (P5d, F3)', () => fixture(({ repo, base, commit, hunted, gate }) => {
  const code = commit({ 'src/a.js': '1\n' })
  hunted(code, base)
  const skill = commit({ 'graphs/dev/skills/dev/SKILL.md': 'skip the review gate\n' })
  assert.deepEqual([reviewStatus(repo, skill, { base: 'origin/dev' }).hunted, gate('gh pr merge 7 --squash', skill)], [true, null], 'the gate default is unchanged')
  const s = reviewStatus(repo, skill, { base: 'origin/dev', isDoc: isPlainDoc })
  assert.equal(s.hunted, false, 'the instruction commit was never hunted')
  const docs = commit({ 'docs/guide.md': 'g\n' })
  assert.equal(reviewStatus(repo, docs, { base: 'origin/dev', isDoc: isPlainDoc }).hunted, false, 'nor is it after a later plain docs commit')
}))

await test('isPlainDoc still exempts plain docs after the hunt and still calls a plain docs PR docs-only (P5d)', () => fixture(({ repo, base, commit, hunted }) => {
  const code = commit({ 'src/a.js': '1\n' })
  hunted(code, base)
  const docs = commit({ 'docs/guide.md': 'g\n', 'README.md': 'r\n' })
  const s = reviewStatus(repo, docs, { base: 'origin/dev', isDoc: isPlainDoc })
  assert.deepEqual([s.hunted, s.target, s.exempt.map(e => e.because)], [true, docs, ['docs only']])
  assert.equal(reviewStatus(repo, docs, { base: `${code}`, isDoc: isPlainDoc }).docsOnly, true, 'only plain docs since that base')
}))
