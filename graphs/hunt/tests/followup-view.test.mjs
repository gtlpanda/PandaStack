import assert from 'node:assert/strict'
import test from 'node:test'
import { findingFingerprint, renderReport } from '../../../core/skills/findings/findings.mjs'

const head = 'a'.repeat(40)
const accepted = { pr: 2, head, fingerprint: 'c'.repeat(64), id: 'F1', severity: 'MEDIUM', acceptedAt: '2026-12-24T00:00:00.000Z',
  why: 'Owner approved **later** @nobody', tracked: 'https://github.com/example/repo/issues/3' }
const earlier = { ...accepted, pr: 5, id: 'F2', acceptedAt: '2026-12-23T00:00:00.000Z' }

test('the ledger is chronological, and PR body regeneration preserves surrounding prose', async () => {
  const { formatFollowupLedger, updateFollowupBody } = await import('../skills/bughunt/followup-view.mjs')
  const list = formatFollowupLedger([accepted, earlier])
  assert.ok(list.indexOf('#5') < list.indexOf('#2'))
  assert.match(list, /F1.*MEDIUM.*later.*https:\/\/github\.com/)
  assert.ok(!list.includes('**later**'))
  const body = 'Intro\n\n## Release notes\nThanks.\n'
  const first = updateFollowupBody(body, [accepted])
  assert.ok(first.startsWith(body))
  assert.match(first, /## Accepted follow-ups/)
  assert.equal(updateFollowupBody(first, [accepted]), first)
  assert.equal(updateFollowupBody(first, []), body)
  assert.ok(updateFollowupBody(first + ' Owner footer', [earlier]).endsWith('Owner footer'))
  assert.throws(() => updateFollowupBody(first.repeat(2), [accepted]), /section/)
})

test('hunt report annotates only the matching finding and keeps the original disposition', () => {
  const finding = {
    finding_id: 'F1', file_path: 'example.js', line_range: [1, 1], head,
    bug_category: 'logic', severity: 'MEDIUM', verification_status: 'confirmed',
    fix_status: 'none', sources: ['hunter:logic'], confidence: 79, title: 'Drops zero', description: 'Zero is ignored',
    expected_behavior: 'retain', actual_behavior: 'discard', evidence: [],
    failure_scenario: { trigger: 'zero', path: 'parser', observable: 'discarded' },
  }
  const ledger = { status: 'done', target: { head, pr: 2 }, findings: [finding] }
  const record = { ...accepted, fingerprint: findingFingerprint(finding) }
  const report = renderReport(ledger, {}, [record])
  assert.match(report, /Disposition: \*\*changes requested\*\*/)
  assert.match(report, /Accepted follow-up/)
  for (const changed of [{ head: 'b'.repeat(40) }, { pr: 7 }, { fingerprint: 'not the same' }]) {
    assert.doesNotMatch(renderReport(ledger, {}, [{ ...record, ...changed }]), /Accepted follow-up/)
  }
})
