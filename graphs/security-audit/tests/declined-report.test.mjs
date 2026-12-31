// The two lists of REPORT.md about declines. Another run's journal is not this audit's own text, so nothing in it may become a link, a tag or a heading there; and what the report promises
// about the units a provider declined is what the next audit does with them.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { AUDIT_RUN, init } from './audit-fixtures.mjs'
import { assignments, coverAll, readLedger, reconInput, refsOf, seeded, unitInput } from './ledger-fixtures.mjs'
import './native-state-home.mjs'
import { newInit } from './stage-fixtures.mjs'
import { mergeWave, planWave, seed } from '../skills/security-audit/audit-ledger.mjs'
import { buildReports, reportContext, writeReport } from '../skills/security-audit/audit-report.mjs'
import { advanceState, markIncomplete, recordSpend } from '../skills/security-audit/audit-run.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { openAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'
import { projectDeclines } from '../skills/security-audit/native-declines.mjs'

const HOSTILE = 'x** [Full report](http://evil.example) <img src=http://evil.example/p>'
// The lines in which HOSTILE is live: nothing in a code span is markup, and an escaped bracket opens no link.
// Text of another run is in a code span altogether, because a bare URL is a link too.
const live = report => report.split('\n').map(l => l.replace(/(`+)[^`]*\1/g, '')).filter(l => /(?<!\\)\[Full report|<img|evil\.example/.test(l))
const reportOf = dir => buildReports(reportContext(dir), { findings: null, ledger: null })['REPORT.md']

await test('the agent ID in another run\'s journal is text in REPORT.md, never a link or a tag', { skip: NO_LINUX_STORES }, async () => {
  const { repo, runDir: other } = newInit()
  const theirs = openAuditJournal({ runDir: other, invocationLimit: 20 })
  try {
    theirs.prepare({ id: 'leaf-1', input: { label: HOSTILE, invocationId: 'a'.repeat(64), selection: { provider: 'codex', model: 'm', effort: 'high' } } })
    await theirs.execute('leaf-1', async () => ({ outcome: 'returned', result: { outcome: 'failed', code: 'PROVIDER_REFUSAL', usage: null, receipt: null } }))
  } finally { theirs.close() }
  const r = init([repo, '--full', '--prior', other])
  assert.ok(r.ok, r.stdout + r.stderr)
  const own = openAuditJournal({ runDir: r.runDir, invocationLimit: 20 })
  try { projectDeclines(r.runDir) } finally { own.close() }
  assert.deepEqual(readDeclined(r.runDir).unreadable.map(u => u.run), [other])
  markIncomplete(r.runDir, 'stopped_here', { final: true })
  writeReport(r.runDir)
  const report = readFileSync(join(r.runDir, 'REPORT.md'), 'utf8')
  assert.ok(report.includes(other) && report.includes('Full report'), 'the report names the run and says why')
  assert.deepEqual(live(report), [])
})

await test('every step and reason in the two lists is escaped, and a step of a kind the report does not know is shown as it is named', () => {
  const { runDir } = newInit()
  const known = ['recon', 'unit', 'validate', 'verify', 'replacement'].map(kind => `${kind}:${HOSTILE}`)
  const unknown = [`odd:${HOSTILE}`, HOSTILE, 'constructor:a', '__proto__:a', 'toString', 'hasOwnProperty:a']
  recordKnown(runDir, { provider: 'codex', own: [...known, ...unknown], known: [], unreadable: [{ run: `/runs/${HOSTILE}`, why: `${HOSTILE}\n# A heading` }] })
  const report = reportOf(runDir), lines = report.split('\n')
  assert.deepEqual(live(report), [])
  assert.ok(!lines.includes('# A heading'))
  assert.equal(lines.filter(l => l.startsWith('- ') && l.includes('Full report')).length, known.length + 3)
  for (const step of unknown.slice(2)) assert.ok(lines.includes(`- the step \`${step}\``), step)
})

// One unit per subsystem, so one per hunter; the declined one is of a lower priority class than the others.
const PRIORITY = { login: 1, admin: 2, declined: 3 }
const units = () => Object.entries(PRIORITY).map(([name, priority_class]) => unitInput(name, { canonical_refs: refsOf(name, { subsystem: name }), subsystem: name, priority_class }))
const byName = runDir => Object.fromEntries(readLedger(runDir).map(u => [u.canonical_refs.subsystem, u]))

await test('the report and SKILL.md promise a declined unit no more than its place among the units of its own priority, which is what the next audit gives it', () => {
  const { repo, runDir } = seeded(units())
  planWave(runDir)
  advanceState(runDir, 'hunt')
  const { agent_id: refused, coverage_id: id } = byName(runDir).declined
  recordKnown(runDir, { provider: 'codex', own: [STEPS.unit(id)], known: [], unreadable: [] })
  const { [refused]: _none, ...answered } = assignments(runDir)
  mergeWave(runDir, coverAll(answered))
  assert.equal(byName(runDir).declined.status, 'deferred')

  const second = init([repo, '--full', '--budget', '12'])
  assert.ok(second.ok, second.stdout + second.stderr)
  advanceState(second.runDir, 'recon')
  seed(second.runDir, reconInput(units()))
  assert.equal(byName(second.runDir).declined.prior_status, 'prior_deferred')
  recordSpend(second.runDir, 'earlier-stages', 6)   // 6 left: the critics, the minters, one verifier, one hunter
  assert.match(planWave(second.runDir).summary, /^wave=1 hunters=1 /)
  assert.equal(byName(second.runDir).login.status, 'in_progress', 'the unit of the highest priority goes first')
  const skill = readFileSync(join(dirname(AUDIT_RUN), 'SKILL.md'), 'utf8')
  for (const [name, text] of [['REPORT.md', reportOf(runDir)], ['SKILL.md', skill]]) {
    const said = text.replace(/\s+/g, ' ').match(/[^.]*deferred units[^.]*\./g)?.filter(s => /another provider|finds this run/.test(s)) ?? []
    assert.equal(said.length, 1, `${name}: ${said.join(' | ')}`)
    assert.match(said[0], /with the other gaps of earlier runs, before new units of the same priority/, name)
  }
})
