// Exercise the macOS CI wiring and summary with representative suite output.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { settle } from '../scripts/workflow-pool.mjs'

const summary = () => import('../scripts/ci-macos-summary.mjs')
const workflow = () => readFileSync(new URL('../.github/workflows/test-macos.yml', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')
const native = ({ reporter, passed, failed, cancelled, skipped, todo }) => [
  ['tests', passed + failed + cancelled + skipped + todo], ['suites', 0], ['pass', passed],
  ['fail', failed], ['cancelled', cancelled], ['skipped', skipped], ['todo', todo]
].map(([label, count]) => `${reporter} ${label} ${count}`).join('\n')

await test('a standalone macOS check runs on all pull requests with read-only permissions', () => {
  const source = workflow()
  assert.match(source, /^on:\n  pull_request:\n(?= {2}\S|\S)/m)
  assert.doesNotMatch(source, /pull_request_target|secrets\.|continue-on-error/)
  assert.match(source, /^permissions:\n  contents: read$/m, 'tests/ci-macos.test.mjs requires read-only contents')
  assert.match(source, /^    runs-on: macos-15$/m)
  assert.match(source, /^    timeout-minutes: 30$/m)
  assert.match(source, /^    env:\n      FORCE_COLOR: '0'$/m)
  assert.match(source, /actions\/checkout@v4\n        with:\n          fetch-depth: 0\n          persist-credentials: false/)
  assert.match(source, /actions\/setup-node@v4\n        id: node\n        with:\n          node-version: 24/)
})

await test('a failed suite leaves the next suite eligible and the summary reads each outcome', () => {
  const source = workflow()
  assert.match(source, /^defaults:\n  run:\n    shell: bash$/m)
  for (const [id, command] of [
    ['validation', 'bash scripts/validate.sh'], ['workflow', 'bash scripts/test-workflow.sh'],
    ['autobuild', 'node --test --test-reporter=tap test/*.test.mjs']
  ]) {
    const step = source.split(`        id: ${id}\n`)[1]?.split('\n      - ')[0] ?? ''
    assert.ok(step.includes("if: ${{ !cancelled() && steps.node.outcome == 'success' }}"), id)
    assert.ok(step.includes(`${command} 2>&1 | tee "$RUNNER_TEMP/mac-${id}.log"`), id)
    if (id === 'autobuild') assert.ok(step.includes('working-directory: graphs/autobuild/tool'))
    assert.ok(source.includes('"${{ steps.' + id + '.outcome }}"'), id)
  }
  assert.match(source, /if: \$\{\{ always\(\) \}\}\n        run: >-\n          node scripts\/ci-macos-summary\.mjs/)
})

await test('the Mac runner installs ShellCheck and exposes the GNU timeout command', () => {
  const setup = workflow().split('      - name: Install macOS check tools\n')[1]?.split('\n      - ')[0] ?? ''
  assert.match(setup, /brew install shellcheck coreutils/)
  assert.ok(setup.includes('timeout_bin="$(brew --prefix coreutils)/bin/gtimeout"'))
  assert.ok(setup.includes('ln -s "$timeout_bin" "$tools_dir/timeout"'))
  assert.ok(setup.includes('echo "$tools_dir" >> "$GITHUB_PATH"'))
})

await test('counts workflow native output and groups repeated skip reasons across suites', async () => {
  const { summarize } = await summary()
  const { text, ok } = summarize([
    { id: 'validation', outcome: 'success', log: 'ok    check\nVALIDATE: PASS\n' },
    { id: 'workflow', outcome: 'success', log: [
      '  skip test (variant) (Linux required (D22))',
      '  ﹣ native test (0.2ms) # Linux required (D22)',
      native({ reporter: 'ℹ', passed: 2, failed: 0, cancelled: 0, skipped: 1, todo: 0 }),
      'ℹ duration_ms 4.2', 'TEST-WORKFLOW: 8 passed, 0 failed, 1 skipped'
    ].join('\n') },
    { id: 'autobuild', outcome: 'success', log: [
      '    ok 1 - nested test # SKIP Linux required (D22)', 'ok 2 - bare # SKIP',
      'not ok 3 - future test # TODO pending',
      native({ reporter: '#', passed: 5, failed: 0, cancelled: 0, skipped: 2, todo: 1 })
    ].join('\n') }
  ])
  assert.equal(ok, true)
  assert.match(text, /\| All suites \| 16 \| 16 \| 0 \| 4 \|/)
  assert.match(text, /3 × Linux required \(D22\)/)
  assert.match(text, /1 × No reason supplied by the test/)
  assert.match(text, /1 marked TODO by the Node runner/)
})

await test('prints zero skips and keeps failures visible even when another suite never runs', async () => {
  const { summarize } = await summary()
  const { text, ok } = summarize([
    { id: 'validation', outcome: 'failure', log: 'ok    passed\nFAIL  missing tool\nVALIDATE: FAIL\n' },
    { id: 'workflow', outcome: 'success', log: 'TEST-WORKFLOW: 3 passed, 0 failed\n' },
    { id: 'autobuild', outcome: 'skipped', log: '' }
  ])
  assert.equal(ok, false)
  assert.match(text, /\| Validation \| 2 \| 1 \| 1 \| 0 \| failure \|/)
  assert.match(text, /\| Workflow \| 3 \| 3 \| 0 \| 0 \| success \|/)
  assert.match(text, /\| Autobuild \| — \| — \| — \| — \| skipped \|/)
  assert.match(text, /Skip reasons\n\nNone\./)
})

await test('ambiguous skip text is reported without changing the suite outcome', async () => {
  const { summarize } = await summary()
  const clearReason = '/private/tmp/build) strips setgid'
  const cases = [
    [`  skip journal directory (${clearReason})`, clearReason],
    ['  skip journal directory (requires thing (unclosed)', null],
    ['  skip journal directory (reason continues on another line', null]
  ]
  for (const [line, reason] of cases) {
    const log = [line, 'TEST-WORKFLOW: 1 passed, 0 failed, 1 skipped'].join('\n')
    const { text, ok } = summarize([{ id: 'workflow', outcome: 'success', log }])
    assert.ok(ok, text)
    assert.ok(text.includes(`- 1 × ${reason ?? line.trim()}`), text)
  }
})

await test('a missing skip reason is visible beside the runner total without failing the suite', async () => {
  const { summarize } = await summary()
  const log = 'TEST-WORKFLOW: 1 passed, 0 failed, 2 skipped'
  const { text, ok } = summarize([{ id: 'workflow', outcome: 'success', log }])
  assert.equal(ok, true)
  assert.match(text, /2 skips.*0 reasons/)
})

await test('fails the summary for missing totals or inconsistent success', async () => {
  const { summarize } = await summary()
  for (const [log, diagnostic] of [
    ['', /Workflow.*missing suite totals/],
    ['TEST-WORKFLOW: 0 passed, 1 failed', /success with failures/],
    ['TEST-WORKFLOW: 0 passed, 0 failed', /no checks ran/]
  ]) {
    const { text, ok } = summarize([{ id: 'workflow', outcome: 'success', log }])
    assert.equal(ok, false)
    assert.match(text, diagnostic)
  }
  const cancelled = ['not ok 1 - autobuild failure', 'not ok 2 - outstanding # TODO later',
    native({ reporter: '#', passed: 0, failed: 1, cancelled: 2, skipped: 0, todo: 1 })].join('\n')
  const { text, ok } = summarize([{ id: 'autobuild', outcome: 'failure', log: cancelled }])
  assert.equal(ok, false)
  assert.match(text, /\| Autobuild \| 3 \| 0 \| 3 \| 0 \| failure \|/)
  assert.match(text, /\*\*Autobuild\*\* autobuild failure/)
  assert.doesNotMatch(text, /outstanding/)
})

await test('publishes the readable suites when a log read fails', () => {
  const cli = new URL('../scripts/ci-macos-summary.mjs', import.meta.url)
  const directory = mkdtempSync(join(tmpdir(), 'mac-summary-'))
  try {
    const workflowLog = join(directory, 'mac-workflow.log')
    const destination = join(directory, 'summary.md')
    writeFileSync(join(directory, 'mac-validation.log'), 'ok    check\nVALIDATE: PASS\n')
    writeFileSync(workflowLog, 'TEST-WORKFLOW: 3 passed, 0 failed\n')
    writeFileSync(join(directory, 'mac-autobuild.log'), [
      'ok 1 - ordinary check', 'ok 2 - platform check # SKIP Linux required',
      native({ reporter: '#', passed: 1, failed: 0, cancelled: 0, skipped: 1, todo: 0 })
    ].join('\n'))
    const run = (target, args = []) => {
      const result = spawnSync(process.execPath, [
        ...args, fileURLToPath(cli), directory, target, 'success', 'success', 'success'
      ], { encoding: 'utf8', timeout: 5000 })
      assert.ifError(result.error)
      assert.equal(result.signal, null)
      return result
    }
    assert.equal(run(destination).status, 0)
    assert.match(readFileSync(destination, 'utf8'), /\| Workflow \| 3 \| 3 \| 0 \| 0 \| success \|/)
    const legacy = join(directory, 'legacy.md')
    const legacyHook = `import { registerHooks } from 'node:module'
      registerHooks({ load(url, context, nextLoad) {
        const loaded = nextLoad(url, context)
        if (url !== ${JSON.stringify(cli.href)}) return loaded
        return { ...loaded, source: 'delete import.meta.main;\\n' + Buffer.from(loaded.source).toString('utf8') }
      } })`
    const legacyArgs = 'main' in import.meta
      ? ['--import', 'data:text/javascript,' + encodeURIComponent(legacyHook)] : []
    assert.equal(run(legacy, legacyArgs).status, 0)
    assert.equal(readFileSync(legacy, 'utf8'), readFileSync(destination, 'utf8'))
    writeFileSync(destination, '')
    const receipt = join(directory, 'read-error.txt')
    const hook = `import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const read = fs.readFileSync
      fs.readFileSync = (file, ...args) => {
        if (file === ${JSON.stringify(workflowLog)}) {
          fs.writeFileSync(${JSON.stringify(receipt)}, 'EIO')
          throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
        }
        return read(file, ...args)
      }
      syncBuiltinESMExports()`
    const result = run(destination, ['--import', 'data:text/javascript,' + encodeURIComponent(hook)])
    assert.equal(readFileSync(receipt, 'utf8'), 'EIO')
    assert.equal(result.status, 1, result.stderr)
    const report = readFileSync(destination, 'utf8')
    assert.match(report, /\| Validation \| 1 \| 1 \| 0 \| 0 \| success \|/)
    assert.match(report, /\| Workflow \| — \| — \| — \| — \| success \(log unavailable\) \|/)
    assert.match(report, /\| Autobuild \| 1 \| 1 \| 0 \| 1 \| success \|/)
    assert.match(report, /1 × Linux required/)
    assert.match(report, /Workflow.*EIO/)
    const writeError = run(directory)
    assert.equal(writeError.status, 1)
    assert.match(writeError.stdout, /\| Workflow \| 3 \| 3 \| 0 \| 0 \| success \|/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

await test('counts one native workflow failure once even when the pool records a fallback', async () => {
  const { summarize } = await summary()
  const output = [
    '✖ native workflow test (0.2ms)',
    native({ reporter: 'ℹ', passed: 0, failed: 1, cancelled: 0, skipped: 0, todo: 0 }),
    'ℹ duration_ms 4.2', '', '✖ failing tests:', '',
    'test at tests/native.test.mjs:1:1', '✖ native workflow test (0.2ms)', '  Error: fixture', ''
  ].join('\n')
  const file = settle({ countsText: '{"pass":0,"fail":0,"skipped":0}', code: 1, signal: null,
    output, label: 'tests/native.test.mjs' })
  const log = `${file.text}TEST-WORKFLOW: 1 passed, ${file.fail} failed\n`
  const { text, ok } = summarize([{ id: 'workflow', outcome: 'failure', log }])
  assert.equal(ok, false)
  assert.match(text, /\| Workflow \| 2 \| 1 \| 1 \| 0 \| failure \|/)
  assert.match(text, /\| All suites \| 2 \| 1 \| 1 \| 0 \|/)
  assert.match(text, /### Failures[\s\S]*native workflow test/)
  assert.equal(text.match(/native workflow test/g).length, 1)
})

await test('lists crashes and stays red when native and fallback failures are ambiguous', async () => {
  const { summarize } = await summary()
  const log = [
    '  FAIL mixed harness test',
    '  ✖ native [failure] (1.2ms)',
    native({ reporter: 'ℹ', passed: 0, failed: 1, cancelled: 0, skipped: 0, todo: 0 }),
    '  FAIL tests/silent.test.mjs exited 1 after its tests passed',
    '  FAIL tests/crash.test.mjs reported no test counts (exit SIGABRT)',
    'TEST-WORKFLOW: 1 passed, 3 failed'
  ].join('\n')
  const { text, ok } = summarize([{ id: 'workflow', outcome: 'failure', log }])
  assert.equal(ok, false)
  assert.match(text, /\| Workflow \| 4 \| 1 \| 3 \| 0 \| failure \|/)
  assert.ok(text.includes('native \\[failure\\]'))
  assert.match(text, /tests\/crash\.test\.mjs reported no test counts/)
  assert.match(text, /tests\/silent\.test\.mjs exited 1/)
  const crash = summarize([{ id: 'workflow', outcome: 'failure',
    log: '  FAIL tests/crash.test.mjs reported no test counts (exit SIGABRT)' }])
  assert.match(crash.text, /### Failures[\s\S]*tests\/crash\.test\.mjs/)
})

await test('lists workflow pool failures after a partial output line', async () => {
  const { summarize } = await summary()
  const counts = '{"pass":1,"fail":0,"skipped":0}'
  const files = [
    { label: 'tests/exit.test.mjs', code: 4, signal: null, countsText: counts, output: 'progress\r' },
    { label: 'tests/crash.test.mjs', code: null, signal: 'SIGABRT', countsText: '' },
    { label: 'tests/timeout.test.mjs', code: null, signal: 'SIGTERM', countsText: '', timedOutMs: 500 }
  ].map(file => settle({ output: 'partial output', ...file }))
  const log = files.map(file => file.text).join('') +
    'TEST-WORKFLOW: 1 passed, 3 failed\n'
  const { text, ok } = summarize([{ id: 'workflow', outcome: 'failure', log }])
  assert.equal(ok, false)
  assert.match(text, /\| Workflow \| 4 \| 1 \| 3 \| 0 \| failure \|/)
  assert.match(text, /tests\/exit\.test\.mjs exited 4/)
  assert.match(text, /tests\/crash\.test\.mjs reported no test counts \(exit SIGABRT\)/)
  assert.match(text, /tests\/timeout\.test\.mjs still running after 500 ms/)
  assert.doesNotMatch(text, /progress|partial output/)
})

await test('ignores a quoted workflow pool diagnostic in passing output', async () => {
  const { summarize } = await summary()
  const log = 'info:  FAIL tests/noise.test.mjs exited 9 after its tests passed\nTEST-WORKFLOW: 1 passed, 0 failed\n'
  const { text, ok } = summarize([{ id: 'workflow', outcome: 'success', log }])
  assert.equal(ok, true)
  assert.match(text, /\| Workflow \| 1 \| 1 \| 0 \| 0 \| success \|/)
  assert.doesNotMatch(text, /### Failures|noise\.test\.mjs/)
})

await test('caps the escaped failure list at 50 entries', async () => {
  const { summarize } = await summary()
  const log = [...Array.from({ length: 52 }, (_, index) => `  FAIL <fixture ${index}>`),
    'TEST-WORKFLOW: 1 passed, 52 failed'].join('\n')
  const { text } = summarize([{ id: 'workflow', outcome: 'failure', log }])
  assert.match(text, /&lt;fixture 49&gt;/)
  assert.doesNotMatch(text, /fixture 50/)
  assert.match(text, /and 2 more/)
})
