// Interpret one check on the reported build and the same check on main.
const rows = new Map([
  ['fail/pass', ['FIXED_ON_MAIN', 'The same symptom no longer appears on main.']],
  ['fail/fail', ['PERSISTS', 'The symptom persists on main.']],
  ['pass/pass', ['UNREPRODUCED', 'The symptom was not reproduced on either build.']],
  ['pass/fail', [
    'REGRESSION_ON_MAIN',
    'The check passes on the reported build and fails on main. Triage the main failure separately.'
  ]]
])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const result = (verdict, reason, summary) => ({ verdict, reason, summary: summary + ' Deployment not checked.' })

function readSide(pair, key) {
  try {
    if (pair != null && !isRecord(pair)) return { problem: 'malformed' }
    const side = pair?.[key]
    if (side == null) return { problem: 'missing' }
    if (!isRecord(side)) return { problem: 'malformed' }
    const status = side.status
    if (status === 'pass' || status === 'fail') return { status }
    if (status !== 'invalid') return { problem: 'unknown status' }
    const reason = side.reason
    return { problem: typeof reason === 'string' && reason.trim() ? reason : 'no reason given' }
  } catch {
    return { problem: 'unreadable' }
  }
}

export function pairVerdict(pair) {
  const reported = readSide(pair, 'reported')
  const main = readSide(pair, 'main')
  const reason = [
    reported.problem && 'reported build: ' + reported.problem,
    main.problem && 'main: ' + main.problem
  ].filter(Boolean).join('; ')
  if (reason) return result('INCONCLUSIVE', reason, 'The comparison is inconclusive.')
  const [verdict, summary] = rows.get(reported.status + '/' + main.status)
  return result(verdict, null, summary)
}
