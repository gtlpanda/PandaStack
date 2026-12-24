import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { checkGitParent, checkObserver, checkPolicy, checkResolver, flags, liveCase, preflight, runCases, runChild } from './fixture-live-support.mjs'
const support = new URL('./fixture-live-support.mjs', import.meta.url).href
const caseProgram = `
  import assert from 'node:assert/strict'
  import { registerHooks } from 'node:module'
  import { summary } from ${JSON.stringify(new URL('../../../scripts/workflow-harness.mjs', import.meta.url).href)}
  import { runCases } from ${JSON.stringify(support)}
  await runCases([
    ['controlled fixture pass', t => t.diagnostic('fixture diagnostic')],
    ['controlled fixture assertion', () => assert.equal(1, 2)],
    ['controlled fixture skip', t => { assert.throws(() => t.todo(), /Fixture case cannot be skipped/); t.skip() }]
  ])
  if (process.argv[1]) console.log(JSON.stringify(summary()))
  const stub = 'data:text/javascript,' + encodeURIComponent('export * from ' + JSON.stringify(${JSON.stringify(support)}) +
    '; export const liveCase = (name, diagnostic) => diagnostic("offline " + name)')
  registerHooks({ resolve: (url, ctx, next) => next(url === './fixture-live-support.mjs' ? stub : url, ctx) })
  process.getuid = () => 0; process.env.SITE_QA_FIXTURE_LIVE = '1'
  await import(${JSON.stringify(import.meta.url)})`
function checkLiveOutput(output, pattern) {
  const names = ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  assert.deepEqual([...output.matchAll(pattern)].map(match => match[1]), names)
  assert.deepEqual([...output.matchAll(/^# offline (.+)$/gm)].map(match => match[1]), names)
}
const construction = [
  ['fixture live preflight', async () => {
    assert.deepEqual(flags, ['pidns', 'network', 'loopback', 'timeout'])
    const available = Object.fromEntries(flags.map(flag => [flag, true]))
    const prepared = ['isolation', ...flags, 'resolve']
    for (const [patch, message, expected] of [
      ...[{ platform: 'darwin' }, { uid: 0 }].map(patch => [patch, /non-root Linux/, []]),
      ...['Fixture Git failed', 'Fixture Playwright install does not match the kit lock'].map(message => [{ prepare: () => { throw Error(message) } }, new RegExp(message), prepared]),
      ...['', 'chromium', '/dev/null/chromium', '/', fileURLToPath(import.meta.url)].map(executablePath => [{ prepare: () => ({ executablePath }) }, /Chromium executable/, prepared]),
      ...flags.flatMap((flag, i) => [undefined, false, 1].map(value => {
        const native = { ...available, [flag]: value }; if (value === undefined) delete native[flag]
        return [{ native }, new RegExp(flag), prepared.slice(0, i + 2)]
      })),
      [{}, null, prepared]
    ]) {
      const order = [], { platform = 'linux', uid = 1000, prepare = () => ({ executablePath: process.execPath }), native = available } = patch
      const check = () => preflight(platform, uid, () => { order.push('resolve'); return prepare() },
        () => { order.push('isolation'); return new Proxy(native, { get(target, flag) { order.push(flag); return target[flag] } }) })
      if (message) await assert.rejects(check, message); else assert.equal((await check()).executablePath, process.execPath)
      assert.deepEqual(order, expected)
    }
    checkResolver(); checkGitParent()
  }],
  ['fixture live case accounting', async () => {
    for (const runner of ['test-workflow.mjs', 'workflow-file-runner.mjs']) {
      const entry = fileURLToPath(new URL('../../../scripts/' + runner, import.meta.url))
      const output = runChild(process.execPath, ['--input-type=module', '--eval', caseProgram, '--', entry], { env: {} })
      assert.deepEqual(JSON.parse(output.split('\n').find(line => line.startsWith('{'))), { pass: 1, fail: 2, skipped: 0 })
      assert.match(output, /^# fixture diagnostic$/m)
      assert.deepEqual(output.match(/^  (?:ok  |FAIL) controlled fixture .+$/gm),
        ['  ok   controlled fixture pass', '  FAIL controlled fixture assertion', '  FAIL controlled fixture skip'])
      assert.equal((output.match(/Fixture case cannot be skipped/g) ?? []).length, 1)
      checkLiveOutput(output, /^  ok   fixture (.+)$/gm)
    }
    checkObserver()
    for (const [names, omitted, error] of [[['a', 'b']], [[], null, /Invalid selected/],
      [['a', 'a'], null, /Invalid selected/], [['a', 'b'], 'b', /Incomplete fixture case results/]]) {
      const cases = names.map(name => [name, () => {}])
      const run = () => runCases(cases, async (name, invoke) => { if (name !== omitted) await invoke({}) })
      if (error) await assert.rejects(run, error); else await run()
    }
  }],
  ['fixture live child failure', () => {
    const output = runChild(process.execPath, ['--input-type=module', '--test-reporter=tap', '--eval', caseProgram], { env: {} }, true)
    assert.deepEqual(output.match(/^(?:not )?ok \d+ - controlled fixture .+$/gm),
      ['ok 1 - controlled fixture pass', 'not ok 2 - controlled fixture assertion', 'not ok 3 - controlled fixture skip'])
    assert.match(output, /^# fixture diagnostic$/m)
    assert.match(output, /^not ok \d+ - controlled fixture assertion$[\s\S]*ERR_ASSERTION/m)
    assert.match(output, /^not ok \d+ - controlled fixture skip$[\s\S]*Fixture case cannot be skipped/m)
    assert.doesNotMatch(output, /Incomplete fixture case results|asynchronous activity|# SKIP|# TODO/)
    checkLiveOutput(output, /^ok \d+ - fixture (.+)$/gm)
    checkPolicy()
  }]
]
const live = process.env.SITE_QA_FIXTURE_LIVE
assert.ok(live === undefined || live === '1', 'SITE_QA_FIXTURE_LIVE must be unset or 1')
const selected = live === undefined ? construction : ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  .map(name => ['fixture ' + name, t => liveCase(name, message => t.diagnostic(message))])
if (live === '1') assert.equal(selected.length, 4)
await runCases(selected)
