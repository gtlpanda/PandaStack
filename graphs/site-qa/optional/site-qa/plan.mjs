const string = value => typeof value === 'string' && value.trim().length > 0
const actions = ['click', 'fill', 'press', 'select', 'reload', 'visible', 'hidden', 'text', 'value']
const checks = ['visible', 'hidden', 'text', 'value']

function requirePlan(ok, message) {
  if (!ok) throw new Error('Invalid QA plan — ' + message)
}

export function validate(plan) {
  requirePlan(plan?.environment === 'disposable', 'requires a disposable test environment')
  const url = new URL(plan.origin)
  requirePlan(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
    && url.origin === plan.origin && url.port, 'use a numeric loopback HTTP origin with port')
  requirePlan(plan.mode === undefined || plan.mode === 'inventory', 'unknown mode')
  requirePlan(Array.isArray(plan.journeys) && plan.journeys.length > 0 && plan.journeys.length <= 100,
    'expected 1–100 journeys')
  const names = new Set()
  for (const journey of plan.journeys) {
    requirePlan(string(journey?.name) && !names.has(journey.name), 'unique journey name required')
    names.add(journey.name)
    requirePlan(string(journey.path) && journey.path.startsWith('/') &&
      new URL(journey.path, url).origin === url.origin, 'off-site or invalid path')
    if (plan.mode === 'inventory') {
      requirePlan(journey.steps === undefined, 'inventory takes no steps')
      continue
    }
    requirePlan(Array.isArray(journey.steps) && journey.steps.length > 0 &&
      journey.steps.length <= 100 && checks.includes(journey.steps.at(-1)?.action),
    'each journey needs 1–100 steps ending in an assertion')
    const seen = new Set()
    for (const step of journey.steps) {
      requirePlan(actions.includes(step?.action), 'unsupported action')
      if (step.action !== 'reload') requirePlan(string(step.selector), 'missing CSS selector')
      if (step.action === 'hidden') requirePlan(seen.has(step.selector), 'check visibility before disappearance')
      if (step.action === 'visible') seen.add(step.selector)
      if (['fill', 'text', 'value', 'press', 'select'].includes(step.action))
        requirePlan(typeof step.value === 'string', 'missing string value')
    }
  }
}

export function summarize(rows) {
  const controls = new Map()
  for (const row of rows) {
    for (const id of row.discovered) if (!controls.has(id)) controls.set(id, false)
    for (const id of row.exercised) if (controls.has(id)) controls.set(id, true)
  }
  const untested = [...controls].filter(([, hit]) => !hit).map(([id]) => id)
  const passed = rows.filter(row => row.status === 'passed' && !row.signals?.length).length
  const status = rows.some(row => row.status === 'failed') ? 'failed'
    : !passed || passed !== rows.length || untested.length || rows.some(row => !row.discovered.length) ? 'partial' : 'plan-passed'
  return { status, passed, total: rows.length, discovered: controls.size,
    exercised: controls.size - untested.length, untested }
}
