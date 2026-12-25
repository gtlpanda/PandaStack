// merge-claim.mjs - the review gate's merge-policy checks (merge-policy P6). gate.mjs calls these and turns a
// [why, what] answer into its denial; null means this check has nothing against the command.
//
//   mergeClaimProblem    a gh pr merge: --admin and --auto are denied on every merge. A merge whose body claims
//                        the merge policy (a PandaStack-Merged-By trailer) must pin the PR head, use the policy's
//                        merge method, and be eligible by the policy at that head, judged at the work-tree root
//                        within one time budget. A body the gate cannot read may hold the claim, so it is denied.
//   planApprovalProblem  any command that runs `approve` of scripts/pandastack.mjs, plan-approval.mjs or a
//                        pandastack program: the owner approves a plan, never an agent.
//
// The policy itself (the facts and the rules) lives in the release graph; this file only asks it.
import { readFileSync, statSync, realpathSync } from 'node:fs'
import { resolve, basename } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { collectFacts, defaultGh } from '../../../release/skills/release-pr/merge-facts.mjs'
import { evaluate } from '../../../release/skills/release-pr/merge-policy.mjs'
import { safeGit } from './git-env.mjs'

const CLAIM = /^[ \t]*pandastack-merged-by[ \t]*:/im
const OID = /^[0-9a-f]{40}$/
const MAX_BODY = 1024 * 1024
// Text the shell may still expand into letters: the tokenizer's SUBST ($(...) or a backtick outside single quotes),
// or $ before a name, { or \ ($'\x50...'). A literal backtick, $5 and a lone $ stay readable.
const mayExpand = v => /SUBST|\$[A-Za-z_{\\]/.test(String(v))
const has = (flags, ...names) => names.some(n => flags[n] !== undefined)
// The budget for collecting the policy's facts: under the gate hook's 30 s timeout, past which a runtime runs
// the command unchecked (Claude Code, tested), with room for the review checks after it.
export const CLAIM_BUDGET_MS = 15_000

// gh pr merge's flags that take a value (gh takes `--x=v`, `--x v`, `-xv`, `-x=v`, `-x v` and `-sxv`), and which of
// them carry the merge message: 'text' (body, subject) or 'file' (body file).
const LONG = { '--body': 'text', '--subject': 'text', '--body-file': 'file', '--author-email': null, '--match-head-commit': null, '--repo': null }
const SHORT = { b: 'text', t: 'text', F: 'file', A: null, R: null }
// Every message text and body file in args, in any form gh takes, each occurrence (gh keeps the last; all are read).
function messageSources(args) {
  const out = { text: [], file: [] }
  const add = (kind, value) => { if (kind) out[kind].push(String(value ?? '')) }
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i])
    if (a === '--') break
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = eq > 0 ? a.slice(0, eq) : a
      if (!Object.hasOwn(LONG, name)) continue
      if (eq > 0) add(LONG[name], a.slice(eq + 1)); else { add(LONG[name], args[i + 1]); i += 1 }
      continue
    }
    if (!a.startsWith('-') || a === '-') continue
    for (let k = 1; k < a.length; k += 1) {
      if (!Object.hasOwn(SHORT, a[k])) continue
      const attached = a.slice(k + 1).replace(/^=/, '')
      if (attached !== '') add(SHORT[a[k]], attached); else { add(SHORT[a[k]], args[i + 1]); i += 1 }
      break
    }
  }
  return out
}

// A body file's text, or null when it cannot be read.
function bodyFile(dir, file) {
  if (file === '' || file === '-') return null
  try {
    const path = resolve(dir, file)
    return statSync(path).isFile() && statSync(path).size <= MAX_BODY ? readFileSync(path, 'utf8') : null
  } catch { return null }
}

// The real path of the work tree dir is in, or null: the policy is read only from a work-tree root.
function workTreeRoot(dir) {
  const r = safeGit(dir, ['rev-parse', '--show-toplevel'])
  try { return r.ok ? realpathSync.native(r.stdout.trim()) : null } catch { return null }
}

// { facts, policyResult } of PR pr, collected in a child process that gets budgetMs in all, or { error }.
function factsWithin(root, pr, ghBin, budgetMs) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'facts', root, String(pr), ghBin],
    { encoding: 'utf8', timeout: budgetMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 })
  if (r.error?.code === 'ETIMEDOUT') return { error: `the check took longer than ${budgetMs / 1000} s, the gate's budget inside its hook timeout` }
  if (r.status !== 0) return { error: (r.stderr || '').trim() || r.error?.message || `the check exited ${r.status}` }
  try { return JSON.parse(r.stdout) } catch { return { error: 'the check printed no JSON' } }
}

// The merge command as gate.mjs parsed it: flags (a name keeps its dashes), target the PR argument, args every
// argument. ghBin the gh program. alone: no other command but cd runs in the same line.
export function mergeClaimProblem(dir, { flags, target, args }, ghBin, { literal = '', alone = true, budgetMs = CLAIM_BUDGET_MS } = {}) {
  if (has(flags, '--admin')) return ['`--admin` merges past branch protection and its required checks.', 'Merge without it; if protection blocks the PR, fix that or ask a person.']
  if (has(flags, '--auto')) return ['`--auto` merges later, after the checks this gate made now.', 'Merge when the PR is ready, without --auto.']
  const sources = messageSources(args)
  for (const v of [...sources.text, ...sources.file]) {
    if (mayExpand(v)) return [`cannot read the merge body (\`${v.slice(0, 60)}\`), so the gate cannot tell whether it claims the merge policy.`, literal]
  }
  if (sources.file.length && !alone) return ['a merge with --body-file must be the only command in its line (a `cd` before it is fine), so nothing changes the file after the gate read it.', 'Run the merge on its own.']
  const bodies = [...sources.text]
  for (const file of sources.file) {
    const text = bodyFile(dir, file)
    if (text === null) return [`cannot read the merge body (\`--body-file ${file}\`), so the gate cannot tell whether it claims the merge policy.`, 'Give a readable file in this repo, or the text with --body.']
    bodies.push(text)
  }
  if (!bodies.some(b => CLAIM.test(b))) return null
  const pinned = flags['--match-head-commit']
  if (typeof pinned !== 'string' || !OID.test(pinned)) return ['a merge that claims the merge policy must pin the head: `--match-head-commit <the full 40-hex head>`.', 'Add it, then retry.']
  if (typeof target !== 'string' || !/^[1-9][0-9]*$/.test(target)) return ['a merge that claims the merge policy must name its PR number.', 'Use `gh pr merge <number> ...`.']
  const root = workTreeRoot(dir)
  if (root === null) return [`${dir} is not in a git work tree, so the merge policy cannot be read.`, 'Run the merge from the repository.']
  const read = factsWithin(root, Number(target), ghBin, budgetMs)
  if (read.error !== undefined) return [`cannot read what the merge policy needs for PR #${target}: ${read.error}.`, 'Fix that, or let a person merge it.']
  const { facts, policyResult } = read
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

// `node merge-claim.mjs facts ROOT PR GH`: the child factsWithin runs; prints { facts, policyResult } as JSON.
function factsMain([command, root, pr, ghBin]) {
  if (command !== 'facts' || !root || !/^[1-9][0-9]*$/.test(pr ?? '') || !ghBin) { process.stderr.write('usage: merge-claim.mjs facts ROOT PR GH\n'); return 2 }
  try { process.stdout.write(JSON.stringify(collectFacts({ repo: root, pr: Number(pr), gh: defaultGh(root, ghBin) }))); return 0 }
  catch (e) { process.stderr.write(String(e?.message || e).replace(/\s*\n\s*/g, ' ')); return 1 }
}
const asProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && asProgram()) process.exitCode = factsMain(process.argv.slice(2))
