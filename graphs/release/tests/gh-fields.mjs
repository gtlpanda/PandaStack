// gh-fields.mjs - the --json fields of `gh pr view` and `gh pr list` in gh 2.45.0 (Ubuntu 24.04's package), as that gh prints them.
// gh refuses the whole list for one field it does not know, so the fake gh of these tests does too.
const PR_FIELDS = `additions assignees author autoMergeRequest baseRefName body changedFiles closed closedAt comments commits createdAt deletions
  files headRefName headRefOid headRepository headRepositoryOwner id isCrossRepository isDraft labels latestReviews maintainerCanModify mergeCommit
  mergeStateStatus mergeable mergedAt mergedBy milestone number potentialMergeCommit projectCards projectItems reactionGroups reviewDecision
  reviewRequests reviews state statusCheckRollup title updatedAt url`.split(/\s+/)

// What gh 2.45.0 says to these arguments before it asks GitHub anything, or null when it accepts their field list.
export function unknownPrField(args) {
  if (args[0] !== 'pr' || !['view', 'list'].includes(args[1])) return null
  const unknown = String(args[args.indexOf('--json') + 1]).split(',').find(field => !PR_FIELDS.includes(field))
  return args.includes('--json') && unknown !== undefined ? `Unknown JSON field: "${unknown}"` : null
}
