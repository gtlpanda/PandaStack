// Serialized into the browser. Do not retain form values or page text.
function inventory(target) {
  function key(el) {
    const parts = []
    while (el && el !== document.documentElement) {
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        parts.unshift('#' + CSS.escape(el.id))
        break
      }
      parts.unshift(el.localName + ':nth-child(' + (1 + [...el.parentElement.children].indexOf(el)) + ')')
      el = el.parentElement
    }
    return innerWidth + 'px ' + location.pathname + ' ' + parts.join(' > ')
  }
  if (target) return key(target)
  return [...document.querySelectorAll('a[href],button,input,textarea,select,summary,[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[tabindex]:not([tabindex="-1"])')]
    .filter(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible')
    .map(key)
}

async function stepOn(page, step) {
  if (step.action === 'reload') {
    await page.reload()
    return
  }
  const item = page.locator('css=' + step.selector)
  if (['visible', 'hidden'].includes(step.action)) {
    await item.waitFor({ state: step.action })
    return
  }
  if (['text', 'value'].includes(step.action)) {
    await item.waitFor({ state: 'visible' })
    await page.waitForFunction(({ selector, action, value }) => {
      const nodes = document.querySelectorAll(selector)
      if (nodes.length !== 1) return false
      const el = nodes[0]
      return (action === 'value' ? el.value : el.innerText.trim()) === value
    }, step)
    return
  }
  const id = await item.evaluate(inventory)
  if (step.action === 'select') await item.selectOption(step.value)
  else if (step.action === 'click') await item.click()
  else await item[step.action](step.value)
  return id
}

// Both run in the browser, on the document or element they are given, and return no content.
function onlyMatch(doc, { selector, origin }) {
  if (doc.location?.origin !== origin) return 'unknown'
  const nodes = doc.querySelectorAll(selector)
  return nodes.length === 1 ? nodes[0] : nodes.length ? 'ambiguous' : 'missing'
}
function whyNot(el, { selector, action, value, visible }) {
  const nodes = el.ownerDocument.querySelectorAll(selector)
  if (nodes.length !== 1 || nodes[0] !== el) return 'unknown'
  if (!visible) return 'hidden'
  return (action === 'value' ? el.value : el.innerText.trim()) === value ? 'unknown' : 'mismatch'
}

const REASONS = ['mismatch', 'missing', 'ambiguous', 'hidden']
const LOOK_MS = 2000

// One look after a text or value check failed, so a lost value can be told from a selector that no longer fits. It never
// retries the check. `doc` is a handle on the document the check ran in: once the page closes or navigates, every use of
// it fails, so another document is never judged. 'unknown' then, and when there is no answer in time or the check holds by now.
async function failureReason(doc, origin, step) {
  if (!doc) return 'unknown'
  const look = async () => {
    const found = await doc.evaluateHandle(onlyMatch, { selector: step.selector, origin }), el = found.asElement()
    return el ? el.evaluate(whyNot, { ...step, visible: await el.isVisible() }) : found.jsonValue()
  }
  let timer
  try {
    const answer = await Promise.race([look(), new Promise(resolve => { timer = setTimeout(resolve, LOOK_MS) })])
    return REASONS.includes(answer) ? answer : 'unknown'
  } catch { return 'unknown' } finally { clearTimeout(timer) }
}

export async function execute(browser, origin, journey, viewport, directory, index, timeout) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false })
  const discovered = new Set(), exercised = new Set(), signals = new Set()
  const row = { name: journey.name, viewport, status: 'blocked', completedSteps: 0 }
  let page = null, checking = null
  try {
    context.setDefaultTimeout(timeout)
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      signals.add('external-request-blocked')
      return route.abort()
    })
    await context.routeWebSocket('**/*', socket => {
      signals.add('websocket-blocked')
      return socket.close()
    })
    page = await context.newPage()
    context.on('page', () => signals.add('extra-page'))
    page.on('pageerror', () => signals.add('page-error'))
    page.on('console', msg => { if (msg.type() === 'error') signals.add('console-error') })
    page.on('response', res => { if (res.status() >= 400) signals.add('http-' + res.status()) })
    page.on('requestfailed', () => signals.add('request-failed'))
    const scan = async () => {
      if (new URL(page.url()).origin !== origin) {
        signals.add('unexpected-origin')
        throw new Error('Unexpected navigation')
      }
      for (const id of await page.evaluate(inventory)) discovered.add(id)
      if (page.frames().length > 1) signals.add('embedded-frame')
    }
    const response = await page.goto(new URL(journey.path, origin).href)
    if (!response?.ok()) throw new Error('Navigation failed')
    if (!journey.steps) await page.waitForTimeout(500)
    await scan()
    row.status = 'failed'
    for (const step of journey.steps ?? []) {
      row.at = step.action
      if (['text', 'value'].includes(step.action)) {
        // Not awaited, so it cannot delay the check. A handle that is not there when the check fails proves nothing.
        const started = checking = { step, doc: null }
        page.evaluateHandle(() => document).then(doc => { started.doc = doc }, () => { /* no handle */ })
      }
      const id = await stepOn(page, step)
      checking = null
      if (id) exercised.add(id)
      row.completedSteps++
      await scan()
    }
    delete row.at
    row.status = !journey.steps ? 'inventory' : signals.size ? 'review' : 'passed'
  } catch {
    // Playwright errors can include page data and typed input. Persist only step metadata.
    if (checking) row.reason = await failureReason(checking.doc, origin, checking.step)
    if (page) {
      const file = 'failure-' + index + '.png'
      try {
        await page.screenshot({ path: directory + '/' + file, timeout: 2000,
          mask: [page.locator('input,textarea,[contenteditable]')] })
        row.screenshot = file
      } catch { signals.add('screenshot-unavailable') }
    }
  } finally {
    await context.close()
  }
  if (row.status === 'passed' && signals.size) row.status = 'review'
  return { ...row, signals: [...signals], discovered: [...discovered], exercised: [...exercised] }
}
