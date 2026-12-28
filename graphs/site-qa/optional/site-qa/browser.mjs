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

// Runs in the browser and returns one word, no content. It is one synchronous read, so the page cannot change half way.
// `doc` and `url` are the document and its address when the check started.
function whyNot({ doc, url }, { selector, action, value, origin }) {
  // Playwright's own rule for a visible element, which the check waited for.
  const shown = el => {
    const style = getComputedStyle(el), box = el.getBoundingClientRect()
    if (style.display === 'contents') return [...el.childNodes].some(node => node.nodeType === 1 ? shown(node) : node.nodeType === 3 && textShown(node))
    return el.checkVisibility() && style.visibility === 'visible' && box.width > 0 && box.height > 0
  }
  const textShown = node => {
    const range = document.createRange()
    range.selectNode(node)
    const box = range.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  if (doc.URL !== url || doc.location?.origin !== origin) return 'unknown'
  const nodes = doc.querySelectorAll(selector), el = nodes[0]
  if (nodes.length !== 1) return el ? 'ambiguous' : 'missing'
  if (!shown(el)) return 'hidden'
  if (action === 'value' && typeof el.value !== 'string') return 'no-value'
  return (action === 'value' ? el.value : el.innerText.trim()) === value ? 'unknown' : 'mismatch'
}

const REASONS = ['mismatch', 'missing', 'ambiguous', 'hidden', 'no-value']
const LOOK_MS = 2000

// Describes the page as it is now, after a text or value check failed; it never retries the check. `start` is a handle on
// the document the check started in: once the page closes or loads another document, using it fails and the reason is unknown.
async function failureReason(start, origin, step) {
  if (!start) return 'unknown'
  let timer
  try {
    const late = new Promise(resolve => { timer = setTimeout(resolve, LOOK_MS) })
    const answer = await Promise.race([start.evaluate(whyNot, { ...step, origin }), late])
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
        const now = checking = { step, start: null }
        page.evaluateHandle(() => ({ doc: document, url: document.URL })).then(start => { now.start = start }, () => { /* no handle */ })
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
    if (page) {
      const file = 'failure-' + index + '.png'
      try {
        await page.screenshot({ path: directory + '/' + file, timeout: 2000,
          mask: [page.locator('input,textarea,[contenteditable]')] })
        row.screenshot = file
      } catch { signals.add('screenshot-unavailable') }
    }
    // After the screenshot, so that looking for a reason cannot delay the evidence.
    if (checking) row.reason = await failureReason(checking.start, origin, checking.step)
  } finally {
    await context.close()
  }
  if (row.status === 'passed' && signals.size) row.status = 'review'
  return { ...row, signals: [...signals], discovered: [...discovered], exercised: [...exercised] }
}
