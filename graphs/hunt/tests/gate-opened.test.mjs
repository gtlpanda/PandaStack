// gate-opened.test.mjs - the record that an agent opened a PR (S2a hunt r3 F1, F2; muzi's restricted option C). The
// gate's PreToolUse writes an intent for exactly one simple `gh pr create` it allows; its PostToolUse, paired by
// tool_use_id, binds that intent to the one PR GitHub says this call created. An intent alone authorises nothing.
// Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { isSimpleCreate, notBoundToAgent, writeOnce } from '../skills/bughunt/opened-record.mjs'

const GATE = fileURLToPath(new URL('../skills/bughunt/gate.mjs', import.meta.url))
const CREATE = 'gh pr create --base main --head pr --title "fix: a (b)" --body \'x; y | z\''
const NOW = Date.parse('2026-12-27T08:00:30Z') // GitHub's Date header in the post hook's answer
const J = JSON.stringify
const urlOf = n => `https://github.com/o/r/pull/${n}`

// A clone of https://github.com/o/r with origin/main and a docs-only branch pr (no hunt needed). hook() runs the gate as
// Claude Code does; a fake gh (PANDASTACK_GATE_GH) answers the post hook's two GitHub reads, set by github().
function fixture(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-opened-')))
  const repo = join(root, 'repo'), config = join(root, 'claude'), answersFile = join(root, 'answers.json')
  const env = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'c'); return git('rev-parse', 'HEAD')
  }
  try {
    mkdirSync(repo); mkdirSync(join(config, 'projects', 'p'), { recursive: true })
    const transcript = join(config, 'projects', 'p', 's.jsonl')
    writeFileSync(transcript, '')
    git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    const base = commit({ 'README.md': '# r\n' })
    git('update-ref', 'refs/remotes/origin/main', base)
    git('switch', '-qc', 'pr')
    const head = commit({ 'docs/guide.md': 'g\n' })
    const fakeGh = join(root, 'gh')
    writeFileSync(fakeGh, `#!/usr/bin/env node\nconst fs = require('node:fs')\nconst all = JSON.parse(fs.readFileSync(${J(answersFile)}, 'utf8'))\n` +
      `const a = all[process.argv.slice(2).join(' ')]\nif (a === undefined || a === null) { process.stderr.write('gh: Not Found (HTTP 404)'); process.exit(1) }\nprocess.stdout.write(a)\n`)
    chmodSync(fakeGh, 0o755)
    // GitHub's answers for PR `number`: pr is merged over a good body, date the Date header, open the open PRs on pr.
    const answers = {}
    const github = ({ number = 7, pr = {}, date = new Date(NOW).toUTCString(), open = [{ number }] } = {}) => {
      const body = { number, node_id: `PR_node${number}`, state: 'open', created_at: new Date(NOW - 2000).toISOString().replace('.000', ''),
        head: { ref: 'pr', sha: head, repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } }, ...pr }
      answers[`api -i --hostname github.com repos/o/r/pulls/${number}`] = `HTTP/2.0 200 OK\r\n${date === null ? '' : `Date: ${date}\r\n`}Content-Type: application/json\r\n\r\n${J(body)}`
      answers['api --hostname github.com repos/o/r/pulls?state=open&head=o%3Apr'] = open === null ? null : J(open)
      writeFileSync(answersFile, J(answers))
    }
    github()
    const hook = (event, command, more = {}) => {
      const input = { ...(event ? { hook_event_name: event } : {}), tool_name: 'Bash', tool_input: { command }, cwd: repo, tool_use_id: more.id ?? 'toolu_A',
        transcript_path: 'transcript' in more ? more.transcript : transcript,
        ...(event === 'PostToolUse' ? { tool_response: { stdout: more.stdout ?? urlOf(7), stderr: '' }, ...(more.duration === undefined ? {} : { duration_ms: more.duration }) } : {}),
        ...(event === 'PostToolUseFailure' ? { error: 'Exit code 1' } : {}) }
      const r = spawnSync(process.execPath, [GATE], { input: J(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: config, PANDASTACK_REVIEW_GATE: '1', PANDASTACK_GATE_GH: fakeGh, ...more.env } })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout === '' ? null : JSON.parse(r.stdout).hookSpecificOutput?.permissionDecisionReason ?? r.stdout
    }
    const opened = join(repo, '.git', 'pandastack', 'opened')
    const notes = () => (existsSync(join(opened, 'notes')) ? readdirSync(join(opened, 'notes')).map(f => JSON.parse(readFileSync(join(opened, 'notes', f), 'utf8'))) : [])
    const intents = () => notes().filter(n => n.state === 'intent').map(n => n.toolUseId)
    const boundFile = n => join(opened, 'bound', 'github.com', 'o', 'r', `${n}.json`)
    const bound = (n = 7) => (existsSync(boundFile(n)) ? JSON.parse(readFileSync(boundFile(n), 'utf8')) : null)
    // The whole create: the pre hook, then the post hook for the same call.
    const create = (more = {}) => { const pre = hook('PreToolUse', more.command ?? CREATE, more); hook('PostToolUse', more.command ?? CREATE, more); return pre }
    const why = (pr = 7, nodeId = `PR_node${pr}`) => notBoundToAgent(repo, { authority: 'github.com', owner: 'o', name: 'r', pr, nodeId, branch: 'pr' })
    work({ root, repo, git, commit, base, head, hook, create, github, notes, intents, bound, boundFile, why })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('C: one simple gh pr create, allowed: the pre hook writes an intent, the post hook binds it to the PR GitHub created', () => fixture(({ repo, head, hook, intents, bound, why }) => {
  assert.equal(hook('PreToolUse', CREATE), null, 'allowed')
  assert.deepEqual(intents(), ['toolu_A'], 'an intent, authorising nothing yet')
  assert.equal(bound(), null)
  assert.match(why(), /never bound: the gate's PostToolUse hook did not run/)
  hook('PostToolUse', CREATE)
  assert.deepEqual(bound(), { v: 2, pr: 7, nodeId: 'PR_node7', url: urlOf(7), branch: 'pr', head, createdAt: '2026-12-27T08:00:28Z',
    boundAt: '2026-12-27T08:00:30.000Z', clone: realpathSync(join(repo, '.git')), runtime: 'claude', toolUseId: 'toolu_A' })
  assert.deepEqual(intents(), [], 'the intent is spent')
  assert.equal(why(), null, 'bound to PR 7')
  assert.match(why(7, 'PR_other'), /another pull request/, 'the node id is part of the binding')
  assert.match(why(8), /no record/, 'a bound record never matches another PR number')
}))

await test('C: the simple-command test is quote-aware and refuses every compound or wrapped form', () => {
  for (const ok of [CREATE, 'gh pr create', ' gh pr create --fill', 'gh pr create --title \'a && b | c\' --body "multi\nline"', 'gh pr create --title "fix #12"'])
    assert.equal(isSimpleCreate(ok), true, ok)
  for (const bad of [`cd . && ${CREATE}`, `${CREATE} | cat`, `${CREATE} 2>&1 | tail -1`, `${CREATE}; true`, `${CREATE} || true`, `${CREATE} && true`, `${CREATE} &`,
    `${CREATE}\ngh pr view`, 'gh pr create --title "$(date)"', 'gh pr create --title "`date`"', `(${CREATE})`, `{ ${CREATE}; }`, `GH_REPO=o/r ${CREATE}`,
    `command ${CREATE}`, `${CREATE} > out`, `${CREATE} < in`, 'gh -R o/r pr create', 'gh pr new', 'gh pr create \\\n --draft', 'gh pr create --title "a', 'gh pr create # x',
    'gh pr create --title "a\\"b"', 'gh pr creates', 'gh pr view', '', 7, null, undefined, {}])
    assert.equal(isSimpleCreate(bad), false, J(bad))
})

await test('C: any other form, or a create the gate denies or does not open, writes no intent and binds nothing', () => fixture(({ git, create, hook, intents, bound, notes, why }) => {
  for (const command of [`cd . && ${CREATE}`, `${CREATE} 2>&1 | tail -1`, `${CREATE} &`, `${CREATE}\ngh pr view 7`, `command ${CREATE}`]) {
    create({ command })
    assert.deepEqual([intents(), bound()], [[], null], command)
  }
  assert.ok(notes().every(n => n.state === 'dead' && /not one plain `gh pr create`/.test(n.why)), 'the refusal is visible')
  assert.match(why(), /only a plain single gh pr create gets the hands-off merge/, 'and the verb says it')
  const before = notes().length
  for (const command of ['gh pr create --dry-run', 'gh pr create --web', 'gh pr create -w', 'gh pr view 7', 'gh pr list']) create({ command })
  git('switch', '-qc', 'code'); git('commit', '-q', '--allow-empty', '-m', 'x')
  writeFileSync(join(git('rev-parse', '--show-toplevel'), 'a.js'), '1\n'); git('add', '-A'); git('commit', '-q', '-m', 'code')
  assert.match(hook('PreToolUse', 'gh pr create --head code --base main'), /no finished \/bughunt/, 'denied')
  assert.equal(hook(undefined, 'gh pr create --head code --base main') !== null, true, 'no event name is gated as today')
  assert.equal(hook('PostToolUse', 'gh pr create --head code --base main'), null, 'the post hook prints nothing')
  assert.deepEqual([intents(), bound(), notes().length], [[], null, before], 'no note for a dry run, the web form, a read, or a denied create')
}))

await test('C: no intent for a runtime the gate cannot name (Codex), with the gate off, or without a usable tool_use_id', () => fixture(({ root, create, intents, bound }) => {
  const elsewhere = join(root, 'rollout.jsonl')
  writeFileSync(elsewhere, '')
  for (const more of [{ transcript: elsewhere }, { transcript: null }, { env: { PANDASTACK_REVIEW_GATE: '0' } }, { id: '' }, { id: '../x' }, { id: 7 }, { id: 'a/b' }]) {
    create(more)
    assert.deepEqual([intents(), bound()], [[], null], J(more))
  }
}))

await test('C: a failed create kills its intent; a post hook that never ran leaves an intent that binds nothing', () => fixture(({ hook, intents, bound, why }) => {
  hook('PreToolUse', CREATE); hook('PostToolUseFailure', CREATE)
  assert.deepEqual([intents(), bound()], [[], null])
  assert.match(why(), /the create failed/)
  hook('PostToolUse', CREATE)
  assert.equal(bound(), null, 'a post hook with no intent binds nothing')
  hook('PreToolUse', CREATE, { id: 'toolu_B' })
  assert.deepEqual([intents(), bound()], [['toolu_B'], null], 'no post hook: an intent alone')
  hook('PostToolUse', `${CREATE} --draft`, { id: 'toolu_B' })
  assert.equal(bound(), null, 'a post hook for another command binds nothing')
}))

await test('C: GitHub must show this call created this PR: one that already existed, or any other mismatch, binds nothing', () => fixture(({ base, github, create, intents, bound }) => {
  const at = ms => new Date(NOW - ms).toISOString()
  for (const [why, answer, more] of [
    ['created before the command started', { pr: { created_at: at(30_000) } }],
    ['created after GitHub\'s own time', { pr: { created_at: at(-2000) } }],
    ['older than 60 s by GitHub\'s clock', { pr: { created_at: at(61_000) } }],
    ['created_at not a time', { pr: { created_at: 'soon' } }],
    ['no Date header', { date: null }],
    ['a Date header that is not a date', { date: 'soon' }],
    ['another head', { pr: { head: { ref: 'pr', sha: base, repo: { full_name: 'o/r' } } } }],
    ['another branch', { pr: { head: { ref: 'other', sha: 'x', repo: { full_name: 'o/r' } } } }],
    ['a fork', { pr: { head: { ref: 'pr', sha: 'x', repo: { full_name: 'f/r' } } } }],
    ['closed', { pr: { state: 'closed' } }],
    ['no node id', { pr: { node_id: 7 } }],
    ['another number in the body', { pr: { number: 8 } }],
    ['a second open PR on the branch', { open: [{ number: 7 }, { number: 6 }] }],
    ['open PRs unreadable', { open: null }],
    ['two url lines', {}, { stdout: `${urlOf(7)}\n${urlOf(7)}` }],
    ['the url is not the last line', {}, { stdout: `${urlOf(7)}\nmore` }],
    ['another repository', {}, { stdout: 'https://github.com/x/y/pull/7' }],
    ['no url', {}, { stdout: '' }],
  ]) {
    github({ ...answer, number: 7 })
    create(more ?? {})
    assert.deepEqual([intents(), bound()], [[], null], why)
  }
  github()
  create({ stdout: `Warning: 1 uncommitted change\n${urlOf(7)}\n` })
  assert.notEqual(bound(), null, 'a warning line before the url is fine')
}))

await test('C: a binding is permanent and per PR number: never rebound, and a reused branch binds its own PR', () => fixture(({ github, create, bound, boundFile }) => {
  create()
  const first = readFileSync(boundFile(7), 'utf8')
  create({ id: 'toolu_C' })
  assert.equal(readFileSync(boundFile(7), 'utf8'), first, 'never overwritten')
  github({ number: 9 })
  create({ id: 'toolu_D', stdout: urlOf(9) })
  assert.equal(bound(9).nodeId, 'PR_node9', 'the agent\'s new PR on the same branch binds to its own number')
  assert.equal(readFileSync(boundFile(7), 'utf8'), first, 'PR 7\'s record is unchanged')
}))

await test('writeOnce: a file appears complete or not at all, and an existing one is never replaced (S2a hunt r3 F10)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'write-once-')))
  try {
    const file = join(dir, 'a', 'm.json')
    assert.equal(writeOnce(file, '{"n":1}\n'), 'created')
    assert.equal(writeOnce(file, '{"n":2}\n'), 'exists')
    assert.equal(readFileSync(file, 'utf8'), '{"n":1}\n')
    assert.deepEqual(readdirSync(join(dir, 'a')), ['m.json'], 'no temporary file left behind')
    mkdirSync(join(dir, 'b', 'm.json'), { recursive: true })
    assert.equal(writeOnce(join(dir, 'b', 'm.json'), 'x'), 'exists', 'a directory in the way is a name already taken')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('S2a hunt r5 F1: a create binds with or without duration_ms (Claude Code 2.1.354 sends it; older versions may not): the bound is the intent\'s own time', () => fixture(({ github, create, bound }) => {
  github()
  create()
  assert.equal(bound()?.pr, 7, 'no duration_ms: bound')
  github({ number: 8 })
  create({ id: 'toolu_C', stdout: urlOf(8), duration: 445 })
  assert.equal(bound(8)?.pr, 8, 'with duration_ms: bound the same way')
}))
