import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { parseWorkflowYaml } from '../../autobuild/tool/lib/workflow-yaml.mjs'
import { join } from 'node:path'
import { captureBaseline } from '../../autobuild/tool/lib/ci/baseline.mjs'
import { discoverRepo } from '../../autobuild/tool/lib/ci/discover.mjs'
import nodeTest from 'node:test'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'

const root = realpathSync(new URL('../../../', import.meta.url))
const test = ['test-workflow.mjs', 'workflow-file-runner.mjs'].some(name =>
  process.argv[1] && realpathSync(process.argv[1]) === join(root, 'scripts', name)) ? workflowTest : nodeTest
const file = '.github/workflows/site-qa-fixture.yml'
const workflow = (text = readFileSync(join(root, file), 'utf8')) => text.replaceAll('\r\n', '\n')

await test('fixture baseline records both offline and live test steps', async () => {
  const profile = await discoverRepo(root, { config: { gate: [] } })
  const { testSteps } = captureBaseline({ profile, attempts: [], timings: [], policy: { baselineRuns: 5 } })
  assert.deepEqual(testSteps.filter(id => id.startsWith(file + '#')), [
    file + '#fixture#Check fixture construction', file + '#fixture#Require all live controls'
  ])
})

await test('fixture guard reads identical workflow text on LF and CRLF checkouts', () => {
  const lf = readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
  assert.equal(workflow(lf), lf)
  assert.equal(workflow(lf.replaceAll('\n', '\r\n')), lf)
})

await test('site QA runs one read-only PR fixture job on matching changes', () => {
  const yaml = workflow()
  assert.deepEqual(yaml.split('\n').filter(line => line && !line.startsWith('          ')), [
    'name: Site QA fixture', 'on:', '  pull_request:', '    types: [opened, synchronize, reopened]',
    '    paths:', "      - 'graphs/site-qa/**'", "      - '" + file + "'",
    'permissions:', '  contents: read', 'jobs:', '  fixture:', '    runs-on: ubuntu-22.04',
    '    timeout-minutes: 20', '    steps:', '      - uses: actions/checkout@v4', '        with:',
    '      - uses: actions/setup-node@v4', '        with:',
    '      - name: Check tools and record versions', '        env:', '        shell: bash', '        run: |',
    '      - name: Check fixture construction', '        run: env -u SITE_QA_FIXTURE_LIVE node --test graphs/site-qa/tests/fixture-live.test.mjs',
    '      - name: Install pinned Chromium', '        shell: bash', '        run: |',
    '      - name: Require all live controls', '        shell: bash', '        run: |'
  ])
  assert.match(yaml, /checkout@v4\n        with:\n          persist-credentials: false\n      - uses:/)
  assert.match(yaml, /setup-node@v4\n        with:\n          node-version: '24\.24\.0'\n      - name:/)
  assert.doesNotMatch(yaml, /sudo|--with-deps|pull_request_target|secrets\.|continue-on-error|upload-artifact|npx/)
})

const block = (...lines) => lines.join('\n') + '\n'
function checkCommands(yaml) {
  const { steps } = parseWorkflowYaml(yaml).jobs.fixture
  assert.deepEqual(steps.map(step => step.run), [
    undefined, undefined,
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
  assert.throws(() => checkCommands(yaml + '          echo extra\n'), assert.AssertionError)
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
