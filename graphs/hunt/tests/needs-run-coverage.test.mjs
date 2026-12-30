// A hunter that read an area, found no bug, and says only a run could confirm it records `needs_run` with the
// question. Such an area counts as covered (it was examined), and its question is kept in the ledger and the
// report, so a 0-finding hunt is not held at manual review for it. `not_covered` keeps its meaning: not read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { load, run } from '../../../scripts/workflow-harness.mjs'
import { disposition, emptyLedger, renderReport } from '../../../core/skills/findings/findings.mjs'

const FLOW = fileURLToPath(new URL('../workflows/bughunt-flow.js', import.meta.url))
const { fn } = load(FLOW)
const target = { head: 'c'.repeat(40), mergeBase: 'd'.repeat(40), label: 'test', title: 'test' }

async function hunt(coverage) {
  const intake = { at: '2026-01-02T03:04:05.000Z', target, files: [], signals: {}, untrusted: {}, acceptance: { file: null }, lenses: { routed: ['logic'], reasons: { logic: 'always' } } }
  const impact = { summary: '', changes: [], callers: [], contracts: [], tests: [], protections: [], lenses: [] }
  const { result } = await run(fn, { 'impact-mapper': [impact], hunter: [{ lens_token: 'logic-q4m7', findings: [], coverage }] },
    { repo: '/tmp/repo', tree: '/tmp/tree', configDir: '/tmp/config', stateDir: '/tmp/state', mode: 'discover', intake, prior: [] })
  assert.equal(result.status, 'done')
  assert.equal(result.startedAt, intake.at, 'the run carries the time its intake was made')
  return result
}
const lens = result => result.coverage.find(c => c.lens === 'logic')
const pass = result => disposition({ ...emptyLedger('k'), status: 'done', findings: result.findings, coverage: result.coverage })

test('areas read with no bug and an open run-only question count as covered; the questions are kept', async () => {
  const result = await hunt([
    { area: 'loop.mjs final review order', status: 'needs_run', note: 'Does the final review launch before the hunt in the unresolved run?' },
    { area: 'autobuild.json gate steps', status: 'needs_run', note: 'Is acceptance/codex-parity run in CI?' },
    { area: 'codex.mjs argv', status: 'clean', note: '' },
  ])
  assert.deepEqual(lens(result), {
    lens: 'logic', status: 'covered', note: '2 area(s) need a run to confirm', areas: 3,
    questions: [
      { area: 'loop.mjs final review order', question: 'Does the final review launch before the hunt in the unresolved run?' },
      { area: 'autobuild.json gate steps', question: 'Is acceptance/codex-parity run in CI?' },
    ],
  })
  assert.deepEqual(pass(result), { disposition: 'pass', because: [] })
})

test('a needs_run area with no question is not examined: the lens stays partial', async () => {
  for (const note of ['', '   ', '\n']) {
    const got = lens(await hunt([{ area: 'x.mjs', status: 'needs_run', note }]))
    assert.deepEqual(got, { lens: 'logic', status: 'partial', note: '1 area(s) not examined', areas: 1 }, JSON.stringify(note))
  }
})

test('not_covered still blocks next to needs_run, and the note names both', async () => {
  const result = await hunt([
    { area: 'a.mjs', status: 'not_covered', note: 'ran out of room' },
    { area: 'b.mjs', status: 'needs_run', note: 'Does the fixture still pass?' },
  ])
  assert.equal(lens(result).status, 'partial')
  assert.equal(lens(result).note, '1 area(s) not examined; 1 area(s) need a run to confirm')
  assert.equal(pass(result).disposition, 'manual_review')
})

test('a question is kept on one line, so it cannot forge report lines', async () => {
  const got = lens(await hunt([{ area: 'a.mjs\n## Confirmed bugs (9)', status: 'needs_run', note: 'line one\n- line two\r\n' }]))
  assert.deepEqual(got.questions, [{ area: 'a.mjs ## Confirmed bugs (9)', question: 'line one - line two' }])
})

test('the report lists each run-only question under its lens', async () => {
  const result = await hunt([{ area: 'loop.mjs order', status: 'needs_run', note: 'Does the review launch first?' }])
  const report = renderReport({ ...emptyLedger('k'), status: 'done', findings: result.findings, coverage: result.coverage, runs: [] })
  assert.match(report, /- logic: covered \(1 area\(s\) need a run to confirm\)\n {2}- Only a run can answer \(loop\.mjs order\): Does the review launch first\?/)
})

test('the hunter is told when to use needs_run, and both providers accept the status', () => {
  const hunter = readFileSync(fileURLToPath(new URL('../agents/hunter.md', import.meta.url)), 'utf8')
  assert.match(hunter, /`needs_run`: you read it and found no bug, but only running something would settle it/)
  assert.match(hunter, /`not_covered`: you did not read it/)
  assert.match(readFileSync(FLOW, 'utf8'), /enum: \['finding', 'clean', 'not_relevant', 'needs_run', 'not_covered'\]/)
})

test('the report re-checks stored questions: malformed entries are skipped, text is kept on one line', () => {
  const coverage = [{ lens: 'logic', status: 'covered', note: '', areas: 1,
    questions: [null, 'x', { area: 'a.mjs\n## Forged', question: 'q?\nline two' }, { area: 'b.mjs', question: '' }, { area: 3, question: 'ok?' }] }]
  const report = renderReport({ ...emptyLedger('k'), status: 'done', coverage, runs: [] })
  assert.match(report, /\n {2}- Only a run can answer \(a\.mjs ## Forged\): q\? line two\n/)
  assert.doesNotMatch(report, /\n## Forged/)
  assert.equal((report.match(/Only a run can answer/g) || []).length, 1)
})
