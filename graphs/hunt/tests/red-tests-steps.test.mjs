// Which logs of a red suite are read for the names of its red tests: those of its steps that run tests, in the root and in each
// subproject. Not a linter's, and not those of another check that a test started and whose output it did not show.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const BUGHUNT = join(REPO, 'graphs/hunt/skills/bughunt'), VERIFY = join(REPO, 'core/skills/verify/verify.sh')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
}
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const red = name => `console.log('not ok 1 - ${name}'); process.exitCode = 1\n`
const scripts = (...names) => JSON.stringify({ type: 'module', scripts: Object.fromEntries(names.map(name => [name, `node ${name}.mjs`])) })

// The red tests that the check names for a repo with these files, whose suite is red with and without the repair.
function named(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'red-steps-'))), repo = join(root, 'repo')
  try {
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    for (const [name, text] of Object.entries({ 'value.txt': 'one', ...files })) put(join(repo, name), text)
    if (files['scripts/test.sh']) chmodSync(join(repo, 'scripts/test.sh'), 0o755)
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'first')
    git(repo, 'checkout', '-q', '-b', 'feature')
    put(join(repo, 'value.txt'), 'two')
    git(repo, 'commit', '-qam', 'feature')
    const intake = spawnSync(process.execPath, [join(BUGHUNT, 'intake.mjs'), repo], { encoding: 'utf8', env })
    assert.equal(intake.status, 0, intake.stderr + intake.stdout)
    const state = dirname(intake.stdout.split('\n')[0])
    git(repo, 'worktree', 'add', '-q', '-b', 'bughunt/' + JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')).key, join(state, 'fix'), 'feature')
    put(join(state, 'fix/value.txt'), 'three')
    const out = spawnSync(process.execPath, [join(BUGHUNT, 'evidence.mjs'), 'fix', state, 'F1'], { encoding: 'utf8', env }).stdout
    assert.match(out, /already fails without the repair[^\n]*\nFIX: BLOCKED F1\n/, out)
    return /\(red without the repair: ([^\n]*?)\);/.exec(out)?.[1] ?? ''
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a linter gives no names, in the root and in subprojects, and each red subproject gives its own', { skip: NO_ISOLATION }, () => {
  assert.equal(named({
    'package.json': scripts('lint'), 'lint.mjs': red('a rule of the root'),
    'client/package.json': scripts('lint', 'test'), 'client/lint.mjs': red('a rule of the client'), 'client/test.mjs': red('of the client'),
    'server/package.json': scripts('test'), 'server/test.mjs': red('of the server'),
  }), '"of the client", "of the server"')
})

await test('a check that a test starts for itself gives no names', { skip: NO_ISOLATION }, () => {
  const starts = `import { spawnSync } from 'node:child_process'
const inner = spawnSync('bash', [${JSON.stringify(VERIFY)}, 'fixture'], { encoding: 'utf8' })
if (!/^VERIFY_EVIDENCE: /m.test(inner.stdout) || !inner.stdout.endsWith('VERIFY: FAIL\\n')) console.log('not ok 1 - the setup of this test')
${red('its own')}`
  const fixture = { 'package.json': scripts('test'), 'test.mjs': red('of a fixture') }
  const within = folder => Object.fromEntries(Object.entries(fixture).map(([name, text]) => [`${folder}fixture/${name}`, text]))
  assert.equal(named({ 'package.json': scripts('test'), 'test.mjs': starts, ...within('') }), '"its own"', 'in the root')
  assert.equal(named({ 'package.json': '{"type":"module"}', 'client/package.json': scripts('test'), 'client/test.mjs': starts, ...within('client/') }), '"its own"', 'in a subproject')
})

await test('a suite that starts checks itself and shows them keeps the names of all it shows', { skip: NO_ISOLATION }, () => {
  const packages = Object.fromEntries(['one', 'two'].flatMap(name => [[`pk/${name}/package.json`, scripts('test')], [`pk/${name}/test.mjs`, red(`of ${name}`)]]))
  assert.equal(named({ ...packages, 'scripts/test.sh': `#!/bin/bash\nfor p in one two; do bash '${VERIFY}' pk/$p || rc=1; done; exit $rc\n` }), '"of one", "of two"')
  // The same, with a list of subprojects in what it shows.
  const shows = `import { spawnSync } from 'node:child_process'
${red('its own')}
process.stdout.write(spawnSync('bash', [${JSON.stringify(VERIFY)}, 'fixture'], { encoding: 'utf8' }).stdout)\n`
  assert.match(named({ 'package.json': scripts('test'), 'test.mjs': shows, 'fixture/package.json': '{"type":"module"}', 'fixture/app/package.json': scripts('test'), 'fixture/app/test.mjs': red('of a fixture') }), /^"its own"/)
})
