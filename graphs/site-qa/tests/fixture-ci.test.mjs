import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
  const profile = await discoverRepo(root)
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
  for (const item of ['git:git', 'ip:iproute2', 'unshare:util-linux', 'setpriv:util-linux', 'timeout:coreutils',
    'PLAYWRIGHT_BROWSERS_PATH=', '$RUNNER_TEMP/', '$GITHUB_ENV', 'ImageVersion', 'git rev-parse HEAD',
    'npm ci --prefix graphs/site-qa/optional/site-qa --ignore-scripts --no-audit --no-fund',
    '1.62.1', 'node graphs/site-qa/optional/site-qa/node_modules/playwright/cli.js install chromium\n'])
    assert.ok(yaml.includes(item), item)
})

await test('live step rejects incomplete, skipped, duplicate, failed and wrong-browser TAP', () => {
  const step = workflow().split('        run: |\n').at(-1).replace(/^          /gm, '')
  assert.match(step, /SITE_QA_FIXTURE_LIVE=1 node --test --unhandled-rejections=strict --test-reporter=tap graphs\/site-qa\/tests\/fixture-live\.test\.mjs/)
  const names = ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  const modes = ['healthy', 'missing', 'prefetch', 'redirect', 'expiry']
  const rows = modes.map(mode => ({ mode, version: '151.0.1', sandbox: true, args: ['#1 "quoted"'] }))
  const program = `import test from 'node:test'
    for (const name of ${JSON.stringify(names)}) await test('fixture ' + name, t => {
      if (name === 'C0 diagnostics') t.diagnostic(JSON.stringify(${JSON.stringify(rows)}))
    })`
  const producer = spawnSync(process.execPath, ['--input-type=module', '--test-reporter=tap', '--eval', program],
    { env: {}, encoding: 'utf8', timeout: 5000 })
  assert.equal(producer.status, 0, producer.stderr)
  const tap = producer.stdout
  const temp = mkdtempSync(join(tmpdir(), 'fixture-ci-'))
  try {
    // Substitute only the browser test producer. Run the workflow's actual pipeline and checks.
    const run = (output, code = 0) => {
      // Make a bare Node lookup fail even when the host PATH supplies one.
      const stub = 'hash -p "$RUNNER_TEMP/missing" node\nnode() { if [[ "$1" == --test ]]; then printf "%s\\n" "$OUTPUT"; return "$STATUS"; else "$NODE_EXE" "$@"; fi; }\n'
      const result = spawnSync('bash', ['--noprofile', '--norc', '-c', stub + step], { cwd: temp, timeout: 5000,
        env: { PATH: process.env.PATH, NODE_EXE: process.execPath, RUNNER_TEMP: temp, OUTPUT: output, STATUS: String(code) }, encoding: 'utf8' })
      assert.ifError(result.error)
      assert.equal(result.signal, null)
      return result.status
    }
    assert.equal(run(tap), 0)
    assert.notEqual(run(tap, 1), 0)
    for (const bad of ['', tap.replace(/^ok 1 .*$/m, ''), tap.replace('ok 2 - fixture regression', 'ok 2 - fixture healthy'),
      tap + '\nok 5 - fixture healthy', tap.replace('ok 1 - fixture healthy', 'ok 1 - fixture healthy # SKIP'),
      tap.replace('151.', '150.'), tap.replace(/^# \[.*$/m, ''), tap.replace('"sandbox":true', '"sandbox":false'),
      ...['fail', 'skipped', 'cancelled', 'todo'].map(key => tap.replace(key + ' 0', key + ' 1'))])
      assert.notEqual(run(bad), 0)
  } finally { rmSync(temp, { recursive: true, force: true }) }
})
