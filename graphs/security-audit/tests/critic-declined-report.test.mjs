// REPORT.md when the provider declined a coverage critic: it never gives that critic the words of an earlier one. No model is called.
import { FINAL_1, FOUND_BY_FINAL, POST_1, POST_2, testCases } from './critic-not-run-cases.mjs'

await testCases({
  'the critic of wave 2 is declined': { rules: { decline: '^c2$' }, reason: 'provider_declined', says: ['The critic of wave 2 did not run: codex declined it.', POST_1] },
  'the critic of wave 2 is declined after a final-clean critic of wave 1': { rules: { ...FOUND_BY_FINAL, decline: '^c2$' }, reason: 'provider_declined', says: ['The critic of wave 2 did not run: codex declined it.', FINAL_1] },
  'the final-clean critic of wave 2 is declined after its post-wave critic': { rules: { decline: '^cf2$' }, reason: 'provider_declined', says: ['The final-clean critic did not run: codex declined it.', POST_2] },
  'the first critic is declined': { rules: { decline: '^c1$' }, reason: 'provider_declined', says: ['No coverage critic ran: codex declined it.'], never: /The last critic/, gaps: 1 },
})
