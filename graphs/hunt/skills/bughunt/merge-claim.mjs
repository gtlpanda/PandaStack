// merge-claim.mjs - the review gate's merge-policy checks (merge-policy P6). gate.mjs calls these and turns a
// [why, what] answer into its denial; null means this check has nothing against the command.
//
//   mergeClaimProblem    a gh pr merge: --admin and --auto are denied on every merge. A merge whose body claims
//                        the merge policy (a PandaStack-Merged-By trailer) must pin the PR head, use the policy's
//                        merge method, and be eligible by the policy at that head. A body the gate cannot read
//                        may hold the claim, so it is denied.
//   planApprovalProblem  any command that runs `approve` of scripts/pandastack.mjs, plan-approval.mjs or a
//                        pandastack program: the owner approves a plan, never an agent.
//
// The policy itself (the facts and the rules) lives in the release graph; this file only asks it.
import { readFileSync, statSync } from 'node:fs'
import { resolve, basename } from 'node:path'
import { collectFacts, defaultGh } from '../../../release/skills/release-pr/merge-facts.mjs'
import { evaluate } from '../../../release/skills/release-pr/merge-policy.mjs'

const CLAIM = /^[ \t]*pandastack-merged-by[ \t]*:/im
const OID = /^[0-9a-f]{40}$/
const MAX_BODY = 1024 * 1024
const unexpanded = v => /[$`]|SUBST/.test(String(v))
const has = (flags, ...names) => names.some(n => flags[n] !== undefined)

// The merge body as text, '' when none was given, or null when it cannot be read.
function mergeBody(dir, flags) {
  const text = flags['--body'] ?? flags['-b']
  const file = flags['--body-file'] ?? flags['-F']
  if (file === undefined) return typeof text === 'string' ? text : ''
  if (typeof file !== 'string' || file === '' || file === '-') return null
  try {
    const path = resolve(dir, file)
    if (!statSync(path).isFile() || statSync(path).size > MAX_BODY) return null
    return `${typeof text === 'string' ? text : ''}\n${readFileSync(path, 'utf8')}`
  } catch { return null }
}

// flags as gate.mjs parsed them (a name keeps its dashes), target the PR argument, ghBin the gh program.
export function mergeClaimProblem(dir, flags, target, ghBin, { literal = '' } = {}) {
  if (has(flags, '--admin')) return ['`--admin` merges past branch protection and its required checks.', 'Merge without it; if protection blocks the PR, fix that or ask a person.']
  if (has(flags, '--auto')) return ['`--auto` merges later, after the checks this gate made now.', 'Merge when the PR is ready, without --auto.']
  for (const n of ['--body', '-b', '--body-file', '-F']) if (typeof flags[n] === 'string' && unexpanded(flags[n])) return [`cannot read the merge body (\`${n}\`), so the gate cannot tell whether it claims the merge policy.`, literal]
  const body = mergeBody(dir, flags)
  if (body === null) return [`cannot read the merge body (\`--body-file ${flags['--body-file'] ?? flags['-F']}\`), so the gate cannot tell whether it claims the merge policy.`, 'Give a readable file in this repo, or the text with --body.']
  if (!CLAIM.test(body)) return null
  const pinned = flags['--match-head-commit']
  if (typeof pinned !== 'string' || !OID.test(pinned)) return ['a merge that claims the merge policy must pin the head: `--match-head-commit <the full 40-hex head>`.', 'Add it, then retry.']
  if (typeof target !== 'string' || !/^[1-9][0-9]*$/.test(target)) return ['a merge that claims the merge policy must name its PR number.', 'Use `gh pr merge <number> ...`.']
  let facts, policyResult
  try { ({ facts, policyResult } = collectFacts({ repo: dir, pr: Number(target), gh: defaultGh(dir, ghBin) })) } catch (e) {
    return [`cannot read what the merge policy needs for PR #${target}: ${e.message}.`, 'Fix that, or let a person merge it.']
  }
  if (facts.pr.headRefOid !== pinned) return [`${pinned.slice(0, 12)} is not the head of PR #${target} (${facts.pr.headRefOid.slice(0, 12)}).`, 'Pin the current head.']
  const verdict = evaluate(facts, policyResult)
  if (!verdict.eligible) return [`PR #${target} is not eligible for a merge by the policy: ${verdict.reasons.map(r => `${r.rule} (${r.message})`).join('; ')}.`, 'A person can merge it, or drop the PandaStack-Merged-By trailer to use the normal review path.']
  // Eligible means the 'method' rule found merge or squash; the command must use exactly that one.
  const policy = policyResult.policy
  const method = policy.mergeMethod !== null ? policy.mergeMethod : facts.deployMergeMethod
  const used = ['merge', 'squash', 'rebase'].filter(m => has(flags, `--${m}`, `-${m[0]}`))
  if (used.length !== 1 || used[0] !== method) return [`the policy merges PR #${target} with --${method} alone.`, 'Use that method.']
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
