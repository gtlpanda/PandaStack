// A failed text or value step says why, in one fixed word, and nothing from the page or the plan is kept.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execute } from '../optional/site-qa/browser.mjs'

const ORIGIN = 'http://127.0.0.1:4000', WANTED = 'wanted-7f3a', FOUND = 'found-9c1e'
const element = ({ text = FOUND, value = FOUND, shown = true, display = 'block', children = [] } = {}) => ({ nodeType: 1, innerText: text, value,
  style: { display, visibility: 'visible' }, childNodes: children, checkVisibility: () => shown, getBoundingClientRect: () => ({ width: 10, height: 10 }) })

// One journey step on a scripted page. The page functions run here against `nodes`, as they would in the page. `look`
// replaces the page's answer when it is asked for the reason. `during` runs while the check waits and gets the scripted
// tab, whose `gone` makes the handle on its document fail.
async function run({ action = 'text', nodes = [], fails = true, look, during, opened = 'at once', origin = ORIGIN, scanFails = false } = {}) {
  let closed = 0, scans = 0
  const tab = { gone: false, nodes, others: [], did: [] }
  const document = { URL: `${ORIGIN}/edit`, location: { origin }, querySelectorAll: () => tab.nodes }
  const inPage = (fn, ...given) => {
    const before = [globalThis.document, globalThis.getComputedStyle]
    globalThis.document = document; globalThis.getComputedStyle = el => el.style
    try { return fn(...given) } finally { [globalThis.document, globalThis.getComputedStyle] = before }
  }
  const handle = start => ({ evaluate: async (fn, given) => {
    tab.did.push('look')
    if (tab.gone) throw new Error('Execution context was destroyed')
    return look ? look() : inPage(fn, start, given)
  } })
  const page = {
    on() {}, frames: () => [1], url: () => `${ORIGIN}/`, goto: async () => ({ ok: () => true }), reload: async () => { throw new Error('reload failed') },
    evaluateHandle: async fn => { if (opened === 'never') return new Promise(() => {}); if (opened === 'fails') throw new Error('no context'); return handle(inPage(fn)) },
    waitForFunction: async () => { await new Promise(setImmediate); during?.(tab, document); if (fails) throw new Error(`Timeout: ${FOUND}`) },
    screenshot: async () => { await new Promise(setImmediate); tab.did.push('screenshot'); if (tab.gone) throw new Error('closed') },
    locator: () => ({ waitFor: async () => { await new Promise(setImmediate); if (fails === 'waitFor') throw new Error('Timeout') }, evaluate: async () => { throw new Error('no element') } }),
    evaluate: async () => { scans += 1; if (scanFails && scans > 1) throw new Error('scan failed'); return [] } }
  const context = { setDefaultTimeout() {}, route: async () => {}, routeWebSocket: async () => {}, newPage: async () => page, on() {}, pages: () => (tab.gone ? tab.others : [page]), close: async () => { closed += 1 } }
  const step = { action, selector: '#result', ...(action === 'reload' ? {} : { value: WANTED }) }
  const row = await execute({ newContext: async () => context }, ORIGIN, { name: 'Note', path: '/', steps: [step] }, { width: 390, height: 844 }, '/nowhere', 0, 50)
  assert.equal(closed, 1, 'the browser context is always closed')
  assert.doesNotMatch(JSON.stringify(row), new RegExp(`${WANTED}|${FOUND}|Timeout|#result`), 'nothing from the page, the plan or an error is kept')
  if ('reason' in row)
    assert.deepEqual(tab.did, opened === 'at once' ? ['screenshot', 'look'] : ['screenshot'], 'the screenshot first, then one look')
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
test('a wrapper without a box of its own is as visible as what is in it', async () => {
  for (const [children, reason] of [[[element()], 'mismatch'], [[element({ shown: false })], 'hidden'], [[], 'hidden'],
    [[element({ display: 'contents', children: [element()] })], 'mismatch']])
    failedWith(await run({ nodes: [element({ display: 'contents', shown: false, children })] }), reason)
})
test('a value check on an element that has no value says so', async () => {
  for (const value of [undefined, null, 3]) failedWith(await run({ action: 'value', nodes: [Object.assign(element(), { value })] }), 'no-value', 'value')
  failedWith(await run({ action: 'value', nodes: [element({ value: '' })] }), 'mismatch', 'value')
  failedWith(await run({ nodes: [Object.assign(element(), { value: undefined })] }), 'mismatch')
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
test('only the page the check started on is judged: closed, navigated or on another address is unknown', async () => {
  const touched = []
  const other = { evaluateHandle: () => touched.push('asked'), evaluate: () => touched.push('asked'), screenshot: () => touched.push('pictured') }
  const gone = tab => { tab.gone = true; tab.others = [other] }
  for (const nodes of [[], [element()], [element({ shown: false })]]) {
    failedWith(await run({ nodes, during: gone }), 'unknown', 'text', null)
    failedWith(await run({ nodes, during: (_, document) => { document.URL = `${ORIGIN}/list` } }), 'unknown')
    failedWith(await run({ nodes, origin: 'http://127.0.0.1:4999' }), 'unknown')
    for (const opened of ['never', 'fails']) failedWith(await run({ nodes, opened }), 'unknown')
  }
  assert.deepEqual(touched, [], 'another tab is never asked or pictured')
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
