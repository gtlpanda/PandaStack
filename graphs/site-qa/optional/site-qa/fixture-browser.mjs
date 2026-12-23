import { isAbsolute } from 'node:path'
import { markerFor } from '../../../hunt/skills/bughunt/evidence.mjs'

// The standalone test "fixture help status" embeds the loader source verbatim, without closure bindings.
// The loader supplies a trusted fixture and deadline.
export async function probeFixture(executablePath, loadFixture) {
  const timeout = 5000
  const closures = []
  let fixture, observation, failure, policyFailed = false, cleanupFailed = false
  let active = true, stage = 'setup'
  const requireActive = () => {
    if (!active || policyFailed) throw Error()
  }
  async function acquire(open) {
    requireActive()
    const resource = await open()
    if (!active) {
      // An acquisition that finishes after the deadline owns its late close.
      try { await resource.close() } catch {}
      throw Error()
    }
    closures.unshift(() => resource.close())
    return resource
  }
  async function closeNext() {
    const close = closures.shift()
    try { await close() } catch { cleanupFailed = true }
  }

  try {
    if (typeof executablePath !== 'string' || !isAbsolute(executablePath) || executablePath.includes('\0')) throw Error()
    fixture = await loadFixture()
    if (typeof fixture?.close !== 'function') throw Error()
    closures.push(() => fixture.close())
    if (typeof fixture.deadline !== 'function') throw Error()
    const { origin, chromium } = fixture
    // S1a decision 26 forbids editing plan.mjs. Keep this serialized check local with parity tests until S1b.
    const url = new URL(origin)
    if (typeof origin !== 'string' || url.origin !== origin || url.protocol !== 'http:' ||
        !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port) throw Error()
    const home = origin + '/', help = origin + '/help'

    await fixture.deadline(timeout, async () => {
      const browser = await acquire(() => chromium.launch({ executablePath, chromiumSandbox: true }))
      const context = await acquire(() => browser.newContext({ serviceWorkers: 'block', acceptDownloads: false }))
      requireActive()
      await context.route('**/*', async route => {
        try {
          requireActive()
          const request = route.request(), destination = request.url()
          if (request.method() !== 'GET' || (destination !== home && destination !== help)) throw Error()
          const response = await route.fetch({ maxRedirects: 0, timeout })
          const status = response.status()
          if (status >= 300 && status < 400 || Object.entries(response.headers()).some(([key, value]) =>
            key.toLowerCase() === 'content-disposition' && /^\s*attachment(?:\s*;|\s*$)/i.test(value))) throw Error()
          requireActive()
          await route.fulfill({ response })
        } catch {
          policyFailed = true
          try { await route.abort() } catch {}
        }
      })
      requireActive()
      await context.routeWebSocket('**/*', async socket => {
        policyFailed = true
        try { await socket.close() } catch {}
      })
      requireActive()
      const page = await context.newPage()
      requireActive()
      stage = 'navigation'
      const goto = target => page.goto(target, { waitUntil: 'load', timeout })
      const homeStatus = (await goto(home))?.status()
      requireActive()
      if (homeStatus !== 200) throw Error()
      const anchors = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
        .filter(anchor => anchor.getClientRects().length && getComputedStyle(anchor).visibility === 'visible')
        .map(anchor => anchor.href))
      requireActive()
      const local = anchors.filter(href => URL.parse(href)?.origin === origin)
      if (local.length !== 1 || local[0] !== help) throw Error()
      const helpStatus = (await goto(help))?.status()
      requireActive()
      if (helpStatus !== 200 && helpStatus !== 404) throw Error()
      observation = { ready: true, path: '/help', homeStatus, helpStatus }
    })
  } catch {
    failure = stage
  } finally {
    active = false
    if (closures.length) {
      try {
        await fixture.deadline(timeout, async () => {
          while (closures.length) await closeNext()
        })
      } catch {
        cleanupFailed = true
        // The pending close has already been removed. Attempt each remaining close once.
        while (closures.length) void closeNext()
      }
    }
  }
  if (cleanupFailed) throw Error('Fixture browser cleanup failed')
  if (policyFailed) throw Error('Fixture browser policy failed')
  if (failure || !observation) throw Error('Fixture browser ' + (failure ?? stage) + ' failed')
  return observation
}

export function renderFixtureTest(executablePath, loadFixture) {
  return `import test from 'node:test'
import { isAbsolute } from 'node:path'

${probeFixture.toString()}

const loadFixture = (${loadFixture.toString()})
test('fixture help status', async () => {
  const observation = await probeFixture(${JSON.stringify(executablePath)}, loadFixture)
  if (observation.helpStatus === 404) throw Error(${JSON.stringify(markerFor('F1'))})
})
`
}
