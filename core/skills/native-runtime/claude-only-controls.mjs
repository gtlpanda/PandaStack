// autobuild `limits` keys that become Claude CLI flags and have no Codex equivalent. One list, shared by
// inspect-offering (which refuses them for a Codex offering) and autobuild's Codex launch notice (CP-09c).
export const CLAUDE_ONLY_CONTROLS = Object.freeze(['maxBudgetUsd', 'maxTurns', 'totalBudgetUsd', 'bughuntBudgetUsd',
  'reviewMaxTurns', 'reviewBudgetUsd'])
