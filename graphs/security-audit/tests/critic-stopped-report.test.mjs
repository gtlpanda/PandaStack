// REPORT.md when the budget or the size of an input stopped the hunt before a coverage critic. No model is called.
import { FINAL_1, FOUND_BY_FINAL, POST_1, spend, testCases, TOO_LARGE, tooLarge } from './critic-not-run-cases.mjs'

await testCases({
  'the input of the critic of wave 2 is too large': { rules: FOUND_BY_FINAL, at: [/^merge-wave: .*wave=2/, tooLarge], reason: TOO_LARGE, says: [`The critic of wave 2 did not run: hunting stopped (\`${TOO_LARGE}\`).`, FINAL_1] },
  'the budget does not cover the critic of wave 2': { at: [/^merge-wave: .*wave=2/, spend], reason: 'critic_budget_exhausted', says: ['The critic of wave 2 did not run: the budget no longer covered it.', POST_1] },
  'the budget is gone before wave 2, which sends no hunter': { at: [/^apply-critic: .*wave=1/, spend], reason: 'critic_budget_exhausted', says: ['The final-clean critic did not run: the budget no longer covered it.', POST_1], never: /critic of wave 2/ },
  'the same after a final-clean critic of wave 1': { rules: FOUND_BY_FINAL, at: [/^apply-critic: .*kind=final-clean/, spend], reason: 'critic_budget_exhausted', says: ['The next final-clean critic did not run: the budget no longer covered it.', FINAL_1], never: /critic of wave 2/ },
  'the input of the first critic is too large': { at: [/^merge-wave: .*wave=1/, tooLarge], reason: TOO_LARGE, says: [`No coverage critic ran: hunting stopped (\`${TOO_LARGE}\`).`], never: /The last critic/, gaps: 1 },
  'the critic of wave 2 fails and the budget covers no other try': { rules: { fail: '^c2$' }, at: [/^critic: refused/, spend], reason: 'critic_budget_exhausted', says: ['The critic of wave 2 gave no usable result, and was not asked again: the budget no longer covered it.', POST_1], never: /did not run/ },
  'the first critic fails and the budget covers no other try': { rules: { fail: '^c1$' }, at: [/^critic: refused/, spend], reason: 'critic_budget_exhausted', says: ['The first coverage critic gave no usable result, and was not asked again: the budget no longer covered it.'], never: /did not run|No coverage critic ran|The last critic/, gaps: 1 },
})
