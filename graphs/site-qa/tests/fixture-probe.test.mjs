import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, accessSync, constants } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isolation, wrapIsolation } from '../../hunt/skills/bughunt/evidence.mjs'
import { runIsolatedDiscovery } from '../optional/site-qa/fixture-evidence.mjs'

const live = process.env.SITE_QA_S1B_PROBE === '1'
const kit = new URL('../optional/site-qa/package.json', import.meta.url)
const modes = ['healthy', 'broken', 'empty404', 'html404', 'prefetch', 'redirect', 'late']

async function deadline(ms, operation) {
  let timer
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('expired')), ms)
    })])
  } finally { clearTimeout(timer) }
}

// Executed only in a fresh isolation namespace. Instrument real calls, never substitute responses.
async function observe(mode, moduleUrl, packageUrl, executablePath, deadline) {
  const { probeFixture } = await import(moduleUrl)
  const { createRequire } = await import('node:module')
  const require = createRequire(packageUrl)
  const { createServer } = require('node:http'), { once } = require('node:events')
  const { setTimeout: delay } = require('node:timers/promises')
  const { chromium } = require('playwright')
  const row = { mode, node: process.version, playwright: require('playwright/package.json').version,
    requested: [], routed: [], received: [], fetched: [], aborted: [], expired: false, late: false,
    unhandled: 0, closed: [], failure: null, navigationError: null, finalUrl: null }
  process.on('unhandledRejection', () => row.unhandled++)
  const category = path => ['/', '/help', '/favicon.ico', '/prefetch', '/target'].includes(path) ? path : 'other'
  const home = '<!doctype html>' + (mode === 'prefetch' ? '<link rel="prefetch" href="/prefetch">' : '') +
    '<a href="/help">Help</a>'
  const server = createServer((req, res) => {
    row.received.push(category(req.url))
    if (req.method !== 'GET') return res.writeHead(405).end()
    if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(home)
    if (req.url !== '/help') return res.writeHead(403).end()
    if (mode === 'redirect') return res.writeHead(302, { Location: '/target' }).end()
    if (mode === 'empty404' || mode === 'html404') {
      return res.writeHead(404, { 'Content-Type': 'text/html' })
        .end(mode === 'empty404' ? '' : '<!doctype html><p>Not found</p>')
    }
    res.writeHead(mode === 'broken' ? 404 : 200).end()
  })
  const close = async () => {
    const done = new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
    server.closeAllConnections()
    await done
    row.closed.push('server')
  }
  let origin, lateTask
  const pathOf = request => {
    const url = new URL(request.url())
    return url.origin === origin && !url.search && request.method() === 'GET' ? category(url.pathname) : 'other'
  }
  async function launch(options) {
    row.sandbox = options.chromiumSandbox
    const browser = await chromium.launch(options)
    row.chromium = browser.version()
    return {
      async close() { await browser.close(); row.closed.push('browser') },
      async newContext(settings) {
        const context = await browser.newContext(settings)
        let page
        context.on('request', request => row.requested.push(pathOf(request)))
        return {
          async close() {
            if (page) row.finalUrl = page.url()
            await context.close()
            row.closed.push('context')
          },
          routeWebSocket: (...args) => context.routeWebSocket(...args),
          route: (pattern, handler) => context.route(pattern, route => {
            const path = pathOf(route.request())
            row.routed.push(path)
            return handler({
              request: () => route.request(),
              async fetch(opts) {
                const entry = { path, maxRedirects: opts.maxRedirects, status: 'threw' }
                row.fetched.push(entry)
                const response = await route.fetch(opts)
                entry.status = response.status()
                return response
              },
              fulfill: opts => route.fulfill(opts),
              abort: () => { row.aborted.push(path); return route.abort() }
            })
          }),
          async newPage() {
            page = await context.newPage()
            return {
              evaluate: fn => page.evaluate(fn),
              async goto(url, opts) {
                let response
                try { response = await page.goto(url, opts) }
                catch (error) {
                  row.navigationError = { class: error.constructor.name, name: error.name, message: error.message }
                  throw error
                }
                if (mode === 'prefetch') await delay(500)
                if (mode === 'late') {
                  lateTask = delay(5200).then(() => { row.late = true; throw Error('late rejection') })
                  return lateTask
                }
                return response
              }
            }
          }
        }
      }
    }
  }
  try {
    await deadline(5000, () => {
      server.listen(0, '127.0.0.1')
      return once(server, 'listening')
    })
    origin = 'http://127.0.0.1:' + server.address().port
    row.result = await probeFixture(executablePath, async () => ({
      origin, chromium: { launch }, close,
      async deadline(ms, run) {
        try { return await deadline(ms, run) }
        catch (error) { if (error.message === 'expired') row.expired = true; throw error }
      }
    }))
  } catch (error) {
    row.failure = /^Fixture browser (setup|navigation|policy|cleanup) failed$/.test(error.message) ? error.message : 'other'
  } finally {
    if (server.listening) { row.emergencyClose = true; await close() }
    if (lateTask) { while (!row.late) await delay(25); await delay(50) }
    console.log(JSON.stringify(row))
  }
}

function check(row, mode) {
  assert.equal(row.mode, mode)
  assert.equal(row.playwright, '1.62.1')
  assert.match(row.chromium, /^151\./)
  assert.equal(row.sandbox, true)
  assert.deepEqual(row.closed, ['context', 'browser', 'server'])
  assert.ok(!row.emergencyClose)
  assert.equal(row.unhandled, 0)
  assert.equal(row.expired, mode === 'late')
  assert.equal(row.late, mode === 'late')
  const policy = 'Fixture browser policy failed'
  const prefetched = mode === 'prefetch' && row.routed.includes('/prefetch')
  const paths = mode === 'late' || prefetched ? ['/'] : ['/', '/help']
  assert.deepEqual(row.received, paths)
  assert.deepEqual(row.routed, prefetched ? ['/', '/prefetch'] : paths)
  assert.deepEqual(row.requested, row.routed)
  const status = mode === 'redirect' ? 302 : ['broken', 'empty404', 'html404'].includes(mode) ? 404 : 200
  assert.deepEqual(row.fetched, paths.map(path => ({ path, maxRedirects: 0, status: path === '/' ? 200 : status })))
  assert.deepEqual(row.aborted, prefetched ? ['/prefetch'] : mode === 'redirect' ? ['/help'] : [])
  if (mode === 'late') assert.equal(row.failure, 'Fixture browser navigation failed')
  else if (prefetched || mode === 'redirect') assert.equal(row.failure, policy)
  else {
    assert.equal(row.failure, null)
    assert.deepEqual(row.result, { ready: true, path: '/help', homeStatus: 200, helpStatus: status })
  }
}

test('strict evidence rejects leaks, unexpected traffic, followed redirects and fetch exceptions', () => {
  const ok = { mode: 'redirect', playwright: '1.62.1', chromium: '151.0', sandbox: true,
    requested: ['/', '/help'], routed: ['/', '/help'], received: ['/', '/help'], aborted: ['/help'],
    fetched: [{ path: '/', status: 200, maxRedirects: 0 }, { path: '/help', status: 302, maxRedirects: 0 }],
    closed: ['context', 'browser', 'server'], expired: false, late: false, unhandled: 0, failure: 'Fixture browser policy failed' }
  check(ok, 'redirect')
  for (const [mode, helpStatus] of [['healthy', 200], ['broken', 404], ['empty404', 404], ['html404', 404]]) {
    const direct = { ...ok, mode, aborted: [], failure: null,
      fetched: [ok.fetched[0], { ...ok.fetched[1], status: helpStatus }],
      result: { ready: true, path: '/help', homeStatus: 200, helpStatus } }
    check(direct, mode)
    assert.throws(() => check({ ...direct, failure: 'Fixture browser navigation failed' }, mode))
  }
  const first = { ...ok, received: ['/'], fetched: [ok.fetched[0]] }
  check({ ...first, mode: 'prefetch', requested: ['/', '/prefetch'], routed: ['/', '/prefetch'],
    aborted: ['/prefetch'] }, 'prefetch')
  const late = { ...first, mode: 'late', requested: ['/'], routed: ['/'], aborted: [],
    failure: 'Fixture browser navigation failed', expired: true, late: true }
  check(late, 'late')
  assert.throws(() => check({ ...late, late: false }, 'late'))
  for (const patch of [{ received: [...ok.received, '/target'] }, { routed: ['/', '/favicon.ico'] },
    { unhandled: 1 }, { closed: [] }, { failure: null }, { aborted: [] }, { sandbox: false },
    { fetched: [ok.fetched[0], { ...ok.fetched[1], status: 'threw' }] }]) {
    assert.throws(() => check({ ...ok, ...patch }, 'redirect'))
  }
})

test('deadline rejects first and observes the abandoned rejection', async () => {
  const pending = Promise.withResolvers()
  await assert.rejects(deadline(10, () => pending.promise), /expired/)
  pending.reject(Error('abandoned'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await deadline(5000, () => 42), 42)
})

test('only the probe PR runs the pinned live command after the default check', () => {
  const yaml = readFileSync(new URL('../../../.github/workflows/site-qa-probe.yml', import.meta.url), 'utf8')
  assert.match(yaml, /on:\n  pull_request:\n    paths:\n      - 'graphs\/site-qa\/\*\*'\n      - '\.github\/workflows\/site-qa-probe.yml'/)
  assert.doesNotMatch(yaml, /sudo|--with-deps|pull_request_target/)
  let last = -1
  for (const token of ['permissions: { contents: read }', "github.head_ref == 'probe/site-qa-s1b'",
    'ubuntu-22.04', 'timeout-minutes: 20', 'persist-credentials: false', "node-version: '24.24.0'",
    'env -u SITE_QA_S1B_PROBE node --test', 'ip:iproute2', 'PLAYWRIGHT_BROWSERS_PATH=', 'npm ci --prefix graphs/site-qa/optional/site-qa --ignore-scripts',
    'node graphs/site-qa/optional/site-qa/node_modules/playwright/cli.js install chromium', 'SITE_QA_S1B_PROBE=1 node --test']) {
    const index = yaml.indexOf(token)
    assert.ok(index > last, token)
    last = index
  }
  assert.equal(createRequire(kit)('./package-lock.json').packages['node_modules/playwright'].version, '1.62.1')
})

test('C0 real isolated Playwright observations', { skip: !live, timeout: 180000 }, async () => {
  assert.equal(process.platform, 'linux')
  assert.equal(process.env.GITHUB_ACTIONS, 'true')
  assert.equal(process.env.GITHUB_EVENT_NAME, 'pull_request')
  assert.equal(process.env.GITHUB_HEAD_REF, 'probe/site-qa-s1b')
  assert.deepEqual(isolation(), { pidns: true, network: true, loopback: true, timeout: true })
  const executable = createRequire(kit)('playwright').chromium.executablePath()
  accessSync(executable, constants.X_OK)
  const moduleUrl = new URL('fixture-browser.mjs', kit).href
  const failed = []
  for (const mode of modes) {
    const root = mkdtempSync(join(tmpdir(), 's1b-'))
    try {
      const args = [mode, moduleUrl, kit.href, executable].map(x => JSON.stringify(x)).join(',')
      const source = 'await (' + observe + ')(' + args + ',' + deadline + ')'
      const stdout = await runIsolatedDiscovery({
        argv: [process.execPath, '--unhandled-rejections=strict', '--input-type=module', '-e', source],
        baseEnv: { PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: 'C' }, timeoutMs: 25000
      }, {
        deadline, wrapIsolation,
        async invoke([bin, ...args], { env, timeoutMs }) {
          const { stdout } = await promisify(execFile)(bin, args, { env, timeout: timeoutMs, maxBuffer: 65536 })
          return { ok: true, status: 0, error: null, stdout }
        }
      })
      const row = JSON.parse(stdout)
      row.implicit = Object.fromEntries(['/favicon.ico', '/prefetch'].map(path => [path, {
        requested: row.requested.filter(p => p === path).length, blocked: row.aborted.filter(p => p === path).length,
        received: row.received.filter(p => p === path).length
      }]))
      console.log('S1B_PROBE', JSON.stringify(row))
      check(row, mode)
    } catch (error) {
      failed.push(mode)
      if (error.code === 'ERR_ASSERTION') console.log(mode, 'observation mismatch')
      else console.log(mode, 'isolated invocation or report failed')
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
  assert.deepEqual(failed, [])
})
