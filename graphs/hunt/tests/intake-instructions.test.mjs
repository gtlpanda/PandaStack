// intake-instructions.test.mjs - a hunt of agent instructions reviews them (skills/bughunt/intake.mjs, merge-policy P5e).
// intake routed lenses from code files only, and NOT_CODE counts every .md as not code, so a change of only agent
// instructions (instruction-paths.mjs) routed no lens and the hunt finished "done" having reviewed nothing. It now
// routes the always-on lenses (logic, regression) for instructions; plain docs still route nothing, and prose in an
// instruction file never adds an optional lens by its words.
// Run by scripts/test-workflow.mjs. The end-to-end cases are real temp repos.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { changedFiles, routeLenses, intake } from '../skills/bughunt/intake.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const file = (path, more = {}) => ({ path, isCode: false, isTest: false, addedLines: [[1, 'await the lock, then retry the transaction']], removedLines: [], hunks: [[1, 1]], ...more })

await test('an instruction-only change routes logic and regression, and its prose adds no optional lens (P5e)', () => {
  const routed = routeLenses([file('graphs/dev/skills/dev/SKILL.md')])
  assert.deepEqual(routed.routed, ['logic', 'regression'])
  assert.match(routed.reasons.logic, /agent instructions/)
  assert.equal(routed.signals.concurrency.count, 0, 'words in an instruction file are not code signals')
  for (const path of ['kit/commands/x.md', 'loop.md', 'AGENTS.md']) assert.deepEqual(routeLenses([file(path)]).routed, ['logic', 'regression'], path)
  assert.deepEqual(routeLenses([file('docs/a.md')]).routed, [], 'plain docs still route nothing')
  const withCode = routeLenses([file('graphs/dev/skills/dev/SKILL.md'), file('src/a.js', { isCode: true })])
  assert.match(withCode.reasons.logic, /code change/, 'with code in the change the code reason stands')
})

// main with src/a.js; branch b changes `files`. work({ repo, mergeBase, head }).
function fixture(files, work) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'intake-instructions-')))
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = map => {
    for (const [p, text] of Object.entries(map)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    const mergeBase = commit({ 'src/a.js': '0\n' })
    git('switch', '-qc', 'b')
    withoutInheritedGit(() => work({ repo, mergeBase, head: commit(files) }))
  } finally { rmSync(repo, { recursive: true, force: true }) }
}

// fn() with every inherited GIT_* variable removed from process.env, as git-env.mjs removes them for the hunt's own
// git: intake's git (proc.mjs) passes them through, so a hook's GIT_DIR would aim it at another repository.
function withoutInheritedGit(fn) {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('GIT_')))
  for (const k of Object.keys(saved)) delete process.env[k]
  try { return fn() } finally { Object.assign(process.env, saved) }
}

// site-qa's fixture-discovery.mjs deep-compares these records, so their keys are a contract.
await test('changedFiles keeps its record shape and isCode: instructions are routed by path, not marked (P5e)', () => fixture({
  'graphs/dev/skills/dev/SKILL.md': 's\n', 'docs/a.md': 'd\n', 'src/b.js': 'b\n',
}, ({ repo, mergeBase, head }) => {
  const { files } = changedFiles(repo, mergeBase, head)
  const KEYS = ['added', 'addedLines', 'deleted', 'hunks', 'isCode', 'isTest', 'path', 'removedLines', 'status']
  for (const f of files) assert.deepEqual(Object.keys(f).filter(k => k !== 'skip').sort(), KEYS, f.path)
  assert.deepEqual(Object.fromEntries(files.map(f => [f.path, f.isCode])), { 'graphs/dev/skills/dev/SKILL.md': false, 'docs/a.md': false, 'src/b.js': true })
  assert.deepEqual(routeLenses(files).routed, ['logic', 'regression'])
}))

await test('the intake of an instruction-only change routes at least logic, so its hunt cannot end with zero lenses (P5e)', () => {
  fixture({ 'graphs/dev/agents/planner.md': 'plan everything\n' }, ({ repo }) => {
    const { doc } = intake({ repo, range: 'main..b' }, '2026-12-25T00:00:00Z')
    assert.ok(doc.lenses.routed.includes('logic'), JSON.stringify(doc.lenses))
    assert.equal(doc.stats.code, 0, 'the intake document keeps its shape: instructions are not counted as code')
  })
  fixture({ 'docs/a.md': 'd\n' }, ({ repo }) => {
    assert.deepEqual(intake({ repo, range: 'main..b' }, '2026-12-25T00:00:00Z').doc.lenses.routed, [], 'a docs-only change is unchanged')
  })
})

// The P5e hunt's LOW: a hook's GIT_DIR or GIT_INDEX_FILE, inherited by the test process, aimed intake's git at
// another repository, so the fixtures threw before any routing was asserted.
await test('the fixtures ignore a GIT_DIR or GIT_INDEX_FILE the test process inherited (P5e, hunt LOW)', () => {
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE }
  Object.assign(process.env, { GIT_DIR: join(tmpdir(), 'no-such-git-dir'), GIT_INDEX_FILE: join(tmpdir(), 'no-such-index') })
  try {
    fixture({ 'graphs/dev/agents/planner.md': 'p\n' }, ({ repo }) => {
      assert.ok(intake({ repo, range: 'main..b' }, '2026-12-25T00:00:00Z').doc.lenses.routed.includes('logic'))
    })
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})
