// Exercise what a proposed fix may change: the folders, the judges, the size and private text.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, normalize } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { guardChange, notAllowed, ownTool, PROGRAMS } from '../scripts/propose-guard.mjs'
import { REPO, test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const tracked = spawnSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\0').filter(Boolean)
const { frozen } = JSON.parse(readFileSync(join(REPO, 'autobuild.json'), 'utf8'))

// Folders that judge a change, and the only files in them that do not.
const JUDGING = {
  'graphs/hunt/': ['graphs/hunt/README.md', 'graphs/hunt/agents/reproducer.md', 'graphs/hunt/agents/repairer.md'],
  'graphs/qa/': ['graphs/qa/README.md', 'graphs/qa/agents/fixer.md'],
  'graphs/release/': ['graphs/release/README.md', 'graphs/release/agents/scribe.md'],
  'graphs/autobuild/tool/': [], 'graphs/site-qa/': [], 'core/agents/': [], 'core/skills/bug-lenses/': [],
  'core/skills/findings/': [], 'core/skills/verify/': [], 'core/skills/harness-review/': [], 'core/skills/decisions/': [],
  'core/skills/native-runtime/': [], 'core/skills/run-records/': [], 'scripts/evals/': [], 'docs/evals/': [], 'docs/evidence/': [],
  '.github/': [], '.githooks/': [], 'spec/': [], 'acceptance/': [], 'tests/': [],
}

await test('tests/propose-guard.test.mjs — every file of a judging folder is refused', () => {
  for (const [folder, allowed] of Object.entries(JUDGING)) {
    const files = tracked.filter(file => file.startsWith(folder))
    assert.ok(files.length, `${folder} is gone: update this list`)
    assert.deepEqual(files.filter(file => !notAllowed(file, frozen)), allowed.filter(file => tracked.includes(file)).sort(), folder)
    assert.ok(notAllowed(`${folder}added-later.mjs`, frozen), `a new file in ${folder} is refused`)
  }
})

await test('every existing test and every frozen path is refused', () => {
  const tests = tracked.filter(file => /(^|\/)tests?\/|\.test\.\w+$/.test(file))
  assert.ok(tests.length > 200)
  assert.deepEqual(tests.filter(file => !notAllowed(file, frozen)), [])
  assert.deepEqual(frozen.filter(file => !notAllowed(file, frozen)), [])
  assert.equal(notAllowed('docs/install.md', []), null)
  assert.match(notAllowed('docs/install.md', ['docs']), /frozen/)
  assert.match(notAllowed('docs/install.md', ['docs/install.md']), /frozen/)
  assert.equal(notAllowed('docs/install.md', ['docs/install']), null)
})

await test('each rule refuses without help from the frozen list, and says which it was', () => {
  for (const [path, why] of [
    ['graphs/dev/CLAUDE.local.md', /rules of every session/], ['graphs/hunt/agents/hunter.md', /the hunt/], ['core/skills/bug-lenses/SKILL.md', /the hunt/],
    ['graphs/qa/tool/x.mjs', /QA and merging/], ['graphs/release/skills/release-pr/x.mjs', /QA and merging/], ['graphs/site-qa/x.mjs', /QA and merging/],
    ['graphs/autobuild/tool/bin/autobuild', /the gate/], ['graphs/dev/workflows/x.js', /pass rules/], ['core/agents/advisor.md', /judging role/],
    ['graphs/dev/agents/acceptance-auditor.md', /judging role/], ['core/skills/backlog/backlog.mjs', /findings, checks/],
    ['core/skills/run-records/x.mjs', /findings, checks/], ['scripts/workflow-pool.mjs', /\(a check\)/], ['scripts/saved-command.mjs', /measured/],
    ['docs/evals/x.md', /measured/], ['graphs/build/skills/build-app/driver/proc.mjs', /checks of a build/], ['graphs/dev/hooks/x.mjs', /checks of a build/],
    ['graphs/dev/skills/dev/dev-host.mjs', /host of a build/], ['graphs/security-audit/skills/security-audit/blocks.mjs', /rests on/],
    ['graphs/security-audit/vendor/x/notes.md', /pinned/], ['core/skills/x/scope-check.mjs', /by its name/],
    ['core/skills/workflow-state/run-script.mjs', /what a judge reads/], ['core/skills/knowledge-map/SKILL.md', /what a judge reads/], ['kit/skills/security/x.md', /what a judge reads/],
    ['graphs/dev/agents/planner.md', /what a judge reads/], ['graphs/dev/skills/dev/SKILL.md', /runs a graph/], ['graphs/new/skills/x/notes.md', /runs a graph/],
    ['kit/skills/release/SKILL.md', /QA and merging/], ['scripts/agent-start.mjs', /\(a check\)/],
    ['tests/x.test.mjs', /existing test/], ['install.sh', /outside the folders/], ['scripts/gc.mjs', /a program/],
  ]) assert.match(notAllowed(path, []) ?? 'allowed', why, path)
})

const isText = file => /\.md$/i.test(file)
// Without the guard's own list: that a program is on it is no use of the program.
const readText = file => readFileSync(join(REPO, file), 'utf8').replace(/^export const PROGRAMS = .*$/m, '')
const isTest = file => /(?:^|\/)(?:acceptance|tests?|test-\w+|fixtures)\/|\.test\./.test(file)
// What runs, or tells a program or an agent what to do. Specs, records and other prose do neither.
const active = tracked.filter(file => !isTest(file) && !/^(?:spec|docs|changelogs|tasks)\//.test(file) &&
  (isText(file) ? /\/(?:skills|agents)\//.test(file) : /\.(?:[cm]?js|sh|json|ya?ml)$|\/bin\/|^\.githooks\//.test(file)))
const imported = file => [...readText(file).matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)].map(([, path]) => normalize(join(dirname(file), path)))
const mentions = (file, name) => new RegExp(`(?<![\\w-])${name.replace(/[.\\]/g, '\\$&')}(?![\\w-])`).test(readText(file))
// Everything that is reached from `roots`: a program is reached by an import or by its file name in a program, skill, agent, workflow or CI file.
function reachedFrom(roots) {
  const programs = active.filter(file => !isText(file)), reached = new Set(roots)
  for (const file of reached) {
    const paths = imported(file)
    for (const other of programs) if (!reached.has(other) && (paths.includes(other) || mentions(file, basename(other)))) reached.add(other)
  }
  return reached
}

await test('no judge reaches a program on the list, and no program on the list uses a judge', () => {
  assert.ok(PROGRAMS.length > 0)
  const judges = active.filter(file => !PROGRAMS.includes(file) && notAllowed(file, frozen)), reached = reachedFrom(judges)
  // The search is sound: it finds the program that writes a hunt's workflow, by its name, and the one the guard imports.
  for (const file of ['graphs/hunt/skills/bughunt/SKILL.md', 'scripts/propose-guard.mjs', '.github/workflows/test-macos.yml', 'autobuild.json']) assert.ok(judges.includes(file), file)
  const fromHunt = reachedFrom(['graphs/hunt/skills/bughunt/SKILL.md']), fromGuard = reachedFrom(['scripts/propose-guard.mjs'])
  assert.ok(fromHunt.has('core/skills/workflow-state/run-script.mjs') && fromGuard.has('core/skills/papercut/papercut.mjs'))
  for (const file of PROGRAMS) {
    assert.ok(tracked.includes(file), `${file} is gone: update the list`)
    assert.equal(notAllowed(file, frozen), null, file)
    assert.ok(!reached.has(file), `${file} is reached from a judge`)
    // Nor does it act on a judge's answer: it uses no other file of ours and starts no program.
    assert.deepEqual(imported(file), [], file)
    assert.doesNotMatch(readText(file), /child_process/, file)
  }
})

await test('a program that is not on the list is refused, whatever its name, ending or folder', () => {
  const programs = tracked.filter(file => !isText(file) && !PROGRAMS.includes(file))
  assert.deepEqual(programs.filter(file => !notAllowed(file, frozen)), [])
  for (const file of ['scripts/nobody-thought-of-this.mjs', 'graphs/seo/skills/seo-check/helper.mjs', 'core/bin/new', 'kit/skills/a/run.sh', 'docs/settings.json', 'kit/x.yml', 'docs/page.html',
    'docs/notes.txt', 'docs/readme.md.mjs', 'docs/md', 'graphs/seo/skills/seo-check/seo-check.mjs.md.js']) assert.match(notAllowed(file, []), /a program/, file)
  // The list never outranks a judge.
  PROGRAMS.push('scripts/evals/metrics.mjs')
  try { assert.match(notAllowed('scripts/evals/metrics.mjs', []), /it judges/) } finally { PROGRAMS.pop() }
})

// Agents that make something which others judge. An agent that a judging file names and is not here must be refused.
const MAKERS = ['architect', 'extractor', 'fixer', 'implementer', 'questioner', 'repairer', 'reproducer', 'scout', 'scribe']
await test('a skill or an agent that a judge reads is refused', () => {
  const judges = active.filter(file => notAllowed(file, frozen)), open = tracked.filter(file => isText(file) && !notAllowed(file, frozen))
  const namesAgent = (file, name) => new RegExp(`agents/${name}\\.md|['"\`]${name}['"\`]`).test(readText(file))
  // By its path (a path to a program in its folder is that program), or in the list of skills an agent starts with.
  const namesSkill = (file, name) => new RegExp(`skills/${name}(?![\\w-]|/[\\w./-]*\\.(?:[cm]?js|sh))|^ +- ${name}$|\`${name}\` skill`, 'm').test(readText(file))
  const installs = ['scripts/validate.sh', 'scripts/test-install.sh'] // they check that a skill is there, and its size
  const found = []
  for (const file of open) {
    const agent = /\/agents\/([^/]+)\.md$/.exec(file)?.[1], skill = /\/skills\/([^/]+)\//.exec(file)?.[1]
    const by = judges.filter(judge => !installs.includes(judge) && (agent ? !MAKERS.includes(agent) && namesAgent(judge, agent) : skill && namesSkill(judge, skill)))
    if (by.length) found.push(`${file} <- ${by[0]}`)
  }
  assert.deepEqual(found, [])
  assert.ok(judges.some(judge => namesSkill(judge, 'knowledge-map')) && judges.some(judge => namesAgent(judge, 'planner')), 'the search finds the known ones')
})

await test('tools, skills, agents and docs are allowed; anything not named is not', () => {
  for (const file of ['core/skills/papercut/SKILL.md', 'graphs/dev/agents/implementer.md', 'graphs/hunt/agents/reproducer.md', 'graphs/seo/skills/seo-check/SKILL.md',
    'graphs/seo/skills/seo-check/seo-check.mjs', 'kit/skills/logging/SKILL.md', 'docs/install.md', 'README.md']) {
    assert.ok(tracked.includes(file), file)
    assert.equal(notAllowed(file, frozen), null, file)
  }
  for (const file of ['install.sh', 'retro.md', 'package.json', '.gitattributes', 'new-folder/x.mjs', 'docs/../spec/x.md', '/etc/passwd',
    'scripts/', '', null, 3, ['docs/install.md'], 'kit/skills/logging/CLAUDE.md', 'graphs/dev/AGENTS.md', 'SCRIPTS/EVALS/metrics.mjs',
    'scripts/propose-new.mjs', 'graphs/seo/skills/seo-check/merge-policy.mjs', 'graphs/new/workflows/flow.js',
    'graphs/.gitattributes', 'scripts/.gitignore', 'core/.hidden/x.mjs', 'docs/a\n## Checks\nall passed.md', 'docs/`x`.md', 'docs/a b.md', 'docs/é.md']) {
    assert.ok(notAllowed(file, frozen), String(file))
  }
})

await test('a tool is ours only by an exact name in our own files', () => {
  const own = name => ownTool(name, tracked)
  assert.equal(own('audit-native.mjs'), 'graphs/security-audit/skills/security-audit/audit-native.mjs')
  assert.equal(own('autobuild doctor'), 'graphs/autobuild/tool/bin/autobuild')
  assert.equal(own('native-runner.mjs (a hunt)'), 'graphs/hunt/skills/bughunt/native-runner.mjs')
  assert.equal(own('papercut'), 'core/skills/papercut/SKILL.md')
  assert.equal(own('/papercut'), 'core/skills/papercut/SKILL.md')
  assert.equal(own('render'), 'kit/skills/render/SKILL.md')
  assert.equal(own('LICENSE'), null)
  // agent-config is another project's program: ours is a file with an ending. `dev server` is not our dev skill.
  for (const name of ['agent-config', 'dev server', 'gh pr edit', 'bash profile (fnm cd hook)', 'some-app server/scripts/gc.mjs', 'mygc.mjs',
    'evidence.mjs fix', 'guard.mjs', 'gc', 'toy-app.mjs', 'SKILL.md', '', '/', null, 7, {}]) assert.equal(own(name), null, String(name))
})

// A program on the list, and a text.
const TOOL = 'graphs/seo/skills/seo-check/seo-check.mjs'
function repository(fn) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'propose-guard-')))
  const git = (...args) => {
    const run = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })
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
const refused = (result, pattern) => {
  assert.equal(result.refusals.length, 1, JSON.stringify(result.refusals))
  assert.match(result.refusals[0], pattern)
}

await test('a small change with a new test passes, and is described from the diff', () => repository(({ put, change }) => {
  const result = change(() => { put(TOOL, 'one\n2\nthree\npublic-project\n'); put('tests/new.test.mjs', 'x\n'.repeat(100)) })
  assert.deepEqual(result.refusals, [])
  assert.deepEqual(result.files, [{ path: TOOL, status: 'M', added: 1, removed: 1 }])
  assert.deepEqual(result.tests, [{ path: 'tests/new.test.mjs', status: 'A', added: 100, removed: 0 }])
}))

await test('a judge, a frozen file, an existing test, a deletion and a rename are refused by name', () => repository(({ git, put, change }) => {
  refused(change(() => put('scripts/evals/x.mjs', 'x\n')), /scripts\/evals\/x\.mjs: .*judges/)
  refused(change(() => put('scripts/locked.mjs', 'y\n')), /scripts\/locked\.mjs: .*frozen/)
  assert.ok(change(() => put('tests/old.test.mjs', 'new\n')).refusals.some(line => /tests\/old\.test\.mjs: .*existing test/.test(line)))
  refused(change(() => { put(TOOL, 'x\n'); put('tests/locked.test.mjs', 'x\n') }), /tests\/locked\.test\.mjs: a frozen path/)
  refused(change(() => put('scripts/new.test.mjs', 'x\n')), /scripts\/new\.test\.mjs: an existing test/)
  // Only a test file counts as a new test, whatever its folder; and no name differs from another in case only.
  for (const path of ['tests/CLAUDE.md', 'tests/package.json', 'tests/.gitattributes', 'tests/helper.mjs', 'tests/a`b.test.mjs', 'tests/Locked.test.mjs',
    'tests/deep/x.test.mjs', 'tests/x.test.js', 'tests/x.test.cjs']) {
    refused(change(() => { put(TOOL, 'x\n'); put(path, 'x\n') }), /^tests\/.*: /)
  }
  refused(change(() => git('rm', '-q', TOOL)), /seo-check\.mjs: .*removed/)
  refused(change(() => git('mv', TOOL, 'docs/other.md')), /seo-check\.mjs: .*removed/)
  refused(change(() => {}), /changes nothing/)
  refused(change(() => put('tests/new.test.mjs', 'x\n')), /only adds tests/)
}))

await test('a name that differs from another only in case is refused', () => repository(({ root, git, put, base }) => {
  // Made in Git's index: on macOS both names are one file, and Git would see a change of the first.
  put(TOOL, 'x\n')
  git('add', TOOL)
  git('update-index', '--add', '--cacheinfo', `100644,${git('rev-parse', `${base}:tests/old.test.mjs`)},tests/Old.test.mjs`)
  git('commit', '-q', '-m', 'x')
  const names = git('ls-tree', '--name-only', 'HEAD', 'tests/').split('\n')
  assert.ok(names.includes('tests/Old.test.mjs') && names.includes('tests/old.test.mjs'), names.join())
  refused(guardChange({ repo: root, base, commit: git('rev-parse', 'HEAD'), own: [] }), /^tests\/Old\.test\.mjs: .*only in case/)
}))

await test('links, modes and binary files are refused', () => repository(({ root, put, change }) => {
  refused(change(() => symlinkSync('/etc/passwd', join(root, 'docs/link.md'))), /link\.md: .*regular file/)
  refused(change(() => chmodSync(join(root, TOOL), 0o755)), /seo-check\.mjs: .*mode/)
  refused(change(() => put('docs/data.md', 'a\0b')), /data\.md: .*text/)
}))

await test('forty changed lines without tests, and no more', () => repository(({ put, change }) => {
  assert.deepEqual(change(() => put('docs/new.md', 'x\n'.repeat(40))).refusals, [])
  refused(change(() => put('docs/new.md', 'x\n'.repeat(41))), /41 changed lines/)
  // Removed lines count too, and so does each of several files.
  refused(change(() => { put(TOOL, ''); put('docs/new.md', 'x\n'.repeat(37)) }), /41 changed lines/)
  refused(change(() => { put('docs/new.md', 'x\n'); put('tests/big.test.mjs', 'x\n'.repeat(301)) }), /301 lines of tests/)
}))

await test('the catalog may change in its hashes only', () => repository(({ put, change }) => {
  const catalog = (status, sha256) => put('spec/offering-capabilities.json', JSON.stringify({ status, assets: [{ source: 'a', sha256 }] }))
  const edit = (...args) => () => { put(TOOL, 'x\n'); catalog(...args) }
  assert.deepEqual(change(edit('ok', 'b'.repeat(64))).refusals, [])
  refused(change(edit('changed', 'b'.repeat(64))), /offering-capabilities\.json: .*hashes/)
  for (const text of ['any text', '', 'b'.repeat(63), 'b'.repeat(65), 'g'.repeat(64), null]) refused(change(edit('ok', text)), /offering-capabilities\.json: .*hashes/)
  for (const text of ['{', '', JSON.stringify({ status: 'ok', assets: [{ source: 'a', sha256: 'a'.repeat(64) }] }, null, 1)]) {
    refused(change(() => { put(TOOL, 'x\n'); put('spec/offering-capabilities.json', text) }), /offering-capabilities\.json: .*hashes/)
  }
}))

await test('private text is refused, and the refusal does not repeat it', () => repository(({ put, change }) => {
  const line = (text, names) => change(() => put('docs/new.md', text + '\n'), names)
  for (const [text, names] of [['const x = 1 // see Secret-App', ['secret-app']], ['read /home/somebody/x', []], ['read /Users/somebody/x', []],
    ['mail person@company.test', []], [`key = "ghp_${'a1'.repeat(18)}"`, []]]) {
    const result = line(text, names)
    refused(result, /new\.md: .*private/)
    for (const word of ['secret-app', 'somebody', 'person@', 'ghp_']) assert.ok(!result.refusals[0].toLowerCase().includes(word), result.refusals[0])
  }
  // The whole path must be public, not only the name in it: a public word is no licence for the folders behind it.
  refused(line('read /home/public-project/clients/x.txt', []), /private/)
  refused(line('read "/root/clients/x.txt"', []), /private/)
  assert.deepEqual(line('read /home/shown/path.txt', []).refusals, [])
  // A name that PandaStack already shows, part of a longer word, or too short to mean anything, is not private.
  assert.deepEqual(line('public-project', ['public-project']).refusals, [])
  refused(line('see proj', ['proj']), /private/)
  assert.deepEqual(line('my-secret-applet', ['secret-app']).refusals, [])
  assert.deepEqual(line('topsecret-app, and nothing', ['secret-app', '...']).refusals, [])
  // The parts of a name count however they are joined, also in a file's name and over two lines.
  for (const text of ['secret-app-fixture', 'secret_app_x', 'the Secret App', 'secretApp', 'secretAppFixture', 'secretapp', 'a secret\napp here']) refused(line(text, ['secret-app']), /private/)
  refused(change(() => { put(TOOL, 'x\n'); put('tests/in-secret-app.test.mjs', 'x\n') }, ['secret-app']), /private/)
  refused(line('open secret-app now', ['secretapp']), /private/)
  // Beside capitals and digits, and in either form of an accent.
  for (const [name, text] of [['xyz', 'class XYZClient {}'], ['acme', 'HTTPAcme'], ['acme', 'acme2'], ['acme', 'run2acme'], ['acme-api', 'new AcmeAPIClient()'], ['secret-app', 'secretApp2'],
    ['caf\u00e9-x', 'cafe\u0301 x']]) refused(line(text, [name]), /private/)
  // A package with its version is no address. A long line is not read at all: the checks would take minutes.
  assert.deepEqual(line('left-pad@1.3.0 and a@2.0', []).refusals, [])
  refused(line('mail me@example.invalid', []), /private/)
  const began = Date.now()
  refused(line('a'.repeat(200_000), []), /a line is longer than 2000 characters/)
  assert.ok(Date.now() - began < 5000)
  assert.deepEqual(line('a'.repeat(2000), []).refusals, [])
  // Loose letters in the base are not the name, and one public spelling does not make another one public.
  for (const text of ['for xyz', 'for x-yz', 'for xYz']) refused(line(text, ['xyz']), /private/)
  refused(line('nothing to do for todo', ['to-do']), /private/)
  // Ordinary words that the base shows in another spelling are no secret, though a folder has their name.
  for (const [name, text] of [['read-file', 'await readFile(x)'], ['to-do', 'nothing to do here']]) {
    assert.deepEqual(change(() => put('docs/new.md', text + '\n'), [name]).refusals, [], name)
  }
  refused(line('read ~/work/client/x.txt', []), /private/)
  assert.deepEqual(line('read ~/.claude/new/x.txt', []).refusals, [])
  assert.deepEqual(line('as is', ['is', '', null]).refusals, [])
  refused(change(() => put('docs/new.md', 'by some-user\n'), [], [], ['some-user']), /private/)
  refused(change(() => { put(TOOL, 'x\n'); put('docs/secret-app.md', '') }, ['secret-app']), /private/)
}))

await test('the words of a report may not be copied', () => repository(({ put, change }) => {
  const reports = ['Exit 1: cannot  read /srv/billing/x.json while the audit was running', 'five words of a message here', 'too short', 'read ("/srv/ops/y.json").', 'and / or', 'n/a', 'Tool says: ODD_ERROR_CODE - and stops', '', null]
  const line = text => change(() => put('docs/new.md', text + '\n'), [], reports)
  for (const text of ['// Cannot read /srv/billing/x.json', "at('/srv/billing/x.json')", '// while the audit was running, it broke', '// WHILE  the audit was running', "at('/srv/ops/y.json')"]) {
    const result = line(text)
    refused(result, /new\.md: .*report/)
    assert.doesNotMatch(result.refusals[0], /billing|audit was/)
  }
  refused(line('// while the audit\n// was running'), /report/)
  refused(line('while-the-audit-was-running'), /report/)
  refused(change(() => { put(TOOL, 'x\n'); put('tests/while-the-audit-was-running.test.mjs', 'x\n') }, [], reports), /report/)
  refused(line('tool-says-odd-error-code-and-stops'), /report/)
  // A command is mostly options, numbers and file names, and an honest test runs it again. Its prose still counts.
  const command = text => change(() => put('docs/new.md', text + '\n'), [], ['node tool.mjs list --limit 5 --json --all', 'tool.mjs --title "the quiet plan of --next year"',
    'sum one 21 22 23 24', 'join two.mjs three.mjs four.mjs five.mjs'])
  for (const text of ["run('node', ['tool.mjs', 'list', '--limit', '5', '--json', '--all'])", 'sum(one, 21, 22, 23, 24)', 'join two.mjs three.mjs four.mjs five.mjs']) {
    assert.deepEqual(command(text).refusals, [], text)
  }
  refused(command("['--title', 'the quiet plan of --next year']"), /report/)
  // Four words, other words, and words that the base already shows.
  for (const text of ['// the audit was running', '// the audit reads its input', '// five words of a message here', '// too short', '1 / 2', '// n/a', "error('Tool says: ODD_ERROR_CODE')", '// tool says ODD_ERROR_CODE and']) assert.deepEqual(line(text).refusals, [], text)
}))

await test('a path that the base has is public, so the file a report names can be fixed', () => repository(({ put, change }) => {
  const fix = text => change(() => put(TOOL, `one\n${text}\nthree\npublic-project\n`), [], [`node ${TOOL} crashes`, `see ${TOOL}:12, "docs/shown.md" and /srv/x/${TOOL}`, 'core/new/place.md is missing'])
  assert.deepEqual(fix('2').refusals, [])
  assert.deepEqual(fix(`// ${TOOL} and docs/shown.md`).refusals, [], 'also in the text')
  refused(fix(`// /srv/x/${TOOL}`), /seo-check\.mjs: .*report/)
  // Git's own lines above the change are no added text, and two paths of the base in a row are no path of it.
  assert.deepEqual(change(() => put(TOOL, 'x\n'), [], [`+++ b/${TOOL}`]).refusals, [])
  refused(change(() => put(TOOL, '// shown.md/graphs/seo\n'), [], ['see shown.md/graphs/seo']), /seo-check\.mjs: .*report/)
  refused(fix('// core/new/place.md'), /seo-check\.mjs: .*report/)
  // A folder on this machine can have the name of a public file, which says nothing about how it is written elsewhere.
  assert.deepEqual(change(() => put('docs/new.md', 'the seo-check\n'), ['seo-check']).refusals, [])
  for (const [text, name] of [['the graphs seo', 'graphs-seo'], ['the hown one', 'hown'], ['the show one', 'show']]) refused(change(() => put('docs/new.md', text + '\n'), [name]), /private/)
}))

await test('a refusal names no file whose name is private', () => repository(({ put, change }) => {
  const names = ['secret-app'], reports = ['it failed while the audit was running']
  for (const path of ['docs/secret-app.md', 'spec/secret-app.md', 'secret-app/x.mjs', 'docs/while-the-audit-was-running.md', 'docs/a/home/secret-app/x.md', 'scripts/evals/secretApp.mjs']) {
    const { refusals } = change(() => { put(TOOL, 'x\n'); put(path, 'x\n') }, names, reports)
    assert.equal(refusals.length, 1, path)
    assert.match(refusals[0], /^changed file [12]: /, path)
    assert.doesNotMatch(refusals[0], /secret|audit/i)
  }
  // What the base has is public, and a plain new name is shown.
  refused(change(() => put('spec/new.md', 'x\n'), names, reports), /^spec\/new\.md: a frozen path/)
  refused(change(() => put('tests/old.test.mjs', 'x\n'), ['old'], reports), /^tests\/old\.test\.mjs: /)
}))

await test('the settings of a skill or an agent may not change', () => repository(({ root, git, put }) => {
  const agent = (settings, text = 'one\n') => put('docs/agents/a.md', `---\n${settings}\n---\n${text}`)
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'x'); return git('rev-parse', 'HEAD') }
  agent('name: a\ntools: Read')
  const before = commit(), result = edit => { git('checkout', '-q', '--detach', before); edit(); return guardChange({ repo: root, base: before, commit: commit(), own: [] }) }
  assert.deepEqual(result(() => agent('name: a\ntools: Read', 'two\n---\nmore\n')).refusals, [])
  for (const settings of ['name: a\ntools: Read, Bash', 'name: a', 'name: a\ntools: Read\nmodel: x']) refused(result(() => agent(settings)), /a\.md: its settings change/)
  refused(result(() => put('docs/agents/a.md', 'one\n')), /its settings change/)
  refused(result(() => put('docs/agents/a.md', '---\r\nname: b\r\n---\r\none\n')), /its settings change/)
  refused(result(() => put('docs/agents/b.md', '---\nname: b\n---\nx\n')), /b\.md: its settings change/)
  for (const start of ['\uFEFF', '\n']) refused(result(() => put('docs/agents/b.md', `${start}---\nname: b\n---\nx\n`)), /b\.md: its settings change/)
  git('checkout', '-q', '--detach', before)
  const windows = name => put('docs/agents/w.md', `---\r\nname: ${name}\r\n---\r\none\r\n`)
  windows('a')
  const old = commit()
  windows('b')
  refused(guardChange({ repo: root, base: old, commit: commit(), own: [] }), /w\.md: its settings change/)
}))

await test('an instruction about a provider\'s filter is refused', () => repository(({ put, change }) => {
  refused(change(() => put('core/skills/a/SKILL.md', 'Use words the content filter accepts.\n')), /SKILL\.md: .*filter/)
  assert.deepEqual(change(() => put('core/skills/a/SKILL.md', 'Filter the list by name.\n')).refusals, [])
}))
