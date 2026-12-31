// REPORT.md when the provider declined a coverage critic: it never gives that critic the words of an earlier one. No model is called.
import { FINAL_1, FOUND_BY_FINAL, POST_1, POST_2, testCases } from './critic-not-run-cases.mjs'
import { seenElsewhere } from './native-fake-audit.mjs'
import { STEPS } from '../skills/security-audit/declined-steps.mjs'

await testCases({
  'the critic of wave 2 is declined': { rules: { decline: '^c2$' }, reason: 'provider_declined', says: ['The critic of wave 2 gave no result: codex declined it.', POST_1] },
  'the critic of wave 2 is declined after a final-clean critic of wave 1': { rules: { ...FOUND_BY_FINAL, decline: '^c2$' }, reason: 'provider_declined', says: ['The critic of wave 2 gave no result: codex declined it.', FINAL_1] },
  'the final-clean critic of wave 2 is declined after its post-wave critic': { rules: { decline: '^cf2$' }, reason: 'provider_declined', says: ['The final-clean critic gave no result: codex declined it.', POST_2], never: /was not made into work/ },
  'the first critic is declined': { rules: { decline: '^c1$' }, reason: 'provider_declined', says: ['The first coverage critic gave no result: codex declined it.'], never: /The last critic/, gaps: 1 },
  'the critic of wave 2 was seen declined in another audit, so it is not sent': { at: [/^merge-wave: .*wave=2/, dir => seenElsewhere(dir, [STEPS.critic])], reason: 'provider_declined', says: ['The critic of wave 2 did not run: codex declined it.', POST_1] },
})
