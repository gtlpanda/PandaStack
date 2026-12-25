// merge-guards.mjs - two denials the review gate adds for the merge policy (merge-policy P6). gate.mjs calls these and
// turns a [why, what] answer into its denial; null means the check has nothing against the command.
//
//   mergeForceProblem    a gh pr merge with --admin (past branch protection) or --auto (merges later, after the
//                        gate's checks): denied on every merge.
//   planApprovalProblem  any command that runs `approve` of scripts/pandastack.mjs, plan-approval.mjs or a
//                        pandastack program: the owner approves a plan, never an agent.
//
// The gate does not read a merge's message. A PandaStack-Merged-By trailer is a label, never an authority: a merge
// counts as made by the policy only through the record its one merging code path writes (release graph).
import { basename } from 'node:path'

// flags as gate.mjs parsed them (a name keeps its dashes).
export function mergeForceProblem(flags) {
  if (flags['--admin'] !== undefined) return ['`--admin` merges past branch protection and its required checks.', 'Merge without it; if protection blocks the PR, fix that or ask a person.']
  if (flags['--auto'] !== undefined) return ['`--auto` merges later, after the checks this gate made now.', 'Merge when the PR is ready, without --auto.']
  return null
}

const APPROVER = /^(pandastack|pandastack\.mjs|plan-approval\.mjs)$/
// word and args of one simple command, as gate.mjs split them.
export function planApprovalProblem(word, args) {
  const words = [word, ...args]
  for (let i = 0; i < words.length - 1; i += 1) {
    if (APPROVER.test(basename(String(words[i]))) && words[i + 1] === 'approve') {
      return ['only the owner approves a plan: `approve` records their consent, so an agent never runs it.', 'Ask the owner to run it.']
    }
  }
  return null
}
