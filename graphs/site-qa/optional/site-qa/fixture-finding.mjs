import { candidateProblems, emptyLedger, ledgerProblems, mergeFindings, reconcile, transition } from '../../../../core/skills/findings/findings.mjs'
import { isCommitId } from '../../../security-audit/skills/security-audit/audit-run.mjs'
import { validateFixtureSnapshots } from './fixture-evidence.mjs'

const file = 'help.mjs'
const path = '/help'
const line = 1
const expected = 200
const actual = 404
// Every page names an empty icon. Without one, Chromium fetches /favicon.ico around the request policy.
export const headLine = "export default (_request, response) => response.writeHead(404, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel=\"icon\" href=\"data:,\"><p>Not found</p>')"
export const baseLine = "export default (_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel=\"icon\" href=\"data:,\"><p>Help</p>')"

function readyPair(samples, status) {
  return Array.isArray(samples) && samples.length === 2 && [...samples].every(sample =>
    sample?.ready === true && sample.path === path && sample.homeStatus === expected && sample.helpStatus === status)
}

function exactLine(lines, text) {
  if (!Array.isArray(lines) || lines.length !== 1) return false
  const [tuple] = lines
  return Array.isArray(tuple) && tuple.length === 2 && tuple[0] === line && tuple[1] === text
}

function exactChange(diff, head, mergeBase) {
  if (diff?.head !== head || diff?.mergeBase !== mergeBase || !Array.isArray(diff.files)) return false
  const changes = diff.files.filter(entry => entry?.path === file)
  if (changes.length !== 1) return false
  const [change] = changes
  return change.status === 'M' && exactLine(change.addedLines, headLine) && exactLine(change.removedLines, baseLine)
}

export async function confirmFixtureRegression(input, skeptic) {
  const { head, mergeBase, headSamples, baseSamples, sources, diff } = input ?? {}
  if (!isCommitId(head) || !isCommitId(mergeBase) || head.length !== mergeBase.length || head === mergeBase ||
      !readyPair(headSamples, actual) || !readyPair(baseSamples, expected) ||
      sources?.head !== headLine + '\n' || sources.mergeBase !== baseLine + '\n' ||
      !exactChange(diff, head, mergeBase) || typeof skeptic !== 'function') return null

  try {
    const result = await skeptic({ file, line, path, expected, actual, quote: headLine })
    if (!result || typeof result !== 'object' || Array.isArray(result) ||
        result.verdict !== 'confirmed' || result.introduced_by_change !== 'yes') return null
  } catch {
    return null
  }

  const candidate = {
    source_agent: 'site-qa',
    file_path: file,
    line_range: [line, line],
    bug_category: 'regression',
    severity: 'MEDIUM',
    confidence: 100,
    title: 'Fixture help link returns 404',
    description: 'The fixture help handler returns 404 after the change.',
    expected_behavior: 'The help route returns HTTP 200.',
    actual_behavior: 'The help route returns HTTP 404.',
    failure_scenario: {
      trigger: 'Discover the visible help link on the fixture home page.',
      path: 'GET /help reaches help.mjs.',
      observable: 'The response status is 404.'
    },
    evidence: [{ file, line, quote: headLine }]
  }
  if (candidateProblems(candidate).length) return null
  const ledger = emptyLedger('site-qa-fixture')
  ledger.target = { head, mergeBase }
  ledger.findings = mergeFindings(ledger.findings, [candidate], head).findings
  transition(ledger.findings[0], 'verification_status', 'confirmed', 'The blind fixture skeptic agreed.')
  return ledger
}

export function promoteFixtureFinding(ledger, target, snapshots) {
  const { head, mergeBase } = target ?? {}
  try {
    if (ledgerProblems(ledger).length || ledger.findings.length !== 1 ||
        ledger.target?.head !== head || ledger.target?.mergeBase !== mergeBase) throw Error()
  } catch {
    throw Error('Invalid confirmed fixture target')
  }
  const [finding] = ledger.findings
  if (finding.finding_id !== 'F1' || finding.verification_status !== 'confirmed' || finding.head !== head) {
    throw Error('Invalid confirmed fixture finding')
  }
  validateFixtureSnapshots(target, snapshots)
  return reconcile(ledger, { F1: snapshots[1].record }).ledger
}
