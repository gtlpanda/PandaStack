// A regression audit with the evidence code that production uses: only the browser is a stand-in, so this needs no
// Playwright install. fixture-audit.test.mjs writes the evidence records itself, so it cannot see what evidence.mjs stores.
import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { REPRODUCED_CONFIDENCE } from '../../../core/skills/findings/findings.mjs'
import { NO_ISOLATION } from '../../hunt/tests/isolation.mjs'
import { runFixtureAudit } from '../optional/site-qa/fixture-audit.mjs'

const checkout = fs.realpathSync(new URL('../../../', import.meta.url))
const pins = JSON.parse(fs.readFileSync(new URL('../optional/site-qa/package-lock.json', import.meta.url), 'utf8')).packages
const put = (file, text) => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, text) }

// The part of Playwright that the fixture probe uses, over plain HTTP to the fixture's own loopback server.
const browser = `const close = async () => {}
async function newPage() {
  let url, html
  return {
    async goto(target) {
      const response = await fetch(target, { redirect: 'manual' })
      url = target; html = await response.text()
      return { status: () => response.status }
    },
    evaluate: async () => [...html.matchAll(/<a href="([^"]+)"/g)].map(([, href]) => new URL(href, url).href)
  }
}
const newContext = async () => ({ route: async () => {}, routeWebSocket: async () => {}, newPage, close })
export const chromium = { launch: async () => ({ newContext, close }) }
`

test('a regression audit accepts the evidence that the real reproduction stores, and publishes its ledger', { skip: NO_ISOLATION }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'audit-evidence-'))), previousHome = process.env.HOME
  t.after(() => {
    t.mock.restoreAll(); syncBuiltinESMExports()
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
    fs.rmSync(root, { recursive: true, force: true })
  })
  // The install lies in the home folder, which a run can read whatever else is hidden from it.
  const home = join(root, 'home'), nodeModules = join(home, 'node_modules')
  for (const [name, code] of [['playwright', browser], ['playwright-core', 'export {}\n']]) {
    put(join(nodeModules, name, 'package.json'), JSON.stringify({ name, version: pins['node_modules/' + name].version, type: 'module', main: 'index.js' }))
    put(join(nodeModules, name, 'index.js'), code)
  }
  // Never started, but modules look up the path that a program gets as its first argument.
  const executablePath = join(home, 'chromium')
  put(executablePath, '')
  process.env.HOME = home
  // This checkout can be an export without Git metadata. Only the question where its metadata lies gets a fixed answer.
  const spawnSync = cp.spawnSync, common = join(root, 'common')
  fs.mkdirSync(common)
  t.mock.method(cp, 'spawnSync', (command, args, options) =>
    command === 'git' && args?.[1] === checkout && args.at(-1) === '--git-common-dir'
      ? { status: 0, stdout: common + '\n', stderr: '' } : spawnSync(command, args, options))
  syncBuiltinESMExports()

  let published = 0
  const audit = runFixtureAudit({ mode: 'regression', executablePath, nodeModules, timeoutMs: 25_000,
    inspectPublished() { published++ } })
  const outcome = await audit.then(output => ({ output }), error => ({ error }))
  assert.notEqual(outcome.error?.message, 'Fixture repro result disagrees with evidence',
    'the audit rejects a valid regression: the runs that repro() returns differ from the runs that it stored')
  assert.ifError(outcome.error)
  const [finding] = outcome.output.result.ledger.findings
  assert.deepEqual([published, finding.verification_status, finding.confidence], [1, 'reproduced', REPRODUCED_CONFIDENCE])
})
