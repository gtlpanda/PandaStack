import { test } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { emptyLedger, ledgerProblems, mergeFindings, renderReport } from '../../../core/skills/findings/findings.mjs'

const head = 'a'.repeat(40)
const earlierHead = 'b'.repeat(40)
const rootCause = 'The label lookup uses the untrimmed key'
const coverageQuestion = 'Does label lookup handle surrounding whitespace?'

function familyLedger() {
  const cases = [
    ['confirmed', false], ['reproduced', false],
    ['candidate', false], ['contested', false], ['not_reproduced', false],
    ['preexisting', false], ['refuted', false], ['confirmed', true], ['reproduced', true],
  ]
  const candidates = cases.map(([status, stale], index) => {
    const file = `src/labels-${index + 1}.mjs`
    return {
      file_path: file, line_range: [10, 10], bug_category: 'logic',
      severity: index === 1 ? 'HIGH' : 'LOW', confidence: 75, source_agent: 'hunter:logic',
      title: `Label lookup returns no match (${status}${stale ? ', stale' : ''})`,
      description: 'Lookup receives a key with whitespace',
      failure_scenario: { trigger: 'a padded key', path: `${file}:10`, observable: 'the label is missing' },
      expected_behavior: 'the matching label', actual_behavior: 'no match',
      evidence: [{ file, line: 10, quote: 'return labels.get(key)' }],
    }
  })
  const { findings } = mergeFindings([], candidates, head)
  for (const [index, [status, stale]] of cases.entries()) {
    Object.assign(findings[index], { verification_status: status, stale, head: stale ? earlierHead : head })
  }
  const [confirmed, reproduced] = findings
  confirmed.reproduction_artifact = {
    written: true, test_file: 'tests/lookup.test.mjs', verdict: 'ERROR', reason: 'the test did not run',
  }
  confirmed.test_results = [{ arm: 'head', exit: 1, verdict: 'UNTRUSTED LEDGER RUN' }]
  Object.assign(reproduced, {
    confidence: 90, root_cause: rootCause, fix_status: 'verified',
    reproduction_artifact: { written: true, test_file: 'tests/labels.test.mjs', verdict: 'REPRODUCED', reason: 'label missing at head' },
    fix_artifact: { commit: 'c'.repeat(40), branch: 'bughunt/pr-7', attempts: 2 },
  })

  const ledger = {
    ...emptyLedger('pr-7'), target: { head, mergeBase: earlierHead, base: 'main' }, status: 'done', findings,
    coverage: [{ lens: 'logic', status: 'covered', areas: 1, questions: [{ area: 'label lookup', question: coverageQuestion }] }],
  }
  assert.deepEqual(ledgerProblems(ledger), [])
  return ledger
}

function findingBlock(report, id) {
  const block = report.split(/^#{2,3} /m).find(part => part.startsWith(`${id} [`))
  assert.ok(block, `missing block for ${id}`)
  return block
}

await test('each live confirmed or reproduced finding gets one family request in its own block', () => {
  const ledger = familyLedger()
  const report = renderReport(ledger)
  for (const id of ['F1', 'F2']) {
    const bullets = findingBlock(report, id).split('\n').filter(line => line.includes('Fix the family'))
    assert.deepEqual(bullets, [
      `- **Fix the family (${id}):** State the shared invariant or root cause, list the sibling paths checked, and give regression examples with inputs and expected behavior.`,
    ], `family request inside ${id}`)
  }
  assert.equal((report.match(/Fix the family/g) || []).length, 2)
})

await test('excluded findings keep their sections and counts without family guidance', () => {
  const ledger = familyLedger()
  const cases = [
    [ledger, [2, 3, 1, 1, 2]],
    [{ ...ledger, findings: ledger.findings.slice(2) }, [0, 3, 1, 1, 2]],
    [emptyLedger('pr-7'), [0, 0, 0, 0, 0]],
  ]
  const sections = ['Confirmed bugs', 'Unverified findings: not experimentally confirmed',
    'Pre-existing: not introduced by this PR', 'Refuted', 'Stale: from an earlier head, not seen again']
  for (const [input, counts] of cases) {
    const report = renderReport(input)
    const [, confirmed, ...otherSections] = report.split(/^## /m)
    assert.deepEqual([confirmed, ...otherSections].map(section => section.split('\n')[0]), [
      ...sections.map((title, index) => `${title} (${counts[index]})`), 'Coverage',
    ])
    for (const [index, section] of [confirmed, ...otherSections].entries()) {
      if (counts[index] === 0) assert.match(section, /^None\.$/m)
    }
    assert.doesNotMatch(otherSections.join('\n'), /Fix the family/)
    if (counts[0] === 0) assert.doesNotMatch(report, /Fix the family/)
  }
})

await test('family guidance preserves evidence, fix, disposition, root cause, and coverage', () => {
  const ledger = familyLedger()
  const [confirmed, reproduced] = ledger.findings
  const confirmedTest = confirmed.reproduction_artifact.test_file
  const cases = [[earlierHead, confirmedTest, 'WRONG HEAD RUN'], [head, 'tests/other.test.mjs', 'WRONG TEST RUN']]
  for (const [evidenceHead, testFile, sentinel] of cases) {
    const report = renderReport(ledger, {
      F1: { head: evidenceHead, test_file: testFile, runs: [{ arm: 'head', exit: 1, verdict: sentinel }] },
      F2: { head, test_file: reproduced.reproduction_artifact.test_file, runs: [{ arm: 'head', exit: 1, verdict: 'REPRODUCED' }] },
    })
    const staticBlock = findingBlock(report, 'F1')
    assert.match(staticBlock, /\*\*Reproduction:\*\* ERROR:[^\n]+Static evidence only\./)
    assert.match(staticBlock, /\*\*Test runs:\*\* none recorded/)
    assert.doesNotMatch(report, /WRONG HEAD RUN|WRONG TEST RUN|UNTRUSTED LEDGER RUN/)
    const reproducedBlock = findingBlock(report, 'F2')
    assert.match(reproducedBlock, /\*\*Test run:\*\* head: exit 1, REPRODUCED/)
    const fixLine = reproducedBlock.split('\n').find(line => line.startsWith('- **Fix:**')) ?? ''
    assert.match(fixLine, /\*\*Fix:\*\* verified and committed in `cccccccccccc` on `bughunt\/pr-7` \(attempt 2\)/)
    assert.match(fixLine, /the reproduction passes with it and fails without it/, 'verified fix reports both reproduction outcomes')
    assert.match(fixLine, /the suite passes/, 'verified fix reports the suite result')
    assert.match(fixLine, /an independent verifier accepted it/, 'verified fix reports independent acceptance')
    assert.match(fixLine, /until someone merges it there/)
    assert.ok(reproducedBlock.includes(`**Root cause:** ${rootCause}`))
    assert.match(report, /Disposition: \*\*changes requested\*\* \(F2\)/)
    assert.ok(report.includes(`## Coverage\n\n- logic: covered\n  - Only a run can answer (label lookup): ${coverageQuestion}`))
    for (const id of ['F1', 'F2']) assert.ok(findingBlock(report, id).includes(`**Fix the family (${id}):**`))
  }
})

function methodSteps(instructions) {
  return instructions.split(/^## Method$/m)[1].split(/^\d+\. |^## /m).map(step => step.replace(/\s+/g, ' ').trim())
}

await test('the hunter traces same-cause siblings from the current change even without prior hints', () => {
  const hunter = readFileSync(new URL('../agents/hunter.md', import.meta.url), 'utf8')
  const [, lens, currentHead, siblings, disproof] = methodSteps(hunter)
  assert.match(hunter, /one lens/)
  assert.match(hunter, /You never modify anything/)
  assert.match(hunter, /Never run\s+tests, builds, installs, or the code/)
  assert.match(lens, /Read your lens reference file in full/)
  assert.match(lens, /copy its `lens-token:` value into `lens_token`/i)
  assert.match(currentHead, /checked out at the head under review/)
  assert.match(disproof, /freeze the claim, then try to disprove it/)
  assert.match(disproof, /read the callee.*check for a guard upstream.*check the merge-base/)
  assert.match(siblings, /`not_covered`: you did not read it[^.]*\. Use the current diff and code to infer the shared invariant or root cause\. Independently trace sibling callers, entry points, or branches that could fail for the same reason, including when reviewing a fix in a subsequent hunt\. Do this even without a prior hunt report or hints\. Record in `coverage`/,
    'tracing same-cause siblings, including during fix reviews, requires no prior report or hints')
})

await test('the hunter keeps sibling gaps in coverage and submits sibling defects for ordinary validation', () => {
  const hunter = readFileSync(new URL('../agents/hunter.md', import.meta.url), 'utf8')
  const [, , , siblings, , evidence] = methodSteps(hunter)
  assert.match(evidence, /`evidence` quotes code/)
  assert.equal((siblings.match(/\bfindings\b/gi) || []).length, 1, 'the sibling step routes only real defects to findings')
  assert.match(siblings, /Record in `coverage` the `file:line` locations of siblings checked and any gaps\. A coverage gap alone belongs only in `coverage`\. Submit every real sibling defect through `findings` for ordinary candidate validation and blind skepticism, even if the original defect was already validated\./,
    'a validated original defect never exempts a real sibling defect from submission and validation')
  assert.match(siblings, /original defect was already validated\. Apply your assigned lens and require a trigger, path, observable result, and quoted evidence for a defect the change introduced, exposed, or worsened\. Keep the claim fields focused on the concrete defect\.$/,
    'siblings must meet the ordinary defect and evidence bar with no routing exception')
})

await test('the repairer confirms scope before editing same-defect siblings and reports out-of-scope paths', () => {
  const repairer = readFileSync(new URL('../agents/repairer.md', import.meta.url), 'utf8')
  const [, , , , , scope] = methodSteps(repairer)
  assert.match(scope, /^\*\*Look for siblings\.\*\* The same mistake often sits in a sibling path \([^)]+\)\. Inspect sibling paths for the same root cause within the authorized repair scope\. Confirm that scope before editing a sibling\. Fix a sibling only when it has the same defect and the change is within that scope, and say so\./,
    'scope must be confirmed before any sibling edit, even when the cause is shared')
  assert.match(scope, /and say so\. Flag a known out-of-scope sibling by `file:line` in `summary` and leave it untouched\.$/,
    'known out-of-scope siblings are reported by location and left untouched')
})

await test('the repairer retains the worktree, test, and supplied-check rules for sibling repairs', () => {
  const repairer = readFileSync(new URL('../agents/repairer.md', import.meta.url), 'utf8')
  const [, , , , , , check] = methodSteps(repairer)
  const [, worktreeSection] = repairer.split(/^## Where you work$|^## Method$/m)
  const [worktree, , reproduction, existingTests] = worktreeSection.split(/^- /m)
    .map(rule => rule.replace(/\s+/g, ' ').trim())
  assert.match(worktree, /^Only in the fix worktree you are given\. It is a separate checkout, never the user's branch\. Read the code under review there\.$/)
  assert.match(reproduction, /^\*\*Never touch the reproduction test\.\*\* It is added to your change for you when your repair is checked\. Read it from the path you are given\.$/)
  assert.match(existingTests, /^\*\*Never edit or delete an existing test\.\*\* You may add a new test file\. A repair that edits an existing test is rejected\.$/,
    'no sibling exception to the existing-test ban')
  assert.match(repairer, /^- weakening, skipping, or catching an assertion;$/m)
  assert.match(repairer, /^- `\|\| true`;$/m)
  assert.match(repairer, /independent verifier.*rejects these/s)
  assert.match(check, /^\*\*Check once\.\*\* You may run the check command you are given, at most twice\. It runs the reproduction and the suite in a sandbox\. Do not run anything else that writes\.$/,
    'the supplied check retains its run limit and no sibling exception')
})

await test('the draft body fits even when family guidance pushes a previously fitting report over the limit', async () => {
  const { draftBody } = await import('../../../core/skills/findings/findings.mjs')
  const ledger = familyLedger()
  const before = renderReport(ledger).replace(/^- \*\*Fix the family .*?\n/gm, '')
  ledger.findings[1].expected_behavior += 'x'.repeat(65500 - before.length)
  const report = renderReport(ledger)
  assert.ok(report.length > 65536)
  const body = draftBody(report)
  assert.ok(body.length <= 65536)
  assert.match(body, /Disposition:/)
  assert.match(body, /truncated.*report\.md/i)
  assert.equal(draftBody('x'.repeat(65536)), 'x'.repeat(65536))
  assert.ok(draftBody('😀'.repeat(40000)).isWellFormed())
  const skill = readFileSync(new URL('../skills/bughunt/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /mktemp -d .*?draft\.[\s\S]*findings\.mjs" draft-report .*?"\$DRAFT"[\s\S]*push -u origin[\s\S]*--body-file <private draft dir>\/draft-body\.md/)
  assert.doesNotMatch(skill, /\$D\/report\.md/)
})

await test('draft preview and body share one fix report, independent of shared discovery output', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { spawnSync } = await import('node:child_process')
  const dir = mkdtempSync(tmpdir() + '/family-')
  try {
    const ledger = familyLedger()
    mkdirSync(dir + '/draft')
    ledger.runs.push({ mode: 'fix', status: 'done', head })
    const run = () => {
      writeFileSync(dir + '/ledger.json', JSON.stringify(ledger))
      return spawnSync(process.execPath, ['core/skills/findings/findings.mjs', 'draft-report', dir + '/ledger.json',
        dir + '/evidence', dir + '/draft'], { encoding: 'utf8' })
    }
    writeFileSync(dir + '/draft/intake.json', JSON.stringify({ key: ledger.key, target: ledger.target }))
    writeFileSync(dir + '/report.md', 'another hunt')
    ledger.runs[0].mode = 'discover'
    assert.equal(run().status, 1)
    ledger.runs[0].mode = 'fix'
    ledger.target.base = 'other'
    assert.equal(run().status, 1)
    assert.equal(existsSync(dir + '/draft/draft-body.md'), false)
    ledger.target.base = 'main'
    const r = run()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, renderReport(ledger))
    assert.equal(readFileSync(dir + '/draft/report.md', 'utf8'), r.stdout)
    assert.equal(readFileSync(dir + '/draft/draft-body.md', 'utf8'), r.stdout)
    assert.equal(readFileSync(dir + '/report.md', 'utf8'), 'another hunt')
    assert.equal(run().status, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('sibling locations and repair notes stay literal even with inline code and links', () => {
  const ledger = familyLedger()
  const text = 'src/a:3 `` [link](https://example.invalid) <b> https://example.invalid `'
  ledger.coverage[0].questions = [{ area: text, question: text }]
  ledger.coverage[0].locations = [{ area: text, status: 'clean', note: text }]
  ledger.findings[1].fix_artifact.summaries = [{ attempt: 1, text }]
  const report = renderReport(ledger)
  assert.equal(report.split('``` ' + text + ' ```').length - 1, 5)
})
