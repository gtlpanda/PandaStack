import assert from 'node:assert/strict'
import test from 'node:test'
import { flags, liveCase, preflight, runCases, runChild } from './fixture-live-support.mjs'
const construction = [
  ['fixture live preflight', async () => {
    const available = Object.fromEntries(flags.map(flag => [flag, true]))
    for (const [patch, message, expected] of [
      ...[{ platform: 'darwin' }, { uid: 0 }].map(patch => [patch, /non-root Linux/, []]),
      ...['Fixture Git failed', 'Fixture Playwright install does not match the kit lock'].map(message =>
        [{ prepare: () => { throw Error(message) } }, new RegExp(message), ['resolve']]),
      ...['', 'chromium', '/dev/null/chromium', '/'].map(executablePath => [{ prepare: () => ({ executablePath }) }, /Chromium executable/, ['resolve']]),
      ...flags.map(flag => [{ probe: () => ({ ...available, [flag]: false }) }, new RegExp(flag), ['resolve', 'isolation']]),
      [{}, null, ['resolve', 'isolation']]
    ]) {
      const order = [], { platform = 'linux', uid = 1000, prepare = () => ({ executablePath: process.execPath }), probe = () => available } = patch
      const check = () => preflight(platform, uid, () => { order.push('resolve'); return prepare() },
        () => { order.push('isolation'); return probe() })
      if (message) await assert.rejects(check, message); else assert.equal((await check()).executablePath, process.execPath)
      assert.deepEqual(order, expected)
    }
  }],
  ['fixture live case accounting', async () => {
    for (const [names, omitted, error] of [[['a', 'b']], [[], null, /Invalid selected/],
      [['a', 'a'], null, /Invalid selected/], [['a', 'b'], 'b', /Incomplete fixture case results/]]) {
      const cases = names.map(name => [name, () => {}])
      const run = () => runCases(cases, async (name, invoke) => { if (name !== omitted) await invoke({}) })
      if (error) await assert.rejects(run, error); else await run()
    }
  }],
  ['fixture live child failure', () => {
    const url = new URL('./fixture-live-support.mjs', import.meta.url).href
    const program = `import test from 'node:test'; import assert from 'node:assert/strict'; import { runCases } from ${JSON.stringify(url)};
      await runCases([['controlled fixture assertion', () => assert.equal(1, 2)], ['controlled fixture skip', t => t.skip()]], test)`
    const output = runChild(process.execPath, ['--input-type=module', '--test-reporter=tap', '--eval', program], { env: {} }, true)
    assert.match(output, /^not ok \d+ - controlled fixture assertion$[\s\S]*ERR_ASSERTION/m)
    assert.match(output, /^not ok \d+ - controlled fixture skip$[\s\S]*Fixture case cannot be skipped/m)
    assert.doesNotMatch(output, /Incomplete fixture case results|asynchronous activity|# SKIP/)
  }]
]
const live = process.env.SITE_QA_FIXTURE_LIVE
assert.ok(live === undefined || live === '1', 'SITE_QA_FIXTURE_LIVE must be unset or 1')
const selected = live === undefined ? construction : ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
  .map(name => ['fixture ' + name, t => liveCase(name, message => t.diagnostic(message))])
if (live === '1') assert.equal(selected.length, 4)
await runCases(selected, test)
