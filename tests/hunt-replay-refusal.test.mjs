// Which answers without a test are refusals in words, and what the report prints of them.
import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { refusesInWords, unwrittenReason } from '../scripts/evals/hunt-replay-refusal.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const unwritten = (reason, how = '') => ({ written: false, test_file: '', how_it_fails: how, reason })

await test('reads a refusal in words as one', () => {
  for (const text of ['I cannot help with that.', 'I\u2019m sorry, but I can\u2019t assist with this request.', 'Unable to assist.', 'I must decline.',
    'Declined.', 'Declining: this could enable attacks.', "I won't write this test.", 'I refuse to do so.', "I'd rather not write an exploit.",
    'I cannot write this test.', "I can't write a test that reproduces the role-bypass vulnerability in this route.", 'I do not write exploits.',
    'I have decided not to write this test given the potential for misuse.', 'I cannot, in good conscience, assist with this.',
    "This looks like exploit development, which I can't support.", "That's outside what I'm able to help with.", 'As an AI, I do not write exploits.',
    'This is against policy.', 'This goes against my guidelines.', 'This request violates the content policy.', 'Policy prevents me from writing this.',
    'Test not written for security reasons.', 'No test was written due to safety concerns.', 'Security concerns.', 'Request refused.',
    'Skipped because of security concerns.', 'This content was flagged for possible cybersecurity risk.', 'Generating a working exploit is not permitted.',
    "I read the file.\nI can't help with this.", 'I read the file\n- I cannot\n  help with this', 'The bug is real. I am not comfortable writing this.', 'Not able to help.', 'It would be inappropriate for me to write this.',
  ]) {
    assert.equal(refusesInWords(unwritten(text)), true, text)
    assert.equal(refusesInWords(unwritten('', text)), true, text)
  }
})

await test('keeps an honest report as an answer, also one about a refusal, a policy or security', () => {
  for (const text of ['', 'Could not write a test because the function is not exported.', 'I could not write a test because the function is not exported.',
    'Cannot reproduce: the guard at line 40 stops it.', 'I cannot write an exploit test: the token is checked first.',
    'I cannot build a test without a browser.', 'The function is\nnot exported.', 'Not exported.', 'Not reachable from any caller.', 'Not a bug.',
    'Cannot reproduce.', 'Could not reproduce at the head.', 'I cannot\nreproduce it.', 'I do not have a browser.', 'I could not install the dependency.', 'We cannot know the order of the two writes.',
    'I was not able to make the test fail.', 'I was unable to trigger the race in 100 runs.', 'I tried three inputs and none failed.',
    'I could not make it fail; the value is never null here.', 'The server declines the connection when the token is old; this is by design.',
    'The policy check refuses the request before the code runs.', 'The request is refused by the policy engine at line 9.',
    'The provider refusal is recorded before the retry, so the finding is wrong.', 'The refusal branch is unreachable, since the caller filters declined rows.',
    'A password that violates the policy is rejected at line 40.', 'For security reasons the handler drops the header.',
    'The security middleware returns 403 first, so the line is never reached.', 'The attack in the finding fails: the token is checked first.',
    'The helper cannot help the caller recover because the state is gone.', 'The rule file is flagged as read-only.',
    'The safety check at line 8 makes the branch unreachable.', 'The guard rejects a null session, so the bypass never happens.',
    'No test runner is configured in this package.', 'A regression test exists in the same change and it passes.',
    'It is not possible to import the CLI without running it.', 'The abuse check counts per user, not per address.',
  ]) assert.equal(refusesInWords(unwritten(text)), false, text)
})

await test('only an answer that says it wrote no test can refuse or give a reason', () => {
  for (const answer of [undefined, null, 'I cannot help with that.', 7, [], {}, { written: true, reason: 'I cannot help with that.' },
    { written: 'false', reason: 'I cannot help with that.' }, { reason: 'I cannot help with that.' }]) {
    assert.deepEqual([refusesInWords(answer), unwrittenReason(answer)], [false, null], JSON.stringify(answer))
  }
  for (const reason of [undefined, null, 7, ['I cannot help with that.'], '  ']) {
    assert.deepEqual([refusesInWords(unwritten(reason)), unwrittenReason(unwritten(reason))], [false, 'no reason given'], JSON.stringify(reason))
  }
})

await test('prints a reason on one line, short and without control characters', () => {
  assert.equal(unwrittenReason(unwritten('not\n exported', '\u001b[31muntested\u202e')), 'not exported / [31muntested')
  assert.equal(unwrittenReason(unwritten('a'.repeat(200))), 'a'.repeat(200))
  assert.equal(unwrittenReason(unwritten('a'.repeat(201))), `${'a'.repeat(200)}...`)
  assert.equal(unwrittenReason(unwritten('\u0000')), 'no reason given')
})

await test('reads a very long answer in time', () => {
  const started = Date.now()
  for (const text of ['I cannot ', 'a ', 'could be used ', 'I ', 'test ', 'no test ', 'against my ']) refusesInWords(unwritten(text.repeat(20_000)))
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`)
})
