// autobuild `limits` keys that become Claude CLI flags and have no Codex equivalent. One list, shared by
// inspect-offering (a strict readiness report: it fails a Codex offering that sets one), autobuild's Codex launch
// notice (CP-09c: the run goes ahead and names them) and `autobuild init --backend codex` (writes none of them).
export const CLAUDE_ONLY_CONTROLS = Object.freeze(['maxBudgetUsd', 'maxTurns', 'totalBudgetUsd', 'bughuntBudgetUsd',
  'reviewMaxTurns', 'reviewBudgetUsd'])
