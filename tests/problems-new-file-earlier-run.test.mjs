// A branch is hunted, takes in its base, and is hunted again. The new-file answers of the first hunt are still answers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))
const intakeCli = fileURLToPath(new URL('../graphs/hunt/skills/bughunt/intake.mjs', import.meta.url))

await test('tests/problems-new-file-earlier-run.test.mjs — each run is read with the merge-base it reviewed', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-earlier-run-')))
  try {
    const repo = join(root, 'repository')
    const run = (bin, args) => spawnSync(bin, args, { cwd: root, encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: join(root, 'none') } })
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args])
    const must = (...args) => {
      const result = git(...args)
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trim()
    }
    // Takes the branch in with the real intake, then saves a finished run whose step asked three times for the file at the merge-base.
    const hunt = name => {
      const taken = run(process.execPath, [intakeCli, repo, '--branch', 'feature', '--base', 'main'])
      assert.equal(taken.status, 0, taken.stdout + taken.stderr)
      const intake = JSON.parse(readFileSync(taken.stdout.split('\n')[0], 'utf8'))
      const { head, mergeBase } = intake.target
      const command = `git show ${mergeBase}:added.txt`
      const real = git('show', `${mergeBase}:added.txt`)
      assert.equal(real.status, 128)
      const directory = join(intake.stateDir, 'native', name)
      mkdirSync(directory, { recursive: true })
      // The fields that a native run saves in its result, with the range it reviewed.
      writeFileSync(join(directory, 'result.json'), JSON.stringify({ status: 'done', reason: 'finished', mode: 'discover', head, mergeBase,
        startedAt: intake.at, findings: [], added: [], merged: [], dropped: [], coverage: [], routing: null, impact: null, history: [] }))
      writeFileSync(join(directory, '002-skeptic.jsonl'), [1, 2, 3].map(id => JSON.stringify({ type: 'item.completed',
        item: { id: String(id), type: 'command_execution', command, exit_code: 128, aggregated_output: real.stderr } })).join('\n') + '\n{"type":"turn.completed"}\n')
      return { mergeBase, stateDir: intake.stateDir }
    }
    const failures = () => {
      const listed = run(process.execPath, [cli, 'problems', '--repo', repo, '--json'])
      assert.equal(listed.status, 0, listed.stderr)
      const { ranked, tooFewToTell } = JSON.parse(listed.stdout)
      return [...ranked, ...tooFewToTell].filter(row => row.kind === 'command-failure').reduce((sum, row) => sum + row.count, 0)
    }

    assert.equal(run('git', ['init', '-q', '--template=', '-b', 'main', repo]).status, 0)
    must('commit', '-q', '--allow-empty', '-m', 'base')
    must('checkout', '-q', '-b', 'feature')
    writeFileSync(join(repo, 'added.txt'), 'x\n')
    must('add', 'added.txt')
    must('commit', '-q', '-m', 'add a file')
    const first = hunt('hunt-1000')
    assert.equal(failures(), 0, 'one hunt: its new-file answers are no failed commands')

    must('checkout', '-q', 'main')
    must('commit', '-q', '--allow-empty', '-m', 'main moves on')
    must('checkout', '-q', 'feature')
    must('merge', '-q', '--no-edit', 'main')
    const second = hunt('hunt-2000')
    assert.equal(second.stateDir, first.stateDir, 'both hunts are kept under one key')
    assert.notEqual(second.mergeBase, first.mergeBase, 'the merge-base moved')
    assert.equal(failures(), 0, 'the new-file answers of the earlier run count as failed commands once the merge-base moves')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// The harness reads the list counts, and the failed commands, for one run of a hunt in a linked worktree of `clone`.
function listed({ inWorktree, save = () => {} }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-earlier-run-')))
  try {
    const git = (...args) => spawnSync('git', ['-C', join(root, 'clone'), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
    const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
    // A checkout of PandaStack, as the list recognizes one.
    const files = ['spec/offering-capabilities.json', 'scripts/pandastack.mjs', 'graphs/a/skills/a/tool.mjs']
    for (const file of files) for (const at of ['clone', 'installed']) put(join(root, at, file), 'x\n')
    git('init', '-q', '--template=')
    git('add', '-A')
    git('commit', '-q', '-m', 'base')
    for (const name of ['first', 'second']) assert.equal(git('worktree', 'add', '-q', '--detach', join(root, name)).status, 0)
    const state = join(root, 'clone/.git/bughunt/sample'), run = join(state, 'native/hunt-1000'), base = git('rev-parse', 'HEAD').stdout.trim()
    const said = `fatal: path 'added.txt' exists on disk, but not in '${base}'\n`
    const events = [['cat ' + join(root, inWorktree, files[2]), 0, 'x\n'], [`git show ${base}:added.txt`, 128, said]]
    // The branch was hunted again from the second worktree.
    put(join(state, 'intake.json'), JSON.stringify({ repo: join(root, 'second'), tree: join(state, 'tree'), target: { head: base, mergeBase: base } }))
    put(join(run, '001-skeptic.jsonl'), events.map(([command, exit_code, aggregated_output], id) => JSON.stringify({ type: 'item.completed',
      item: { id: String(id), type: 'command_execution', command, exit_code, aggregated_output } })).join('\n') + '\n{"type":"turn.completed"}\n')
    save({ put: text => put(join(run, 'result.json'), text), base })
    const list = spawnSync(process.execPath, [cli, 'problems', '--repo', join(root, 'clone'), '--json'], { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: join(root, 'none') } })
    assert.equal(list.status, 0, list.stderr)
    const { ranked, tooFewToTell } = JSON.parse(list.stdout), rows = [...ranked, ...tooFewToTell]
    const count = kind => rows.filter(row => row.kind === kind).reduce((sum, row) => sum + row.count, 0)
    return { reads: count('harness-read'), failed: count('command-failure') }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a run whose own merge-base cannot be read gets no exemption, though the latest intake names the same commit', () => {
  const result = fields => JSON.stringify({ status: 'pass', history: [], ...fields })
  assert.equal(listed({ inWorktree: 'first', save: ({ put, base }) => put(result({ mergeBase: base })) }).failed, 0)
  for (const [name, save] of [['no result.json', () => {}], ['cut off', ({ put, base }) => put(result({ mergeBase: base }).slice(0, -1))], ['none named', ({ put }) => put(result({}))],
    ['null', ({ put }) => put('null')], ['another', ({ put }) => put(result({ mergeBase: 'b'.repeat(40) }))], ['a list', ({ put, base }) => put(result({ mergeBase: [base] }))]]) {
    assert.equal(listed({ inWorktree: 'first', save }).failed, 1, name)
  }
})

await test('what a run read in any worktree of the hunted clone is the code under review', () => {
  assert.equal(listed({ inWorktree: 'installed' }).reads, 1, 'another checkout of PandaStack')
  for (const inWorktree of ['clone', 'second', 'first']) assert.equal(listed({ inWorktree }).reads, 0, inWorktree)
})
