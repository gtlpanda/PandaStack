// Decide a paired hunt replay. Pairs count only when both versions finished, neither was declined, and this host could
// check both reproductions. A target is lower-is-better, judged by an exact two-sided sign test on the pairs that differ.
// For tokens only pairs in which both versions settled the finding count, or a version could win by doing nothing cheaply.
const MIN_PAIRS = 15
// p < 1/20, in whole numbers so that the comparison is exact.
const ALPHA_RECIPROCAL = 20n

export function replayDecision(pairs, target) {
  const counts = arm => arm?.finished && !arm.declined && typeof arm.settled === 'boolean'
  const usable = pairs.filter(({ old, new: next }) => counts(old) && counts(next))
  const wins = usable.filter(({ old, new: next }) => !old.settled && next.settled).length
  const losses = usable.filter(({ old, new: next }) => old.settled && !next.settled).length
  const measure = target === 'tokens' ? 'tokens' : 'opened'
  const judged = target === 'tokens' ? usable.filter(pair => pair.old.settled && pair.new.settled) : usable
  const measured = target ? judged.filter(pair => pair.old[measure] != null && pair.new[measure] != null) : []
  const improvements = measured.filter(pair => pair.new[measure] < pair.old[measure]).length
  const regressions = measured.filter(pair => pair.new[measure] > pair.old[measure]).length
  const differences = improvements + regressions
  const outcomes = 1n << BigInt(differences)
  let tail = 1n, combinations = 1n
  for (let i = 1; i <= Math.min(improvements, regressions); i++) {
    combinations = combinations * BigInt(differences - i + 1) / BigInt(i)
    tail += combinations
  }
  const targetMet = judged.length >= MIN_PAIRS && measured.length === judged.length && improvements > regressions && 2n * tail * ALPHA_RECIPROCAL < outcomes
  const p = measured.length ? Math.min(1, Number(2n * tail * 10n ** 16n / outcomes) / 1e16) : null
  const decision = usable.length < MIN_PAIRS ? 'inconclusive' : losses > wins ? 'reject'
    : targetMet ? 'eligibleForReview' : 'inconclusive'
  return { decision, pairs: usable.length, wins, losses, targetPairs: measured.length, improvements, regressions, p }
}
