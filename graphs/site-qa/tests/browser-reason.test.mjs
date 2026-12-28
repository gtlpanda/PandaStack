// A failed text or value step says why, in one fixed word, and nothing from the page or the plan is kept.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execute } from '../optional/site-qa/browser.mjs'

const ORIGIN = 'http://127.0.0.1:4000', WANTED = 'wanted-7f3a', FOUND = 'found-9c1e'
const element = ({ text = FOUND, value = FOUND, shown = true } = {}) => ({ innerText: text, value, shown })

// One journey step on a scripted page. The page functions run here against `nodes`, as they would in the page. `look`
// replaces the page's answer when it is asked for the reason. `during` runs while the check waits, `between` between the
// two questions of the look; both get the scripted tab, whose `gone` makes every handle on its document fail.
async function run({ action = 'text', nodes = [], fails = true, look, during, between, opened = 'at once', origin = ORIGIN, scanFails = false } = {}) {
  let closed = 0, scans = 0
  const tab = { gone: false, nodes, others: [], shots: 0 }
  const alive = () => { if (tab.gone) throw new Error('Execution context was destroyed') }
  const document = { location: { origin }, querySelectorAll: () => tab.nodes }
  const handle = {
    evaluateHandle: async (fn, given) => {
      alive()
      const found = look ? await look() : fn(document, given)
      if (!tab.nodes.includes(found)) return { asElement: () => null, jsonValue: async () => found }
      return { asElement: () => ({
        isVisible: async () => { between?.(tab); return !tab.gone && found.shown }, // a lost element reads as not visible
        evaluate: async (judge, asked) => { alive(); return judge(Object.assign(found, { ownerDocument: document }), asked) } }) }
    } }
  const page = {
    on() {}, frames: () => [1], url: () => `${ORIGIN}/`, goto: async () => ({ ok: () => true }), reload: async () => { throw new Error('reload failed') },
    evaluateHandle: async () => { if (opened === 'never') return new Promise(() => {}); if (opened === 'fails') throw new Error('no context'); return handle },
    waitForFunction: async () => { await new Promise(setImmediate); during?.(tab); if (fails) throw new Error(`Timeout: ${FOUND}`) },
    screenshot: async () => { if (tab.gone) throw new Error('closed') },
    locator: () => ({ waitFor: async () => { await new Promise(setImmediate); if (fails === 'waitFor') throw new Error('Timeout') }, evaluate: async () => { throw new Error('no element') } }),
    evaluate: async () => { scans += 1; if (scanFails && scans > 1) throw new Error('scan failed'); return [] } }
  const context = { setDefaultTimeout() {}, route: async () => {}, routeWebSocket: async () => {}, newPage: async () => page, on() {}, pages: () => (tab.gone ? tab.others : [page]), close: async () => { closed += 1 } }
  const step = { action, selector: '#result', ...(action === 'reload' ? {} : { value: WANTED }) }
  const row = await execute({ newContext: async () => context }, ORIGIN, { name: 'Note', path: '/', steps: [step] }, { width: 390, height: 844 }, '/nowhere', 0, 50)
  assert.equal(closed, 1, 'the browser context is always closed')
  assert.doesNotMatch(JSON.stringify(row), new RegExp(`${WANTED}|${FOUND}|Timeout|#result`), 'nothing from the page, the plan or an error is kept')
  return row
}
const failedWith = (row, reason, action = 'text', screenshot = 'failure-0.png') =>
  assert.deepEqual([row.status, row.at, row.completedSteps, row.screenshot ?? null, row.reason], ['failed', action, 0, screenshot, reason])

test('each way a text or value check can fail has its own reason', async () => {
  for (const action of ['text', 'value']) {
    for (const [nodes, reason] of [[[element()], 'mismatch'], [[], 'missing'], [[element(), element()], 'ambiguous'],
      [[element({ shown: false })], 'hidden']])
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
test('only the document the check ran in is judged: a tab that closed or navigated is unknown, whatever other tabs show', async () => {
  const gone = tab => { tab.gone = true; tab.others = [{ evaluateHandle() { assert.fail('another tab was asked') }, screenshot() { assert.fail('another tab was pictured') } }] }
  for (const nodes of [[], [element()], [element({ shown: false })]]) {
    failedWith(await run({ nodes, during: gone }), 'unknown', 'text', null)
    if (nodes.length) failedWith(await run({ nodes, between: gone }), 'unknown', 'text', null)
    for (const opened of ['never', 'fails']) failedWith(await run({ nodes, opened }), 'unknown')
    failedWith(await run({ nodes, origin: 'http://127.0.0.1:4999' }), 'unknown')
  }
})
test('an element that was replaced during the look is unknown', async () => {
  for (const now of [[], [element()], [element(), element()]]) failedWith(await run({ nodes: [element()], between: tab => { tab.nodes = now } }), 'unknown')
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
