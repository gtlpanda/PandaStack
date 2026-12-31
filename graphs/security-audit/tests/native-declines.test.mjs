// native-declines.mjs and declined-steps.mjs: which declines a run knows (its own journal, and earlier runs' at the same commit), who they hold back, and what happens when a journal
// cannot be read or a decline comes together with an ordinary failure.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { init, ledgerCli } from './audit-fixtures.mjs'
import { commitChange, readJsonFile, readLedger } from './ledger-fixtures.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'
import { RESEARCH, newInit, returnedFile, runScript, stage, stageDirOf } from './stage-fixtures.mjs'
import { RECON_IDS } from '../skills/security-audit/audit-facts.mjs'
import { advanceState } from '../skills/security-audit/audit-run.mjs'
import { STEPS, isDeclined, readDeclined } from '../skills/security-audit/declined-steps.mjs'
import { openAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'
import { projectDeclines } from '../skills/security-audit/native-declines.mjs'

const linux = { skip: NO_LINUX_STORES }
const count = (run, label) => run.sent.filter(l => l === label).length
const REFUSED = { outcome: 'failed', code: 'PROVIDER_REFUSAL', usage: null, receipt: null }

// A run whose journal holds these rows: [label, provider, result, invocationId].
async function withRows(rows) {
  const { runDir } = newInit()
  const journal = openAuditJournal({ runDir, invocationLimit: 20 })
  let n = 0
  for (const [label, provider, result, invocationId = 'a'.repeat(64)] of rows) {
    const id = `leaf-${++n}`
    journal.prepare({ id, input: { label, invocationId, selection: { provider, model: 'm', effort: 'high' } } })
    await journal.execute(id, async () => ({ outcome: 'returned', result }))
  }
  return { runDir, journal }
}

await test('only a decline counts, only this provider\'s, and each agent ID names its step', linux, async () => {
  const { runDir, journal } = await withRows([['recon-1a', 'codex', REFUSED], ['recon-1b', 'another', REFUSED], ['recon-1c', 'codex', { ...REFUSED, code: 'TRANSIENT' }], ['synth-recon', 'codex', REFUSED],
    ['cf2', 'codex', REFUSED], ['synth-mintf2', 'codex', REFUSED], ['synth-cons', 'codex', REFUSED]])
  projectDeclines(runDir)   // while the run holds its journal open, as in a real run
  assert.deepEqual(readDeclined(runDir), { version: 1, provider: 'codex', known: ['recon:1a', 'synthesis', 'critic', 'mint', 'consolidate'], gaps: ['recon:1a', 'synthesis', 'critic', 'mint', 'consolidate'], unreadable: [] })
  journal.close()
})

await test('an agent of a stage is what the stage gave it: a hunter every unit, a verifier its candidate, record or replacement; one in no stage is refused, not skipped', linux, async () => {
  const id = 'b'.repeat(64)
  const { runDir, journal } = await withRows([['h1-01', 'codex', REFUSED, id], ['v01', 'codex', REFUSED, id], ['r01', 'codex', REFUSED, id], ['x01', 'codex', REFUSED, id]])
  assert.throws(() => projectDeclines(runDir), /the declined agent h1-01 is in no stage of the run/)
  const stage = join(runDir, 'stages', '01-any')
  mkdirSync(stage, { recursive: true })
  writeFileSync(join(stage, 'native-capture.json'), JSON.stringify({ invocation_id: id }))
  writeFileSync(join(stage, 'input.json'), JSON.stringify({ hunters: [{ agent_id: 'h1-02', units: [{ coverage_id: 'other' }] }, { agent_id: 'h1-01', units: [{ coverage_id: 'one' }, { coverage_id: 'two' }] }],
    candidates: [{ agent_id: 'v01', fingerprint: 'fp' }], items: [{ agent_id: 'r01', fingerprint: 'fp', kind: 'phase5' }, { agent_id: 'x01', fingerprint: 'fp', kind: 'replacement' }] }))
  projectDeclines(runDir)
  assert.deepEqual(readDeclined(runDir).known, ['unit:one', 'unit:two', 'validate:fp', 'verify:fp', 'replacement:fp'])
  journal.close()
})

await test('an escalated reconnaissance is settled only when what is missing was declined: with every area answered, or no decline known, it is refused as before', async () => {
  for (const answered of [RECON_IDS, RECON_IDS.slice(1)]) {
    const { runDir } = newInit()
    const dir = stageDirOf(stage(['plan', runDir]), runDir)
    const ran = await runScript(join(dir, 'run.js'), { 'audit-researcher': RECON_IDS.map((id, i) => (i === 0 ? null : RESEARCH(id))) })
    const escalated = { ...ran.result, status: 'escalate', results: { part: 'facts', facts: answered.map(id => RESEARCH(id)) } }
    assert.match(stage(['apply', runDir, returnedFile(dir, escalated)]).last, /^AUDIT: FAIL recon facts escalated/)
    assert.ok(!existsSync(join(runDir, 'recon-facts.json')))
  }
})

await test('a declined.json that is not what the audit wrote is refused, and a run without one knows no decline', () => {
  const { runDir } = newInit()
  assert.equal(isDeclined(runDir, STEPS.critic), false)
  for (const bad of ['{', 'null', '[]', '{"version":1}', JSON.stringify({ version: 1, provider: 'codex', known: 'critic', gaps: [], unreadable: [] }), JSON.stringify({ version: 1, provider: 'codex', known: [0], gaps: [], unreadable: [] })]) {
    writeFileSync(join(runDir, 'declined.json'), bad)
    assert.throws(() => isDeclined(runDir, STEPS.critic), /declined\.json is not/, bad)
  }
})

await test('another commit is another audit; an earlier journal that cannot be read is named in the report, and the audit goes on', linux, async () => {
  const f = fakeAudit('dn-commit', { decline: '^synth-recon$' })
  const first = await f.run()
  assert.equal(count(first, 'synth-recon'), 1)
  commitChange(f.repo, { 'src/new.js': 'export const added = 1\n' })
  const changed = await f.run()
  assert.deepEqual([changed.sent.length, count(changed, 'synth-recon')], [5, 1], 'the new commit is asked everything')
  writeFileSync(join(changed.dir, 'native-dispatch', 'journal.sqlite'), 'not a database')
  const blind = await f.run()
  assert.equal(blind.code, 5, blind.lines.join('\n'))
  assert.equal(count(blind, 'synth-recon'), 1)
  const report = reportOf(blind.dir)
  assert.match(report, /### Other runs whose journal could not be read/)
  assert.ok(report.includes(changed.dir) && !report.includes(first.dir), 'only the one of this commit')
  writeFileSync(join(first.dir, 'run-metadata.json'), '{}')   // no commit: named by the person, it cannot be ruled out
  const unsure = await f.run(['--prior', first.dir])
  assert.ok(reportOf(unsure.dir).includes(first.dir))
  // A run directory that is gone holds nothing back and is no unreadable journal.
  for (const run of [first, changed, blind, unsure]) renameSync(run.dir, `${run.dir}-gone`)
  const forgotten = await f.run()
  assert.equal(count(forgotten, 'synth-recon'), 1)
  assert.doesNotMatch(reportOf(forgotten.dir), /could not be read/)
})

await test('another provider takes the gap: a Claude audit of the same commit finds the run, knows no decline of its own, and gives the declined units to its first hunters', linux, async () => {
  const f = fakeAudit('dn-other', { decline: '^h1-01$' })
  const first = await f.run()
  const declined = readJsonFile(first.dir, 'declined.json').gaps.map(s => s.slice('unit:'.length))
  assert.ok(declined.length > 0)
  const r = init([f.repo, '--full'])
  assert.ok(r.ok, r.stdout + r.stderr)
  advanceState(r.runDir, 'recon')
  assert.equal(ledgerCli(['seed', r.runDir, join(first.dir, 'recon.json')]).status, 0)
  assert.equal(ledgerCli(['plan-wave', r.runDir]).status, 0)
  assert.equal(readDeclined(r.runDir), null)
  const rankOf = u => Number(/rank (\d+) of/.exec(u.last_assignment)[1])
  const ranks = readLedger(r.runDir).filter(u => u.status === 'in_progress').map(u => [rankOf(u), declined.includes(u.coverage_id)]).sort((a, b) => a[0] - b[0])
  assert.deepEqual(ranks.slice(0, declined.length).map(x => x[1]), declined.map(() => true), JSON.stringify(ranks))
})

await test('a decline beside ordinary failures: the failed ones are asked again, the declined one is not', linux, async () => {
  const areas = await fakeAudit('dn-mixed-areas', { decline: '^recon-1b$', fail: '^recon-1c$' }).run()
  assert.deepEqual([count(areas, 'recon-1b'), count(areas, 'recon-1c')], [1, 3])
  const verifiers = await fakeAudit('dn-mixed-verifiers', { decline: '^v01$', fail: '^v0[234]$' }).run()
  assert.deepEqual([count(verifiers, 'v01'), count(verifiers, 'v02')], [1, 3])
  const checks = await fakeAudit('dn-mixed-checks', { decline: '^r02$', fail: '^r0[134]$' }).run()
  assert.deepEqual([count(checks, 'r02'), count(checks, 'r03')], [1, 3])
})

await test('a decline after an ordinary failure of the same step is settled at once: it is no third refusal in a row, which would stop the run', linux, async () => {
  for (const label of ['synth-recon', 'c1', 'synth-cons']) {
    const run = await fakeAudit(`dn-after-${label}`, { failFirst: `^${label}$`, decline: `^${label}$` }).run()
    assert.deepEqual([run.code, count(run, label)], [5, 2], run.lines.join('\n'))
    assert.match(run.lines.at(-1), /^AUDIT: DONE status=incomplete .* declined=1 /)
  }
})
