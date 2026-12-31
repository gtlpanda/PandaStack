// Whole native audits on the fake `codex` in which a coverage critic, or the minter after it, does not run, and what REPORT.md and the runner's last line must then say: which one, why, what
// the last critic that did run said and of which wave, and the gaps nobody made a unit of. Not a test file: the cases are split over test files so that each stays short.
import assert from 'node:assert/strict'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'
import { gap } from './profile-support.mjs'
import { stopHunting } from '../skills/security-audit/audit-ledger.mjs'
import { recordSpend } from '../skills/security-audit/audit-run.mjs'

export const linux = { skip: NO_LINUX_STORES }
export const TOO_LARGE = 'stage_input_too_large'
export const NO_CLAIM = 'No clean-coverage claim is made.'
// The toy audit has two waves: c1 finds a gap, and c2 and cf2 find none. With these answers the final-clean critic of wave 1 finds it instead, so a second wave follows a final-clean critic.
export const FOUND_BY_FINAL = { replies: { '^h1-': { uncovered: [] }, '^c1$': { missing_units: [], stop: true }, '^cf1$': { missing_units: [gap('src/<late>.js', { starting_paths: ['src/server.js'], selected_companion_blocks: [], excluded_blocks: [] })], stop: false } } }
export const spend = dir => recordSpend(dir, 'earlier-stages', 60 - meta(dir).agents_spent)   // the audit's budget is gone from here on
export const tooLarge = dir => stopHunting(dir, TOO_LARGE)                                     // what a stage's planner does when its input does not fit

export const POST_1 = 'The last critic was the post-wave critic of wave 1: it proposed 1 missing unit and 0 reassignments, and said stop false.'
export const FINAL_1 = 'The last critic was the final-clean critic of wave 1: it proposed 1 missing unit and 0 reassignments, and said stop false.'
export const POST_2 = 'The last critic was the post-wave critic of wave 2: it proposed 0 missing units and 0 reassignments, and said stop true.'
export const NO_UNITS = 'What it asked for was not made into work: '

// cases: { name: { rules, at: [the line after which something happens, what], reason, says, never, gaps, again } }
export async function testCases(cases) {
  for (const [name, { rules = {}, at, reason, says, never, gaps = 0, again = 0 }] of Object.entries(cases)) await test(`${name}: the report says what did not run and why, and gives each critic its own wave and numbers`, linux, async () => {
    let happened = 0
    const run = await fakeAudit('critic-not-run', rules).run([], (line, dir) => { if (at?.[0].test(line) && happened === 0) { happened += 1; at[1](dir) } })
    assert.equal(run.code, 5, run.lines.join('\n'))
    if (at) assert.ok(happened > 0, run.lines.join('\n'))
    assert.equal(meta(run.dir).incomplete_reason, reason)
    const report = reportOf(run.dir), section = report.split('### Final critic')[1]
    for (const s of [...says, NO_CLAIM]) assert.ok(section.includes(s), `missing: ${s}\nin:${section}`)
    if (never) assert.doesNotMatch(section, never)
    assert.doesNotMatch(report.split('## Run')[0], /critic did not run/, 'the Status section claims nothing of a critic that may have run')
    assert.equal(Number(/^Gaps that were reported and not made into units, so nobody looked at them: (\d+)\.$/m.exec(section)?.[1] ?? 0), gaps, section)
    assert.equal(section.split('\n').filter(l => l.startsWith('- gap: ')).length, gaps, section)
    assert.equal(section.split('\n').filter(l => l.startsWith('- unit: ')).length, again, section)
    assert.doesNotMatch(section, /<late>/, 'a gap is quoted as data')
    assert.match(run.lines.at(-1), new RegExp(`^AUDIT: DONE status=incomplete reason=${reason} agents_spent=`))
  })
}
