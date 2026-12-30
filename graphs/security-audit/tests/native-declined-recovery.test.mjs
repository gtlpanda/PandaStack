// A declined step together with something else that goes wrong or changes in between (a pause, a crash, a damaged file, a tight budget, a run made meanwhile), in whole native audits on the
// fake `codex`: the step stays unsent, the gap stays named, and the run still reaches its report.
import assert from 'node:assert/strict'
import { chmodSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { readJsonFile, readLedger } from './ledger-fixtures.mjs'
import { HISTORY_BLOCK } from './native-declining-answers.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'

const linux = { skip: NO_LINUX_STORES }
const count = (run, label) => run.sent.filter(l => l === label).length
const gapsOf = dir => readJsonFile(dir, 'declined.json').gaps
function endedDeclined(run, dir, gaps) {
  assert.equal(run.code, 5, run.lines.join('\n'))
  assert.deepEqual([meta(dir).run_status, meta(dir).incomplete_reason, gapsOf(dir)], ['incomplete', 'provider_declined', gaps])
  assert.match(reportOf(dir), new RegExp(`### Declined by codex: ${gaps.length} step`))
}

await test('a paused audit that is resumed does not send what a later audit of the same commit saw declined', linux, async () => {
  const f = fakeAudit('dr-later', { interrupt: '^recon-1a$' })
  const paused = await f.run()
  assert.deepEqual([paused.code, paused.sent.length], [3, 4], paused.lines.join('\n'))
  f.answer({ decline: '^synth-recon$' })
  assert.equal(count(await f.run(), 'synth-recon'), 1)
  f.answer({})
  const resumed = await f.resume(paused.dir)
  assert.deepEqual(resumed.sent, [])
  endedDeclined(resumed, paused.dir, ['synthesis'])
})

await test('the same for a run kept elsewhere with --out, which finds the later one in the repository\'s own directory', linux, async () => {
  const f = fakeAudit('dr-out', { interrupt: '^recon-1a$' })
  const paused = await f.run(['--out', join(f.work, 'elsewhere', 'run-1')])
  assert.equal(paused.code, 3, paused.lines.join('\n'))
  f.answer({ decline: '^synth-recon$' })
  await f.run()
  f.answer({})
  const resumed = await f.resume(paused.dir)
  assert.deepEqual(resumed.sent, [])
  endedDeclined(resumed, paused.dir, ['synthesis'])
})

await test('a declined step of a run kept elsewhere is known to a new audit that names the run with --prior, and to no other', linux, async () => {
  const f = fakeAudit('dr-prior', { decline: '^synth-recon$' })
  const elsewhere = await f.run(['--out', join(f.work, 'elsewhere', 'run-1')])
  assert.equal(count(elsewhere, 'synth-recon'), 1)
  const named = await f.run(['--prior', elsewhere.dir])
  assert.deepEqual(named.sent, [])
  endedDeclined(named, named.dir, ['synthesis'])
  const g = fakeAudit('dr-prior-2', { decline: '^synth-recon$', repo: f.repo })
  renameSync(named.dir, `${named.dir}-gone`)
  assert.equal(count(await g.run(), 'synth-recon'), 1, 'the limit SKILL.md states')
})

await test('a later audit that saw a hunter declined: the paused one leaves those units out when it plans its first wave', linux, async () => {
  const f = fakeAudit('dr-units', { interrupt: '^synth-recon$' })
  const paused = await f.run()
  assert.equal(paused.code, 3, paused.lines.join('\n'))
  f.answer({ decline: '^h1-01$' })
  const units = gapsOf((await f.run()).dir)
  assert.ok(units.length > 0)
  f.answer({})
  const resumed = await f.resume(paused.dir)
  assert.ok(resumed.sent.includes('h1-01'), 'the other units are hunted')
  for (const u of readLedger(paused.dir)) if (units.includes(`unit:${u.coverage_id}`)) assert.deepEqual([u.status, u.last_assignment], ['deferred', undefined])
  endedDeclined(resumed, paused.dir, gapsOf(paused.dir))
  assert.deepEqual(gapsOf(paused.dir).sort(), units.sort())
})

await test('a damaged declined.json stops the run without advice to delete it; and with the file gone, the run\'s own gaps come back from its journal', linux, async () => {
  const f = fakeAudit('dr-damaged', { decline: '^recon-1b$', interrupt: '^synth-recon$' })
  const paused = await f.run()
  assert.equal(paused.code, 3, paused.lines.join('\n'))
  f.answer({})
  writeFileSync(join(paused.dir, 'declined.json'), '{')
  const refused = await f.resume(paused.dir)
  assert.deepEqual([refused.code, refused.sent], [1, []])
  assert.match(refused.lines.join('\n'), /declined\.json is not/)
  assert.doesNotMatch(refused.lines.join('\n'), /delete/)
  rmSync(join(paused.dir, 'declined.json'))
  const resumed = await f.resume(paused.dir)
  assert.ok(!resumed.sent.some(l => l.startsWith('recon-')))
  endedDeclined(resumed, paused.dir, ['recon:1b'])
})

await test('every researcher declined after an ordinary failure, of all or of one: the run ends with its report, not on a third refusal', linux, async () => {
  for (const [name, failFirst, sent] of [['all', '^recon-', 8], ['one', '^recon-1a$', 5]]) {
    const run = await fakeAudit(`dr-recon-${name}`, { failFirst, decline: '^recon-' }).run()
    assert.equal(run.sent.length, sent)
    assert.deepEqual([...gapsOf(run.dir)].sort(), ['recon:1a', 'recon:1b', 'recon:1c', 'recon:1d'])
    endedDeclined(run, run.dir, gapsOf(run.dir))
  }
})

await test('a budget that ends the run right after a decline: the budget is the reason, and the declined step is still named', linux, async () => {
  const run = await fakeAudit('dr-budget', { decline: '^recon-1b$', failFirst: '^recon-1c$' }).run(['--budget', '12'])
  assert.deepEqual([run.code, run.sent.length, gapsOf(run.dir)], [5, 4, ['recon:1b']])
  assert.match(meta(run.dir).incomplete_reason, /^budget_/)
  assert.match(reportOf(run.dir), /### Declined by codex: 1 step/)
})

await test('a crash while a declined verdict is being applied: after resume the step is named as declined and is not sent', linux, async () => {
  for (const label of ['v01', 'r02']) {
    const f = fakeAudit(`dr-crash-${label}`, { decline: `^${label}$`, crash: `^${label}$` })
    const crashed = await f.run()
    assert.equal(crashed.code, 1, crashed.lines.join('\n'))
    rmdirSync(join(crashed.dir, HISTORY_BLOCK))
    f.answer({})
    const resumed = await f.resume(crashed.dir)
    assert.equal(count(resumed, label), 0)
    assert.equal(gapsOf(crashed.dir).length, 1)
    endedDeclined(resumed, crashed.dir, gapsOf(crashed.dir))
  }
})

await test('a declined critic when every unit carries an earlier lead: there is nothing to hunt, and the leads still get their verifiers', linux, async () => {
  const f = fakeAudit('dr-carried', { decline: '^c1$', onlyHunted: true })
  assert.equal(count(await f.run(), 'c1'), 1)
  f.answer({ onlyHunted: true })
  const second = await f.run()
  assert.match(second.lines.join('\n'), /seed units=3 planned=3 earlier_runs=1 carried_records=3/)
  assert.deepEqual(second.sent.filter(l => /^[chvr]\d/.test(l)).sort(), ['r01', 'r02', 'r03', 'v01', 'v02', 'v03'])
  endedDeclined(second, second.dir, ['critic'])
  assert.equal(readJsonFile(second.dir, 'findings.json').length, 3)
})

await test('an earlier run directory that cannot be entered is named in the report, and the audit goes on', { skip: NO_LINUX_STORES || (process.getuid?.() === 0 && 'root can enter any directory') }, async () => {
  const f = fakeAudit('dr-locked', { decline: '^synth-recon$' })
  const first = await f.run()
  chmodSync(first.dir, 0)
  try {
    const second = await f.run()
    assert.deepEqual([second.code, second.sent.length], [5, 5], second.lines.join('\n'))
    assert.match(reportOf(second.dir), /### Other runs whose journal could not be read/)
    assert.ok(reportOf(second.dir).includes(first.dir))
  } finally { chmodSync(first.dir, 0o700) }
})
