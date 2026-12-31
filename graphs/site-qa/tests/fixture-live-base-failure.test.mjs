// The live case 'base setup failure' gives the recheck other packages than the first run. Those packages must be there in
// the run, also when it can see only a part of the temporary folder. The real case runs here, with a stand-in for
// Playwright, so that no browser is needed.
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from '../../hunt/tests/isolation.mjs'

// The part of Playwright that the fixture uses. It makes real requests to the fixture's server, through the fixture's own
// route handler. The path is one that belongs to root on every Linux, as the preflight wants; nothing starts it.
const playwright = `
const page = handle => {
  let url, html
  return {
    async goto(target) {
      let response
      await handle({
        request: () => ({ method: () => 'GET', url: () => target }),
        async fetch() {
          const reply = await fetch(target, { redirect: 'manual' }), body = await reply.text()
          return { body, status: () => reply.status, headers: () => Object.fromEntries(reply.headers) }
        },
        async fulfill(options) { response = options.response },
        async abort() {}
      })
      if (!response) throw Error('The request was aborted')
      url = target; html = response.body
      return response
    },
    evaluate: async () => [...html.matchAll(/<a href="([^"]+)"/g)].map(match => new URL(match[1], url).href)
  }
}
export const chromium = {
  executablePath: () => ${JSON.stringify(realpathSync('/bin/sh'))},
  async launch() {
    return {
      async newContext() {
        let handle
        return { async route(_, handler) { handle = handler }, async routeWebSocket() {}, newPage: async () => page(handle), async close() {} }
      },
      async close() {}
    }
  }
}
`

// Runs one live case. In a user namespace, such as a hunt's sandbox, the files of root have the overflow user as their
// owner, and the preflight would refuse them.
const program = (support, name) => `
import fs from 'node:fs'
const overflow = Number(fs.readFileSync('/proc/sys/kernel/overflowuid', 'utf8')), lstat = fs.lstatSync
fs.lstatSync = (...args) => { const info = lstat(...args); if (info?.uid === overflow) info.uid = 0; return info }
const { liveCase } = await import(${JSON.stringify(support)})
await liveCase(${JSON.stringify(name)}, () => {})
`

await test('the live base setup failure reaches both arms of the recheck', { skip: NO_ISOLATION }, () => {
  // A short name: the live suite limits the length of its temporary folder.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'l-')))
  try {
    // The live suite takes Playwright from the kit in its checkout, so it gets a checkout of its own.
    const checkout = join(root, 'checkout'), kit = join(checkout, 'graphs/site-qa/optional/site-qa')
    for (const folder of ['core', 'graphs', 'scripts']) {
      cpSync(join(REPO, folder), join(checkout, folder), { recursive: true, filter: source => basename(source) !== 'node_modules' })
    }
    const pins = JSON.parse(readFileSync(join(kit, 'package-lock.json'), 'utf8')).packages
    for (const [name, source] of [['playwright', playwright], ['playwright-core', '']]) {
      const folder = join(kit, 'node_modules', name)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version: pins['node_modules/' + name].version, main: 'index.mjs' }))
      writeFileSync(join(folder, 'index.mjs'), source)
    }
    for (const args of [['init', '-q'], ['commit', '-q', '--allow-empty', '-m', 'checkout']]) {
      const git = spawnSync('git', ['-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
      assert.equal(git.status, 0, git.stderr)
    }

    const env = { ...process.env, TMPDIR: root }
    delete env.PLAYWRIGHT_BROWSERS_PATH
    const support = pathToFileURL(join(checkout, 'graphs/site-qa/tests/fixture-live-support.mjs')).href
    const live = name => spawnSync(process.execPath, ['--input-type=module', '--eval', program(support, name)], { env, encoding: 'utf8', timeout: 50_000, killSignal: 'SIGKILL' })

    // The stand-in and the sandbox work here, and so does the first run of the case, with the kit's own packages. Neither
    // is what the last assertion is about.
    const control = live('healthy')
    assert.equal(control.status, 0, `the live healthy case does not run here\n${control.stdout}${control.stderr}`)
    const failure = live('base setup failure'), output = failure.stdout + failure.stderr
    assert.equal(failure.error, undefined, `the case did not finish\n${output}`)
    assert.doesNotMatch(output, /Fixture repro failed/, `the run before the recheck does not work here\n${output}`)
    assert.equal(failure.status, 0, `the packages of the base setup failure are missing in the recheck\n${output}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
