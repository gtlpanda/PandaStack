// merge-guards.mjs - two denials the review gate adds for the merge policy (merge-policy P6). gate.mjs calls these and
// turns a [why, what] answer into its denial; null means the check has nothing against the command.
//
//   mergeForceProblem    a gh pr merge with --admin (past branch protection) or --auto (merges later, after the
//                        gate's checks): denied on every merge, before any shortcut that allows one.
//   disablesAutoMerge    whether --disable-auto really turns auto-merge off, so gh merges nothing.
//   planApprovalProblem  any command that runs `approve` of scripts/pandastack.mjs, plan-approval.mjs or a
//                        pandastack program: the owner approves a plan, never an agent.
//   namesPlanApproval    whether a command line's text names such an approve, for the scripts gate.mjs cannot
//                        read (fed to a shell on its input, or nested too deep): those are denied.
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

// gh reads bool flags with pflag, which uses Go's strconv.ParseBool; a bare flag means true, and the last occurrence
// wins (gate.mjs parseFlags keeps the last too). Once --disable-auto is true, gh disables auto-merge and returns
// without merging, whatever else the command says; --admin and --auto, which gh refuses beside it, are denied first.
// Any other value (false, 0, no, empty, unexpanded) is no shortcut: the merge gets the full checks (P6 hunt F5).
const PARSE_BOOL_TRUE = new Set(['1', 't', 'T', 'TRUE', 'true', 'True'])
export function disablesAutoMerge(flags) {
  const v = flags['--disable-auto']
  return v === true || PARSE_BOOL_TRUE.has(v)
}

const APPROVER = /^(pandastack|pandastack\.mjs|plan-approval\.mjs)$/
// Text only, so it over-matches (any pandastack ... approve); it is used only where the gate cannot read the script.
// A script in a file (`bash < f`, `bash f`) shows no text: that limit is the same as for gh and push.
const PLAN_APPROVAL_TEXT = /\b(pandastack|pandastack\.mjs|plan-approval\.mjs)\b[\s\S]*\bapprove\b/
export function namesPlanApproval(text) {
  return PLAN_APPROVAL_TEXT.test(text)
}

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
