import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { parseWorkflowYaml } from '../../autobuild/tool/lib/workflow-yaml.mjs'
import { dirname, join } from 'node:path'
import { captureBaseline } from '../../autobuild/tool/lib/ci/baseline.mjs'
import { discoverRepo } from '../../autobuild/tool/lib/ci/discover.mjs'
import nodeTest from 'node:test'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'

const root = realpathSync(new URL('../../../', import.meta.url))
const test = ['test-workflow.mjs', 'workflow-file-runner.mjs'].some(name =>
  process.argv[1] && realpathSync(process.argv[1]) === join(root, 'scripts', name)) ? workflowTest : nodeTest
const file = '.github/workflows/test.yml'
const workflow = (text = readFileSync(join(root, file), 'utf8')) => text.replaceAll('\r\n', '\n')

await test('fixture baseline records both offline and live test steps', async () => {
  const profile = await discoverRepo(root, { config: { gate: [] } })
  const { testSteps } = captureBaseline({ profile, attempts: [], timings: [], policy: { baselineRuns: 5 } })
  assert.deepEqual(testSteps.filter(id => id.startsWith(file + '#fixture#')), [
    file + '#fixture#Check fixture construction', file + '#fixture#Require all live controls'
  ])
})

await test('fixture guard reads identical workflow text on LF and CRLF checkouts', () => {
  const lf = readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
  assert.equal(workflow(lf), lf)
  assert.equal(workflow(lf.replaceAll('\n', '\r\n')), lf)
})

const jobs = () => parseWorkflowYaml(workflow()).jobs
const RUN_UNLESS_UNCHANGED = "steps.changes.outputs.changed != 'false'"

await test('the required test job includes one read-only fixture job on every run', () => {
  const yaml = workflow(), { fixture, test: required } = jobs()
  assert.equal(existsSync(join(root, '.github/workflows/site-qa-fixture.yml')), false, 'a separate workflow can pass before the required one')
  assert.match(yaml, /^permissions:\n  contents: read\n(?! )/m)
  assert.deepEqual(required.needs, ['shard', 'fixture'])
  assert.equal(required.if, 'always()')
  assert.deepEqual(Object.keys(fixture).sort(), ['runs-on', 'steps', 'timeout-minutes'], 'no job-level condition, so it is never skipped')
  assert.deepEqual(fixture.steps.map(({ run, ...step }) => step), [
    { uses: 'actions/checkout@v4', with: { 'persist-credentials': 'false', 'fetch-depth': '0' } },
    { name: 'Find site QA changes', id: 'changes', env: { BASE: "${{ github.event_name == 'push' && github.event.before || 'HEAD^1' }}" }, shell: 'bash' },
    { uses: 'actions/setup-node@v4', if: RUN_UNLESS_UNCHANGED, with: { 'node-version': '24.24.0' } },
    { name: 'Check tools and record versions', if: RUN_UNLESS_UNCHANGED, env: { PR_HEAD: '${{ github.event.pull_request.head.sha }}' }, shell: 'bash' },
    { name: 'Check fixture construction', if: RUN_UNLESS_UNCHANGED },
    { name: 'Install pinned Chromium', if: RUN_UNLESS_UNCHANGED, shell: 'bash' },
    { name: 'Require all live controls', if: RUN_UNLESS_UNCHANGED, shell: 'bash' }
  ])
  const [text] = yaml.match(/^  fixture:\n(?:    .*\n|\n)+/m)
  assert.match(text, /fixture-tap\.mjs/)
  assert.doesNotMatch(text, /sudo|--with-deps|secrets\.|continue-on-error|upload-artifact|npx/)
  assert.doesNotMatch(yaml, /pull_request_target/)
})

// A disposable repository for the comparison step.
function changesRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'site-qa-changes-')), repo = join(dir, 'repo')
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env: gitEnv(), encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const write = path => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), String(Math.random())) }
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD') }
  mkdirSync(repo); git('init', '-q')
  return { dir, repo, git, write, commit }
}

await test('the disposable repository never touches a repository named by the caller\'s Git environment', () => {
  const caller = changesRepo(), saved = { ...process.env }; let scratch
  try {
    caller.write('kept.txt'); caller.commit()
    caller.write('kept.txt'); caller.write('pending.txt'); caller.git('add', 'pending.txt')
    const index = join(caller.repo, '.git/index')
    const state = () => [caller.git('rev-parse', 'HEAD'), caller.git('log', '--format=%s'), caller.git('status', '--porcelain'), readFileSync(index, 'hex')]
    const before = state()
    assert.equal(before[2], 'M kept.txt\nA  pending.txt')
    Object.assign(process.env, { GIT_DIR: join(caller.repo, '.git'), GIT_WORK_TREE: caller.repo, GIT_INDEX_FILE: index })
    try { scratch = changesRepo(); scratch.write('mine.txt'); scratch.commit() }
    finally { for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) if (key in saved) process.env[key] = saved[key]; else delete process.env[key] }
    assert.deepEqual(state(), before)
    assert.equal(scratch.git('ls-files'), 'mine.txt')
  } finally { for (const made of [caller, scratch]) if (made) rmSync(made.dir, { recursive: true, force: true }) }
})

await test('only a proven absence of site QA changes skips the fixture', () => {
  const { dir, repo, write, commit } = changesRepo(), output = join(dir, 'output')
  const detect = BASE => {
    writeFileSync(output, '')
    const { run } = jobs().fixture.steps.find(step => step.id === 'changes')
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run],
      { cwd: repo, env: { PATH: process.env.PATH, HOME: dir, BASE, GITHUB_OUTPUT: output }, encoding: 'utf8' })
    return [result.status, readFileSync(output, 'utf8')]
  }
  try {
    for (const path of ['graphs/site-qa/a.mjs', 'graphs/site-qa/b.mjs', file, 'other.txt']) write(path)
    const first = commit()
    for (const path of ['other.txt', 'graphs/site-qa-other/a.mjs', 'docs/graphs/site-qa/a.mjs', '.github/workflows/test.yml.bak',
      'graphs/hunt/skills/bughunt/evidence.mjs.bak', 'graphs/hunt/skills/bughunt/intake.mjs']) {
      write(path); commit()
      assert.deepEqual(detect('HEAD^1'), [0, 'changed=false\n'], path)
    }
    for (const change of [() => write('graphs/site-qa/a.mjs'), () => write(file), () => write('graphs/site-qa/new/c.mjs'),
      ...['evidence.mjs', 'private-files.mjs', 'private-files.sh'].map(name => () => write('graphs/hunt/skills/bughunt/' + name)),
      () => rmSync(join(repo, 'graphs/site-qa/a.mjs')), () => renameSync(join(repo, 'graphs/site-qa/b.mjs'), join(repo, 'b.mjs'))]) {
      change(); commit()
      assert.deepEqual(detect('HEAD^1'), [0, 'changed=true\n'], String(change))
    }
    write('other.txt'); commit()
    assert.deepEqual(detect('HEAD^1'), [0, 'changed=false\n'])
    assert.deepEqual(detect(first), [0, 'changed=true\n'], 'a push is compared with the commit before it')
    for (const base of ['', '0'.repeat(40), 'b'.repeat(40), 'missing']) {
      const [status, written] = detect(base)
      assert.notEqual(status, 0, 'unreadable base ' + base)
      assert.equal(written, '')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('the required job passes only when the shards and the fixture both succeeded', () => {
  const [{ run, env }] = jobs().test.steps
  assert.deepEqual(env, { SHARDS: '${{ needs.shard.result }}', FIXTURE: '${{ needs.fixture.result }}' })
  for (const SHARDS of ['success', 'failure', 'cancelled', 'skipped', '']) for (const FIXTURE of ['success', 'failure', 'cancelled', 'skipped', '']) {
    const { status } = spawnSync('bash', ['-e', '-c', run], { env: { PATH: process.env.PATH, SHARDS, FIXTURE } })
    assert.equal(status === 0, SHARDS === 'success' && FIXTURE === 'success', `shards ${SHARDS}, fixture ${FIXTURE}`)
  }
})

const block = (...lines) => lines.join('\n') + '\n'
function checkCommands(yaml) {
  const { steps } = parseWorkflowYaml(yaml).jobs.fixture
  assert.deepEqual(steps.map(step => step.run), [
    undefined,
    block(
      'code=0',
      `git diff --quiet "$BASE" HEAD -- graphs/site-qa .github/workflows/test.yml graphs/hunt/skills/bughunt/evidence.mjs 'graphs/hunt/skills/bughunt/private-files.*' || code=$?`,
      'case "$code" in',
      '  0) changed=false ;;',
      '  1) changed=true ;;',
      '  *) echo "::error::Cannot compare HEAD with ${BASE:-an empty base}" >&2; exit 1 ;;',
      'esac',
      'echo "Site QA paths changed since $BASE: $changed"',
      'echo "changed=$changed" >> "$GITHUB_OUTPUT"'),
    undefined,
    block(
      'missing=()',
      'for pair in git:git ip:iproute2 unshare:util-linux setpriv:util-linux timeout:coreutils; do',
      '  command -v "${pair%%:*}" >/dev/null || missing+=("${pair%%:*} (${pair##*:})")',
      'done',
      'if ((${#missing[@]})); then',
      '  echo "::error::Missing required tools: ${missing[*]}" >&2',
      '  exit 1',
      'fi',
      'tested=$(git rev-parse --verify HEAD^{commit}) || exit 1',
      'test -n "$tested" || exit 1',
      'echo "$GITHUB_REF head=$PR_HEAD tested=$tested"',
      'echo "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"',
      'echo "Image $ImageOS $ImageVersion"',
      'node --version',
      'git --version'),
    'env -u SITE_QA_FIXTURE_LIVE node --test graphs/site-qa/tests/fixture-live.test.mjs',
    block(
      'browsers=$(mktemp -d "$RUNNER_TEMP/site-qa.XXXXXXXX")',
      'export PLAYWRIGHT_BROWSERS_PATH="$browsers"',
      'echo "PLAYWRIGHT_BROWSERS_PATH=$browsers" >> "$GITHUB_ENV"',
      'npm ci --prefix graphs/site-qa/optional/site-qa --ignore-scripts --no-audit --no-fund',
      'version=$(node -p "require(\'./graphs/site-qa/optional/site-qa/node_modules/playwright/package.json\').version")',
      'echo "Playwright $version"',
      'test "$version" = 1.62.1',
      'node graphs/site-qa/optional/site-qa/node_modules/playwright/cli.js install chromium'),
    block(
      'set -eo pipefail',
      'tap=$(mktemp "$RUNNER_TEMP/site-qa-tap.XXXXXXXX")',
      'SITE_QA_FIXTURE_LIVE=1 node --test --unhandled-rejections=strict --test-reporter=tap graphs/site-qa/tests/fixture-live.test.mjs | tee "$tap"',
      'node graphs/site-qa/tests/fixture-tap.mjs < "$tap"')
  ])
}

await test('fixture run blocks match exactly, including pipeline failure handling', () => {
  const yaml = workflow()
  checkCommands(yaml)
  assert.throws(() => checkCommands(yaml.replace('          node --version\n          git --version\n', '$&          echo extra\n')), assert.AssertionError)
  assert.throws(() => checkCommands(yaml.replace('set -eo pipefail', 'set -e')), assert.AssertionError)
})

await test('documented construction explicitly disables live mode before installation', () => {
  const readme = readFileSync(join(root, 'graphs/site-qa/README.md'), 'utf8').replaceAll('\r\n', '\n')
  assert.ok(readme.includes('\nenv -u SITE_QA_FIXTURE_LIVE node --test tests/fixture-live.test.mjs\nnpm ci '))
})

await test('live step rejects incomplete, skipped, duplicate, failed and wrong-browser TAP', () => {
  const names = ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  const modes = ['healthy', 'missing', 'prefetch', 'redirect', 'expiry']
  const rows = modes.map(mode => ({ mode, version: '151.0.1', sandbox: true, args: ['#1 "quoted"'] }))
  // reports: the browser report each control emits, by control name.
  const produceFrom = reports => {
    const program = `import test from 'node:test'
      for (const name of ${JSON.stringify(names)}) await test('fixture ' + name, t => {
        const report = ${JSON.stringify(reports)}[name]
        if (report) t.diagnostic(JSON.stringify(report))
      })`
    const producer = spawnSync(process.execPath, ['--input-type=module', '--test-reporter=tap', '--eval', program],
      { env: {}, encoding: 'utf8', timeout: 5000 })
    assert.equal(producer.status, 0, producer.stderr)
    // A duration before the C0 report can contain the expected browser major.
    const tap = producer.stdout.replace(/^  duration_ms: .*$/m, '  duration_ms: 151.25')
    assert.match(tap, /^  duration_ms: 151\.25[\s\S]*^# \[\{"mode":/m)
    return tap
  }
  const produce = report => produceFrom({ 'C0 diagnostics': report })
  const tap = produce(rows)
  const withFirstRow = changes => produce([{ ...rows[0], ...changes }, ...rows.slice(1)])
  const run = input => {
    const result = spawnSync(process.execPath, [join(root, 'graphs/site-qa/tests/fixture-tap.mjs')],
      { input, env: {}, encoding: 'utf8', timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result.status
  }
  assert.equal(run(tap), 0)
  for (const bad of ['', tap.replace(/^ok 1 .*$/m, ''), tap.replace('ok 2 - fixture regression', 'ok 2 - fixture healthy'),
    tap + '\nok 5 - fixture healthy', tap.replace('ok 1 - fixture healthy', 'ok 1 - fixture healthy # SKIP'),
    withFirstRow({ version: '150.0.1' }), tap.replace(/^# \[.*$/m, ''), withFirstRow({ sandbox: false }),
    ...['fail', 'skipped', 'cancelled', 'todo'].map(key => tap.replace(key + ' 0', key + ' 1'))])
    assert.notEqual(run(bad), 0)
  // The report is evidence only when the C0 control emitted it.
  for (const other of names.filter(name => name !== 'C0 diagnostics')) {
    assert.notEqual(run(produceFrom({ [other]: rows })), 0, 'report from ' + other)
    assert.notEqual(run(produceFrom({ [other]: rows, 'C0 diagnostics': rows })), 0, 'second report from ' + other)
  }
  const [report] = tap.match(/^# \[.*\n/m)
  const late = tap.replace(report, '').replace(/^1\.\.4\n/m, plan => plan + report)
  assert.ok(late.includes('1..4\n' + report))
  assert.notEqual(run(late), 0, 'report after the plan line')
})
