// Ctrl-C while the last agent stage runs: that stage ends the run, and the command stops before the reports are written. `resume` writes them, with no agent. The journal of a run that
// has ended takes no more work, so this must not need it. Whole native audits on the fake `codex`; no model is called.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'
import { openAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'

const linux = { skip: NO_LINUX_STORES }
async function interrupted(name, rules, status) {
  const f = fakeAudit(name, { ...rules, interrupt: '^r04$' })   // one of the last stage's verifiers: a second signal would abort it
  const paused = await f.run()
  assert.equal(paused.code, 3, paused.lines.join('\n'))
  assert.match(paused.lines.at(-1), /^AUDIT: PAUSED interrupted between stages; resume with: /)
  assert.deepEqual([meta(paused.dir).run_status, existsSync(join(paused.dir, 'REPORT.md'))], [status, false], 'the run has ended, its reports are missing')
  f.answer({})
  return { f, dir: paused.dir }
}

await test('interrupted in the last stage of a complete run: resume writes the reports, asks no agent and exits 0; and again after that', linux, async () => {
  const { f, dir } = await interrupted('ir-complete', {}, 'complete')
  for (let i = 0; i < 2; i++) {
    const resumed = await f.resume(dir)
    assert.deepEqual([resumed.code, resumed.sent], [0, []], resumed.lines.join('\n'))
    assert.match(resumed.lines.at(-1), /^AUDIT: DONE status=complete .*REPORT\.md/)
    assert.match(reportOf(dir), /The run is \*\*complete\*\*/)
  }
})

await test('the same for a run that ends incomplete: exit 5, and the report says why', linux, async () => {
  const { f, dir } = await interrupted('ir-incomplete', { decline: '^v01$' }, 'incomplete')
  const resumed = await f.resume(dir)
  assert.deepEqual([resumed.code, resumed.sent], [5, []], resumed.lines.join('\n'))
  assert.match(reportOf(dir), /INCOMPLETE\*\* \(`provider_declined`\)/)
})

await test('a report that cannot be written is a failure, not a finished run; the next resume writes it', linux, async () => {
  const { f, dir } = await interrupted('ir-blocked', {}, 'complete')
  mkdirSync(join(dir, 'REPORT.md'))
  const blocked = await f.resume(dir)
  assert.equal(blocked.code, 1)
  assert.match(blocked.lines.at(-1), /^AUDIT: FAIL the report helper refused; run /)
  rmdirSync(join(dir, 'REPORT.md'))
  assert.equal((await f.resume(dir)).code, 0)
})

await test('a run whose next step is the report but that has not ended goes through its journal: while another process holds the run, no report is written', linux, async () => {
  const f = fakeAudit('ir-held', { decline: '^synth-recon$', interrupt: '^synth-recon$' })
  const { code, dir } = await f.run()
  assert.deepEqual([code, meta(dir).run_status, existsSync(join(dir, 'REPORT.md'))], [3, 'in_progress', false])
  const other = openAuditJournal({ runDir: dir, invocationLimit: 60 })
  try {
    const held = await f.resume(dir)
    assert.equal(held.code, 1)
    assert.match(held.lines.at(-1), /OWNER_BUSY/)
    assert.equal(existsSync(join(dir, 'REPORT.md')), false)
  } finally { other.close() }
  const resumed = await f.resume(dir)
  assert.deepEqual([resumed.code, resumed.sent], [5, []], resumed.lines.join('\n'))
  assert.match(reportOf(dir), /INCOMPLETE\*\* \(`provider_declined`\)/)
})
