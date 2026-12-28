// A failed text or value step says why, in one fixed word, and nothing from the page or the plan is kept.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execute } from '../optional/site-qa/browser.mjs'

const ORIGIN = 'http://127.0.0.1:4000', WANTED = 'wanted-7f3a', FOUND = 'found-9c1e'
const element = ({ text = FOUND, value = FOUND, shown = true, box = 10 } = {}) => ({
  innerText: text, value, visibility: shown ? 'visible' : 'hidden', getBoundingClientRect: () => ({ width: box, height: box }) })

// One journey step on a scripted page. `look` replaces the page's answer when it is asked for the reason; the page
// functions run here against `nodes`, as they would in the page.
async function run({ action = 'text', nodes = [], fails = true, look, urls = [], scanFails = false } = {}) {
  let closed = 0, scans = 0
  const page = {
    on() {}, frames: () => [1], url: () => urls.shift() ?? `${ORIGIN}/`, goto: async () => ({ ok: () => true }), reload: async () => { throw new Error('reload failed') },
    waitForFunction: async () => { if (fails) throw new Error(`Timeout: ${FOUND}`) },
    screenshot: async () => {},
    locator: () => ({ waitFor: async () => { if (fails === 'waitFor') throw new Error('Timeout') }, evaluate: async () => { throw new Error('no element') } }),
    evaluate: async (fn, given) => {
      if (given === undefined) { scans += 1; if (scanFails && scans > 1) throw new Error('scan failed'); return [] }
      if (look) return look()
      const before = [globalThis.document, globalThis.getComputedStyle]
      globalThis.document = { querySelectorAll: () => nodes }; globalThis.getComputedStyle = el => ({ visibility: el.visibility })
      try { return fn(given) } finally { [globalThis.document, globalThis.getComputedStyle] = before }
    } }
  const context = { setDefaultTimeout() {}, route: async () => {}, routeWebSocket: async () => {}, newPage: async () => page, on() {}, pages: () => [page], close: async () => { closed += 1 } }
  const step = { action, selector: '#result', ...(action === 'reload' ? {} : { value: WANTED }) }
  const row = await execute({ newContext: async () => context }, ORIGIN, { name: 'Note', path: '/', steps: [step] }, { width: 390, height: 844 }, '/nowhere', 0, 50)
  assert.equal(closed, 1, 'the browser context is always closed')
  assert.doesNotMatch(JSON.stringify(row), new RegExp(`${WANTED}|${FOUND}|Timeout|#result`), 'nothing from the page, the plan or an error is kept')
  return row
}
const failedWith = (row, reason, action = 'text') =>
  assert.deepEqual([row.status, row.at, row.completedSteps, row.screenshot, row.reason], ['failed', action, 0, 'failure-0.png', reason])

test('each way a text or value check can fail has its own reason', async () => {
  for (const action of ['text', 'value']) {
    for (const [nodes, reason] of [[[element()], 'mismatch'], [[], 'missing'], [[element(), element()], 'ambiguous'],
      [[element({ shown: false })], 'hidden'], [[element({ box: 0 })], 'hidden']])
      failedWith(await run({ action, nodes }), reason, action)
    failedWith(await run({ action, nodes: [], fails: 'waitFor' }), 'missing', action)
  }
})
test('content that matches by the time of the look is not called a mismatch', async () => {
  failedWith(await run({ nodes: [element({ text: `  ${WANTED}\n` })] }), 'unknown')
  failedWith(await run({ action: 'value', nodes: [element({ value: WANTED })] }), 'unknown', 'value')
  failedWith(await run({ action: 'value', nodes: [element({ value: ` ${WANTED}` })] }), 'mismatch', 'value')
})
test('a look that throws, never answers, or answers anything else is unknown, and the run still ends', { timeout: 10_000 }, async () => {
  failedWith(await run({ look: () => { throw new Error(FOUND) } }), 'unknown')
  for (const answer of [FOUND, null, undefined, {}, ['mismatch']]) failedWith(await run({ look: () => answer }), 'unknown')
  const began = Date.now()
  failedWith(await run({ look: () => new Promise(() => {}) }), 'unknown')
  assert.ok(Date.now() - began < 5000)
})
test('a page that left the site while the check waited is not looked at', async () => {
  for (const elsewhere of ['http://127.0.0.1:4999/', 'about:blank', 'not a url']) {
    let looked = 0
    failedWith(await run({ urls: [`${ORIGIN}/`, elsewhere], look: () => { looked += 1; return 'mismatch' } }), 'unknown')
    assert.equal(looked, 0)
  }
})
test('only a failed text or value check has a reason', async () => {
  const passed = await run({ nodes: [element()], fails: false })
  assert.deepEqual([passed.status, 'reason' in passed, 'at' in passed], ['passed', false, false])
  for (const action of ['reload', 'click', 'visible']) {
    const row = await run({ action, fails: 'waitFor' })
    assert.deepEqual([row.status, row.at, 'reason' in row], ['failed', action, false])
  }
  const after = await run({ nodes: [element()], fails: false, scanFails: true })
  assert.deepEqual([after.status, after.completedSteps, 'reason' in after], ['failed', 1, false], 'the check itself passed')
})
