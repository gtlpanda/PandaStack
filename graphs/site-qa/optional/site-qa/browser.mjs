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

// Serialized into the browser. Says why a text or value check does not hold now, as one word, and returns no content.
function whyNot({ selector, action, value }) {
  const nodes = document.querySelectorAll(selector)
  if (nodes.length !== 1) return nodes.length ? 'ambiguous' : 'missing'
  const el = nodes[0], box = el.getBoundingClientRect()
  if (!box.width || !box.height || getComputedStyle(el).visibility !== 'visible') return 'hidden'
  return (action === 'value' ? el.value : el.innerText.trim()) === value ? 'unknown' : 'mismatch'
}

const REASONS = ['mismatch', 'missing', 'ambiguous', 'hidden']
const LOOK_MS = 2000

// One look after a text or value check failed, so a lost value can be told from a selector that no longer fits. It never
// retries the check. 'unknown' when the page has left the site, does not answer in time, or meets the check by now.
async function failureReason(page, origin, step) {
  let timer
  try {
    if (new URL(page.url()).origin !== origin) return 'unknown'
    const late = new Promise(resolve => { timer = setTimeout(resolve, LOOK_MS) })
    const answer = await Promise.race([page.evaluate(whyNot, step), late])
    return REASONS.includes(answer) ? answer : 'unknown'
  } catch { return 'unknown' } finally { clearTimeout(timer) }
}

export async function execute(browser, origin, journey, viewport, directory, index, timeout) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false })
  const discovered = new Set(), exercised = new Set(), signals = new Set()
  const row = { name: journey.name, viewport, status: 'blocked', completedSteps: 0 }
  let failing = null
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
    const page = await context.newPage()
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
      failing = step
      const id = await stepOn(page, step)
      failing = null
      if (id) exercised.add(id)
      row.completedSteps++
      await scan()
    }
    delete row.at
    row.status = !journey.steps ? 'inventory' : signals.size ? 'review' : 'passed'
  } catch {
    // Playwright errors can include page data and typed input. Persist only step metadata.
    const page = context.pages()[0]
    if (page) {
      if (['text', 'value'].includes(failing?.action)) row.reason = await failureReason(page, origin, failing)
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
