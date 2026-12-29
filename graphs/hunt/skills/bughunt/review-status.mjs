#!/usr/bin/env node
// review-status.mjs - does a finished /bughunt cover this commit, and with what result?
// The review gate (gate.mjs) asks it before a PR is opened or merged.
//
// A hunt covers commit X when some ledger under <git common dir>/bughunt/*/
// ended its latest run 'done' at head H, its hunted range started no later
// than X's merge-base with the PR's base (so no earlier commit went unseen),
// and H is X, or H is an ancestor of X and every commit in H..X is exempt:
//   - docs only: every path it touches is documentation (isDocPath);
//   - a verified repair: the very commit /bughunt verified for a finding
//     (fix_artifact.commit), or the same patch (a cherry-pick or rebase of it).
//     Its subject alone proves nothing.
// A merge commit is never exempt: it can bring in any code.
// The result for X is the ledger's disposition, minus the findings whose
// verified repair is among the exempt commits: X contains those fixes. When
// several ledgers cover X, the closest hunt wins (fewest commits after it);
// among equals, the one for this PR, else the worst result. A split hunt's
// rows assigned to another provider count only with that provider's fill for
// the same head and merge-base (withFills); the result names the fills read.
// A change whose whole diff from its base is documentation needs no hunt.
//
//   node review-status.mjs status --repo <dir> --head <sha> [--base <ref>] [--pr <n> [--pr-url <url>]]
// prints one JSON object and exits 0; exits 1 on a git error, 2 on bad usage.
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { nativeCommonDirectory, readPartialStatusAtCommon, nativeRefusalOutcome } from './native-status.mjs'
import { refusalInventory } from './refusal-resolution.mjs'
import { refusalScopeDecision } from './refusal-scope.mjs'
import { gitEnv, safeGit, shellQuote } from './git-env.mjs'
import { readLedger, readRegularFile, declinedSteps, disposition, findingsCapped, capsTold, OPEN, uncoveredLenses, withCap } from '../../../../core/skills/findings/findings.mjs'
import { fillLedgerPath } from './lens-providers.mjs'
import { readRepoPolicy } from './repo-policy.mjs'

// The repo's own hooks and fsmonitor never run for these reads.
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const MAX_EXEMPT = 200 // commits after the hunted head; past this, re-hunt
const WORST = { pass: 0, manual_review: 1, changes_requested: 2 }

// Documentation: prose and images, which a bug hunt has no code to review in.
// Markdown anywhere counts (READMEs, CLAUDE.md, /release-pr's notes), except
// under .claude/, where Claude Code runs it (commands, agents, hooks). Under
// docs/ and changelogs/, only prose and image files count: a site config or a
// build script there is code.
const DOC_EXT = /\.(md|markdown|rst|txt|adoc|png|jpe?g|gif|svg|webp|pdf)$/i
export function isDocPath(p) {
  const s = String(p)
  if (/(^|\/)\.claude\//.test(s)) return false
  if (/(^|\/)LICENSE(\.[A-Za-z]+)?$/.test(s)) return true
  if (/^(docs|changelogs)\//.test(s)) return DOC_EXT.test(s)
  return /\.(md|markdown)$/i.test(s)
}

function git(repo, args, input) {
  const r = spawnSync('git', ['-C', repo, ...SAFE_GIT, ...args], { env: gitEnv(), // no inherited GIT_*, no lazy fetch
    encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, timeout: 15_000 })
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() || (r.error ? r.error.message : '') }
}
function mustGit(repo, args, what) {
  const r = git(repo, args)
  if (!r.ok) throw new Error(`${what}: ${r.err || 'git failed'}`)
  return r.out
}
const lines = s => s.split('\n').filter(Boolean)
const isAncestor = (repo, a, b) => git(repo, ['merge-base', '--is-ancestor', a, b]).ok
// A merge of the PR base into the PR, as `gh pr update-branch` makes: exactly two parents, the second already on the
// base. The one rule for "a base merge": the carry below and merge-facts' isCleanBaseMerge both use it. Through
// safeGit, like every read merge-facts makes, so a local replace ref cannot change the answer.
export const mergesFromBase = (repo, parents, baseOid) => Array.isArray(parents) && parents.length === 2
  && safeGit(resolve(repo), ['merge-base', '--is-ancestor', parents[1], baseOid]).ok

// The raw tree entries from commit a to commit b: per changed path, the old and new mode and object id, then the path.
// Read through safeGit (no replace refs, no user config) as untrimmed latin1 bytes, with --ignore-submodules=none, so no
// diff setting, text conversion or whitespace rule can hide or blur a change; a submodule pointer is one more mode and
// id. Two results are equal only for the same objects at the same paths. '' for no change; null on any error.
function treeChanges(repo, a, b) {
  const r = safeGit(resolve(repo), ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', '--ignore-submodules=none', a, b], { raw: true })
  if (!r.ok) return null
  const text = r.stdout.toString('latin1')
  if (text === '') return ''
  const parts = text.split('\0')
  if (parts.pop() !== '' || parts.length % 2) return null
  for (let i = 0; i < parts.length; i += 2) {
    if (!/^:[0-7]{6} [0-7]{6} [0-9a-f]{40,64} [0-9a-f]{40,64} [A-Z]$/.test(parts[i]) || parts[i + 1] === '') return null
  }
  return text
}

export function commitOf(repo, ref) {
  const r = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return r.ok ? r.out : null
}

// Facts about one commit, read once per call: its subject, whether it is a
// merge, the paths it changes (renames as a delete plus an add), its patch id.
function commitFacts(repo, sha, cache) {
  if (cache.has(sha)) return cache.get(sha)
  const parents = mustGit(repo, ['rev-list', '--parents', '-n', '1', sha], `reading ${sha}`).split(' ').slice(1)
  const merge = parents.length > 1
  let paths = []
  if (!merge) {
    const args = parents.length ? ['diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '-z', parents[0], sha] : ['ls-tree', '-r', '-z', '--name-only', sha]
    paths = mustGit(repo, args, `listing ${sha}`).split('\0').filter(Boolean)
  }
  const facts = { merge, parents, paths, changes: undefined }
  cache.set(sha, facts)
  return facts
}
// What a one-parent commit changes, as treeChanges from its parent; null for a merge, a root commit, no change or an
// error. A verified repair cherry-picked onto the same parent tree gives the same text; anything else does not.
function ownChanges(repo, sha, cache) {
  const facts = commitFacts(repo, sha, cache)
  if (facts.changes === undefined) facts.changes = facts.parents.length === 1 ? treeChanges(repo, facts.parents[0], sha) || null : null
  return facts.changes
}

// A merge commit after the hunt is exempt only when it is a merge of the base (mergesFromBase) that applies exactly the
// PR's changes: the tree entries from the merge-base of its parents to its first parent (the PR's own changes) equal the
// entries from its second parent (the base) to the merge, old and new side. Equal old sides mean the base touched none
// of the PR's paths; equal new sides, that the merge holds the PR's objects; equal path lists, that it changed nothing
// else. So the merge is the trivial tree merge. The cost: a base edit anywhere in a PR file means a new hunt. What the
// hunt has not seen is the base commits the merge brought in and how they interact with the PR; required CI on the new
// head covers those. carry is null without a base; carry.on() reads carryOver from the base's merge policy.
function mergeCarry(repo, sha, facts, cache, carry) {
  if (!carry.on() || !mergesFromBase(repo, facts.parents, carry.base)) return null
  const [first, second] = facts.parents
  const mb = safeGit(resolve(repo), ['merge-base', '--all', first, second])
  const bases = mb.ok ? mb.stdout.split('\n').filter(Boolean) : []
  if (bases.length !== 1) return null
  const own = treeChanges(repo, bases[0], first)
  if (!own || own !== treeChanges(repo, second, sha)) return null
  return { because: `merge of the base: it applies exactly the PR's changes (${own.split('\0').length >> 1} path(s)), which the base did not touch` }
}

// Why commit sha is exempt after a hunt recorded in ledger, or null.
// {because, fixed?: finding id}
function exemptBecause(repo, sha, ledger, cache, isDoc, carry) {
  const facts = commitFacts(repo, sha, cache)
  if (facts.merge) return carry === null ? null : mergeCarry(repo, sha, facts, cache, carry)
  for (const f of ledger.findings || []) {
    const fixCommit = f.fix_status === 'verified' && f.fix_artifact && f.fix_artifact.commit
    if (!fixCommit) continue
    if (fixCommit === sha) return { because: `verified repair of ${f.finding_id}`, fixed: f.finding_id }
    if (commitOf(repo, fixCommit)) {
      const mine = ownChanges(repo, sha, cache)
      if (mine && mine === ownChanges(repo, fixCommit, cache)) return { because: `verified repair of ${f.finding_id} (same patch as ${fixCommit.slice(0, 12)})`, fixed: f.finding_id }
    }
  }
  if (facts.paths.length && facts.paths.every(isDoc)) return { because: 'docs only' }
  return null
}

// carryOver from the merge policy at baseSha, read once and only if a merge commit asks: through readRepoPolicy, at the
// work tree's root, so every caller of reviewStatus honours it. Unreadable or invalid: false. defaultBranch only
// fills productionBranches' default, which carry does not read.
function carryOverAt(repo, baseSha, allowed) {
  let on
  return () => {
    if (on === undefined && allowed(baseSha) !== true) on = false
    if (on === undefined) {
      // Untrimmed: a checkout path may end in a space. git prints the root and one newline.
      const top = safeGit(resolve(repo), ['rev-parse', '--show-toplevel'])
      const root = top.ok && top.stdout.endsWith('\n') ? top.stdout.slice(0, -1) : null
      const read = root ? readRepoPolicy(root, { baseRef: baseSha, defaultBranch: 'not-read-by-carry' }) : { ok: false }
      on = read.ok === true && read.policy.carryOver === true
    }
    return on
  }
}

// Every ledger in the repo, as {key, ledger}. An unreadable one is skipped.
function ledgers(common) {
  const root = join(common, 'bughunt')
  if (!existsSync(root)) return []
  const out = []
  for (const key of readdirSync(root).sort()) {
    const file = join(root, key, 'ledger.json')
    if (!existsSync(file)) continue
    try { out.push({ key, ledger: readLedger(file, key) }) } catch { /* not a ledger we can read */ }
  }
  return out
}

const HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// THE RULE FOR A DECLINE. A head is reviewed, or new work on it admitted, only when a look at every record, made after
// everything the answer relies on was read, shows no unresolved decline that may hold it. Cannot tell counts as held.
// - The runner saves a decline in the live ledger before the hunt goes on, which also ends any earlier pass in it.
// - Moving a record never drops it: prepareHunt never reuses an archive name, and a reader that sees names change starts again.
// - Every reader that asks "was work declined here?" uses the two functions below as well as the receipts, which can be lost.
const MAX_LOOKS = 5

// The ledgers of every hunt: live, set aside by prepareHunt (ledger-<stamp>.json), and those of its fills.
function ledgerFiles(common) {
  const list = path => {
    try { return readdirSync(path).sort() }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []; throw e }
  }
  const ledgersIn = dir => list(join(common, dir)).filter(name => /^ledger(?:-.+)?\.json$/.test(name)).map(name => `${dir}/${name}`)
  return list(join(common, 'bughunt')).map(key => `bughunt/${key}`)
    .flatMap(dir => [...ledgersIn(dir), ...list(join(common, dir, 'fills')).flatMap(fill => ledgersIn(`${dir}/fills/${fill}`))])
}

// A record that may hide a decline: it has no head, so it holds every target.
const unknownDecline = (file, problem) => ({ file, head: null, at: null, pr: null, steps: [], problem })

// The steps a run's `declined` names, as text: what is not a name is counted once, never dropped and never printed.
function stepNames(declined) {
  const listed = Array.isArray(declined) ? declined : [], names = listed.filter(step => typeof step === 'string' && step !== '')
  return names.length && names.length === listed.length ? names : [...names, 'a step it does not name']
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// The pull request a ledger's target names: its number, null for a target that is not one, undefined when that cannot be told.
function pullRequestOf(target) {
  if (!isRecord(target)) return undefined
  const { kind, pr = null } = target
  if (pr === null) return kind === 'pr' ? undefined : null
  return ['string', 'number'].includes(typeof pr) && /^[1-9][0-9]*$/.test(String(pr)) ? Number(pr) : undefined
}

// The declines one ledger's text records. The ledger need not be sound: damage elsewhere in it does not undo a decline,
// and every value here is safe to print or compare. Whatever cannot be told is a `problem`, which holds every target: runs
// that cannot be read, or a decline whose commit or pull request cannot. The row for unreadable
// runs names the steps declined in the runs beside them.
function declinesIn(file, text) {
  let ledger = null
  try { ledger = JSON.parse(text) } catch { /* judged by its text */ }
  const runs = Array.isArray(ledger?.runs) ? ledger.runs : [null], readable = runs.filter(isRecord)
  const textOr = value => (typeof value === 'string' ? value : null)
  const pr = pullRequestOf(ledger?.target)
  const declines = readable.filter(run => run.declined !== undefined).map(run => {
    const unknown = !HEAD_SHA.test(textOr(run.head) ?? '') ? 'commit' : pr === undefined ? 'pull request' : null
    return { file, head: textOr(run.head), at: textOr(run.at), pr: pr ?? null, steps: stepNames(run.declined),
      ...(unknown ? { problem: `a ledger records a declined step at no readable ${unknown}` } : {}) }
  })
  if (readable.length === runs.length) return declines
  const problem = text.includes('"declined"') ? 'a damaged ledger mentions a declined step' : 'a damaged ledger cannot show whether a step was declined'
  return [...declines, { ...unknownDecline(file, problem), steps: [...new Set(declines.flatMap(d => d.steps))] }]
}

// Every decline a saved hunt recorded, from every run of every ledger: [{file, head, at, pr, steps, problem?}]. A ledger
// can be renamed between listing and reading, so the list counts only when the names are the same afterwards.
export function recordedDeclines(common) {
  for (let look = 0; look < MAX_LOOKS; look += 1) {
    const files = ledgerFiles(common), found = []
    let moved = false
    for (const file of files) {
      try { found.push(...declinesIn(file, readRegularFile(join(common, file)))) }
      catch (e) { if (e.code === 'ENOENT') moved = true; else found.push(unknownDecline(file, `a ledger cannot be read (${e.code ?? e.message})`)) }
    }
    if (!moved && ledgerFiles(common).join('\n') === files.join('\n')) return found
  }
  return [unknownDecline('bughunt', 'the hunt records kept changing while they were read')]
}

// Returns whether commit `head` is in the history of `tip`: 'yes', 'no' or 'unknown'. Only a complete local history (not
// shallow, grafted or partial) proves a no; a commit it does not have is then no ancestor either.
function historyReader(repo) {
  const root = resolve(repo), complete = new Map()
  let grafted = true // unless the file is known to be absent
  try { lstatSync(join(nativeCommonDirectory(repo), 'info/grafts')) } catch (e) { grafted = e.code !== 'ENOENT' && e.code !== 'ENOTDIR' }
  const isComplete = tip => {
    if (!complete.has(tip)) complete.set(tip, safeGit(root, ['rev-parse', '--is-shallow-repository']).stdout.trim() === 'false'
      && safeGit(root, ['rev-list', '--count', tip]).ok)
    return complete.get(tip)
  }
  return (tip, head) => {
    if (grafted) return 'unknown'
    const { status } = safeGit(root, ['merge-base', '--is-ancestor', head, tip])
    if (status === 0) return 'yes'
    const no = status === 1 || (status !== null && safeGit(root, ['cat-file', '-e', `${head}^{commit}`]).status > 0)
    return no && isComplete(tip) ? 'no' : 'unknown'
  }
}

// Whether a receipt answers for this decline: one still open at its commit, or one the owner resolved after it.
export const hasReceipt = (inventory, { head, at }) => inventory.some(({ refusal, decision }) => refusal.target.head === head
  && (!decision || Date.parse(at) <= Date.parse(decision.at)))

// The stop a recorded decline puts on `target` {head, pr, mergeBase}, or null. It holds that head, the commits after it
// and the same pull request, as a receipt does, until the owner resolves a receipt for the declined head. A declined
// head already in the base (mergeBase) no longer counts; without a merge-base every ancestor does.
export function declineBlock(repo, common, target) {
  const declines = recordedDeclines(common)
  if (!declines.length) return null
  const inventory = refusalInventory(common), resolved = inventory.filter(entry => entry.decision)
  const open = declines.filter(d => !hasReceipt(resolved, d))
  const holdsByItself = d => d.problem || d.head === target.head || (target.pr && d.pr === Number(target.pr))
  // Git's answers can take longer than the gate has, so its history is read only when no record settles it.
  const holdsByHistory = () => {
    const history = historyReader(repo)
    return d => history(target.head, d.head) !== 'no' && !(target.mergeBase && history(target.mergeBase, d.head) === 'yes')
  }
  const held = open.find(holdsByItself) ?? open.find(holdsByHistory())
  if (!held) return null
  // Blocked and not retryable: the gate prints the reason as it is, and no caller starts another hunt.
  // The gate prints this in any project, so the command names the script and the held repository's Git folder in full.
  const cli = fileURLToPath(new URL('../../../../scripts/pandastack.mjs', import.meta.url))
  const missing = held.problem || hasReceipt(inventory, held) ? ''
    : `. Its receipt is missing: see \`node ${shellQuote(cli)} refusal list --repo ${shellQuote(common)}\``
  const what = held.problem ?? `the hunt at ${held.head.slice(0, 12)} is incomplete`
  return { blocked: true, retryable: false, kind: 'declined_steps',
    reason: `${what}${held.steps.length ? `: the provider declined ${held.steps.join(', ')}` : ''} (${held.file}). A person decides${missing}` }
}

// The hunted head a ledger stands for: its latest run, if that run finished. A fill is never a hunt on its own.
function huntedHead(ledger) {
  const runs = ledger.runs || []
  const last = runs[runs.length - 1]
  if (!last || (ledger.fill ?? null) !== null || (last.fill ?? null) !== null || last.status !== 'done' || ledger.status !== 'done' || !HEAD_SHA.test(last.head || '')) return null
  return last.head
}

// The steps declined at `head`, for a person to read: the receipt's own, then the others its ledgers list (only the first
// decline of a hunt gets a receipt). Ledgers that cannot be read add nothing; the receipt already blocks.
function declinedAt(common, head, step) {
  let recorded = []
  try { recorded = recordedDeclines(common).filter(d => d.head === head).flatMap(d => d.steps) } catch { /* the receipt's step is enough */ }
  return [...new Set([step, ...recorded])].join(', ')
}

// Only project validated metadata for the selected receipt into the
// handoff. Never open model transcripts or treat a partial report as a pass.
function reviewBlock(repo, common, resolveTarget) {
  let inventory, receipt
  try {
    inventory = refusalInventory(common)
    const matches = scopedRefusals(repo, inventory, resolveTarget)
    receipt = matches.find(entry => !entry.decision)
    if (matches.length && !receipt) return {
      resolvedAt: matches.map(e => e.decision.at).sort().at(-1),
      kind: 'resolved_with_limitation', resolvedReceipts: matches.map(entry => entry.digest),
      blocked: true, retryable: false, reviewRequired: true,
      reason: 'Owner resolution recorded. A new owner-initiated full review is required before coverage can count.',
    }
  } catch (e) {
    const reason = inventory ? e.message : 'Unreadable or invalid native hunt receipt.'
    return { blocked: true, retryable: false, kind: 'invalid_refusal_state',
      reason: `${reason} Preserve the evidence for separate review. Do not retry.` }
  }
  if (!receipt) return null
  const { outcome, partial } = refusalPresentation(receipt)
  const reportState = receipt.index ? null : partial?.report.state ?? 'unavailable'
  const detail = receipt.index ? ` Receipt ${receipt.digest}.` : ` Partial report: ${reportState}.`
  const { leaf, target, observedAt } = receipt.refusal
  return {
    ...outcome, blocked: true, refusedHead: target.head,
    observedAt, leafId: leaf.id, reportState,
    provisional: partial?.status ? {
      coverage: partial.status.coverage, findings: partial.status.provisionalFindings,
      counts: partial.status.counts,
    } : null,
    reason: `Provider refusal at ${target.head.slice(0, 12)} (${leaf.id}): the provider declined ${declinedAt(common, target.head, leaf.label)}. A person decides. Do not retry. Preserve the receipt for separate review.${detail}`,
  }
}

const capacityMessage = 'Git object walk exceeded 64 MiB. Scope remains unknown and review is blocked.'
export function scopedRefusalPreflight(repo, inventory, resolveTarget) {
  return scopedRefusals(repo, inventory, resolveTarget)[0] ?? null
}

export function scopedRefusals(repo, inventory, resolveTarget) {
  if (!inventory.length) return []
  let checkingHistory = false
  try {
    const root = realpathSync(mustGit(repo, ['rev-parse', '--show-toplevel'], 'finding checkout root'))
    const target = resolveTarget(), matches = []
    for (const [index, entry] of inventory.entries()) {
      checkingHistory = true
      if (refusalScopeDecision(root, entry.refusal, target)) matches.push({ ...entry, index })
      checkingHistory = false
    }
    return matches
  } catch (e) {
    const message = checkingHistory && e instanceof Error && e.message === capacityMessage
      ? capacityMessage : 'Cannot determine refusal scope. Native refusal state is invalid.'
    throw Object.assign(new Error(message), { code: 'REFUSAL_STATE_INVALID' })
  }
}
export function refusalPresentation({ refusal, digest, index }) {
  const outcome = nativeRefusalOutcome(refusal), common = refusal.repository
  if (index) {
    outcome.refusalFile = outcome.refusalFile.replace(/\.json$/, `-${digest}.json`)
    outcome.statusFile = outcome.reportFile = null
    outcome.refusalSha256 = digest
    return { outcome }
  }
  let partial
  try { partial = readPartialStatusAtCommon(common) }
  catch { /* A damaged status cannot erase the refusal. */ }
  return { outcome, partial }
}

// What stops new work on a target: an unresolved receipt, else a recorded decline, else a resolved receipt's conditions.
function workBlock(repo, target) {
  const common = nativeCommonDirectory(repo), receipt = reviewBlock(repo, common, () => target)
  return receipt && !receipt.reviewRequired ? receipt : declineBlock(repo, common, target) ?? receipt
}

export function automationBlock(repo, head) {
  return workBlock(repo, { kind: 'branch', head, label: 'integration' })
}

export function assertFreshStart(resolvedAt, at, skips) {
  if (!resolvedAt) return
  if (!skips?.length && typeof at === 'string' && Date.parse(at) > Date.parse(resolvedAt)
      && new Date(at).toISOString() === at) return
  throw Object.assign(new Error('Inspect retained refusal evidence. A new owner-initiated full intake without skips is required. Do not retry.'),
    { code: 'REFUSAL_STATE_INVALID' })
}

export function assertIntakeAdmission(repo, target, at, skips) {
  const state = workBlock(repo, target)
  if (!state) return
  if (state.reviewRequired) return assertFreshStart(state.resolvedAt, at, skips)
  throw Object.assign(new Error(state.reason), {
    code: state.kind === 'provider_refusal' ? 'NATIVE_HUNT_REFUSED' : 'REFUSAL_STATE_INVALID', outcome: state,
  })
}

// A split hunt: the first leg's rows assigned to another provider count only next to that provider's fill, which
// saved its own ledger for the same head and merge-base (lens-providers.mjs fillLedgerPath). The two are read
// together: each assigned row is replaced by the fill's row for that lens, and the findings are the union of both
// legs (a fill's ids are prefixed with its provider). Nothing is deduplicated, settled or removed across legs, so
// the worst of them decides. Every fill saved at this head adds its findings, even when a later hunt at the same
// head no longer assigns its lenses: a re-hunt never carries a fill's findings forward, so it must not drop them.
// covered: every commit the answer covers, the hunted head among them. A fill saved at any of them that recorded a cap
// makes the answer truncated; one there that cannot be read is a problem, since it may hold a cap.
// Returns {ledger, fills, truncated, problem?}, or {problem} alone when a fill at the hunted head cannot be used.
function withFills(stateDir, key, ledger, covered) {
  const head = ledger.target.head
  const byProvider = new Map()
  for (const c of ledger.coverage) if (c && c.assignedTo) byProvider.set(c.assignedTo, [...(byProvider.get(c.assignedTo) || []), c.lens])
  const dir = join(stateDir, 'fills')
  const names = existsSync(dir) ? readdirSync(dir) : []
  const savedAt = commit => names.filter(name => name.startsWith(`${commit}-`)).map(name => name.slice(commit.length + 1))
  const saved = savedAt(head)
  let coverage = ledger.coverage
  const findings = [...ledger.findings], fills = []
  let truncated = false // a fill's run dropped findings over its cap
  for (const provider of [...new Set([...byProvider.keys(), ...saved])]) {
    const lenses = byProvider.get(provider) || []
    const what = lenses.length ? `${lenses.join(', ')} assigned to ${provider}` : `the fill on ${provider} at this head`
    let path, fill
    try { path = fillLedgerPath(stateDir, head, provider) } catch (e) { return { problem: `${what}: ${e.message}` } }
    if (!existsSync(path)) {
      if (lenses.length) return { problem: `${what}: no fill at this head` }
      continue   // a fill that started and saved nothing has no findings to add
    }
    try { fill = readLedger(path, key) } catch (e) { return { problem: `${what}: the fill cannot be read (${e.message})` } }
    if (lenses.length) {
      const problem = fillProblem(ledger, fill, provider, lenses)
      if (problem) return { problem: `${what}: ${problem}` }
      coverage = coverage.map(c => (c && c.assignedTo === provider ? fill.coverage.find(r => r.lens === c.lens) : c))
    }
    if (cappedAtAny(fill, covered)) truncated = true
    findings.push(...fill.findings.map(f => ({ ...f, finding_id: `${provider}:${f.finding_id}` })))
    fills.push(relative(dirname(stateDir), path))
  }
  let problem
  // The fills of the other covered commits add no rows or findings to this hunt, but their caps hold here.
  for (const commit of covered.filter(c => c !== head)) for (const provider of savedAt(commit)) {
    try {
      const fill = readLedger(fillLedgerPath(stateDir, commit, provider), key) // empty when it saved nothing
      if (cappedAtAny(fill, covered)) truncated = true
    } catch (e) { problem = `the fill on ${provider} at ${commit.slice(0, 12)}: the fill cannot be read (${e.message})` }
  }
  return { ledger: { ...ledger, coverage, findings }, fills, truncated, problem }
}
// Whether a leg's findings may be short at any of these commits: a cap recorded there, or caps that cannot be told,
// which may be at any of them.
const cappedAtAny = (leg, commits) => !capsTold(leg) || commits.some(c => findingsCapped(leg, c))

// Why a fill cannot stand in for the rows assigned to its provider, or null.
function fillProblem(ledger, fill, provider, lenses) {
  const last = fill.runs.at(-1)
  if (fill.status !== 'done' || !last || last.status !== 'done') return `the fill did not finish (${fill.reason || fill.status || 'no run'})`
  if (declinedSteps(fill).length) return `the provider declined ${declinedSteps(fill).join(', ')} in the fill`
  if (!fill.fill || fill.fill.provider !== provider) return 'the ledger there is not a fill by that provider'
  if (fill.fill.lenses.length !== lenses.length || !lenses.every(l => fill.fill.lenses.includes(l))) {
    return `the fill hunted ${fill.fill.lenses.join(', ')}, not the lenses assigned`
  }
  if (fill.target?.head !== ledger.target.head || last.head !== ledger.target.head) return 'the fill is at another head'
  if (!fill.target.mergeBase || fill.target.mergeBase !== ledger.target.mergeBase) return 'the fill is from another merge-base'
  if (fill.coverage.length !== lenses.length || !lenses.every(l => fill.coverage.filter(c => c && c.lens === l && c.provider === provider).length === 1)) {
    return `the fill's coverage is not one row by ${provider} for each lens it filled`
  }
  return null
}

function freshFullRun(ledger, sha, block) {
  const row = ledger.runs.at(-1)
  const canonical = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value
  return block.reviewRequired && row.full === true && !row.budget_stop
    && row.head === sha && ledger.target?.head === sha && ledger.target.mergeBase
    && !ledger.target.skipped?.operatorGlobs?.length && ledger.coverage?.every(c => c.status === 'covered')
    && canonical(row.startedAt) && canonical(row.at)
    && Date.parse(block.resolvedAt) < Date.parse(row.startedAt) && Date.parse(row.startedAt) <= Date.parse(row.at)
}

// The receipts and their decisions, as one comparable string; null when they cannot be read.
function receiptState(repo) {
  try { return JSON.stringify(refusalInventory(nativeCommonDirectory(repo)).map(e => [e.digest, e.decision?.at ?? null])) }
  catch { return null }
}

// {hunted, docsOnly, key, head, target, disposition, because, exempt, reason}. isDoc decides what counts as docs
// (docs-only changes, and commits after a hunt that keep it): the gate's isDocPath, or the merge policy's isPlainDoc.
// A receipt published while the records were read means the answer may rest on what it ends: read them again.
// carry: a function asked at most once per look, with the base commit that look reads, and only when a merge after the
// hunt needs carry-over; anything but true turns carry-over off for that look (the merge hook: that commit is not the
// base branch's tip on GitHub now).
// A new look reads everything again, the carry answer included, so no look mixes a stale answer with fresh records.
export function reviewStatus(repo, head, options = {}) {
  for (let look = 0; look < MAX_LOOKS; look += 1) {
    const before = receiptState(repo), answer = readReviewStatus(repo, head, options), after = receiptState(repo)
    if (before === after && !(answer.hunted && after === null)) return answer
  }
  return { hunted: false, docsOnly: false, blocked: true, retryable: false, kind: 'invalid_refusal_state',
    reason: 'The native hunt receipts kept changing while they were read. Do not retry. Preserve the evidence for separate review.' }
}

function readReviewStatus(repo, head, { base = null, pr = null, prUrl = null, isDoc = isDocPath, carry: carryAllowed = () => true } = {}) {
  if (pr !== null) {
    if (typeof pr === 'string' && /^[1-9][0-9]*$/.test(pr)) pr = parseInt(pr, 10)
    if (!Number.isSafeInteger(pr) || pr <= 0) return { hunted: false, docsOnly: false, blocked: true,
      retryable: false, kind: 'invalid_refusal_state', reason: 'Invalid pull request number.' }
  }
  const sha = commitOf(repo, head)
  if (!sha) return { hunted: false, docsOnly: false, reason: `${head} is not a commit in this repo (fetch it first)` }
  let mergeBase = null, rangeError = null, baseSha = null
  if (base) {
    baseSha = commitOf(repo, base)
    // Without the base, the hunted range cannot be checked: unknown, not covered.
    if (!baseSha) return { hunted: false, docsOnly: false, head: sha, baseMissing: true, reason: `the base ${base} is not in this clone (fetch it first)` }
    const mb = git(repo, ['merge-base', '--all', baseSha, sha])
    if (mb.ok && mb.out.includes('\n')) {
      rangeError = 'multiple merge bases prevent proving coverage. Reconcile the branch histories and review the resulting range.'
    } else if (mb.ok && mb.out.length === sha.length && /^[0-9a-f]+$/.test(mb.out)) {
      mergeBase = mb.out
      const diff = git(repo, ['diff', '--no-renames', '--name-only', '-z', mergeBase, sha])
      if (!diff.ok) rangeError = 'cannot compare the local Git trees. Restore the required objects and check the range again.'
      const paths = diff.ok ? diff.out.split('\0').filter(Boolean) : []
      if (paths.length && paths.every(isDoc)) return { hunted: false, docsOnly: true, head: sha, reason: 'the change touches documentation only' }
    }
  }
  const common = nativeCommonDirectory(repo)
  const block = reviewBlock(repo, common, () => pr == null ? { kind: 'branch', label: 'review head', head: sha }
    : { kind: 'pr', label: `PR #${pr}`, pr, url: prUrl, head: sha })
  const denied = () => ({ hunted: false, docsOnly: false, head: sha, ...block })
  if (block && (!block.reviewRequired || rangeError || (base && !mergeBase))) return denied()
  if (rangeError) return { hunted: false, docsOnly: false, head: sha, blocked: true, reason: rangeError }
  // A missing or ambiguous range must not turn a based review into a head-only lookup.
  if (base && !mergeBase) return { hunted: false, docsOnly: false, head: sha, baseMissing: true,
    reason: 'cannot establish a unique merge base from local history' }
  const cache = new Map()
  const allowed = typeof carryAllowed === 'function' ? carryAllowed : () => false
  const carry = baseSha === null ? null : { base: baseSha, on: carryOverAt(repo, baseSha, allowed) }
  const covering = []
  let candidates
  try { candidates = ledgers(common) }
  catch (error) { if (block) return denied(); throw error }
  for (const { key, ledger } of candidates) {
    if (declinedSteps(ledger).length) continue // never a review, even once the owner has resolved the decline
    const h = huntedHead(ledger)
    if (!h || (h !== sha && !isAncestor(repo, h, sha))) continue
    if (block && !freshFullRun(ledger, sha, block)) continue
    // A branch lookup loses PR identity after a force-push. Check the
    // candidate's own PR too, before considering carry-over or a cached pass.
    const t = ledger.target
    if (t?.pr && (pr !== Number(t.pr) || !prUrl)) {
      const own = reviewBlock(repo, common, () => ({ kind: 'pr', label: `PR #${t.pr}`, head: h, url: t.url }))
      if (own && !freshFullRun(ledger, sha, own)) continue
    }
    // The hunt must have looked at everything since the PR's merge-base.
    const from = ledger.target && ledger.target.mergeBase
    if (mergeBase && (!from || !isAncestor(repo, from, mergeBase))) continue
    let exempt = []
    if (h !== sha) {
      // First parents only, so a merge of the base lists itself, never the base's own commits; the walk must end at h.
      const after = lines(mustGit(repo, ['rev-list', '--first-parent', '--reverse', `${h}..${sha}`], 'listing commits after the hunt'))
      if (after.length > MAX_EXEMPT || commitFacts(repo, after[0], cache).parents[0] !== h) continue
      const why = []
      for (const c of after) { const w = exemptBecause(repo, c, ledger, cache, isDoc, carry); if (!w) break; why.push({ commit: c, ...w }) }
      if (why.length !== after.length) continue
      exempt = why
    }
    const fixedHere = new Set(exempt.map(e => e.fixed).filter(Boolean))
    // Every commit this answer covers: the hunted head and each commit carried past it, the target included. A cap
    // recorded at any of them holds here: caps outlive their rows, and a PR can go back to an earlier head, be hunted
    // there uncapped and come back (#216 hunt F7: else the capped head read as a clean pass).
    const covered = [h, ...exempt.map(e => e.commit)]
    const legs = withFills(join(common, 'bughunt', key), key, ledger, covered)
    const read = legs.ledger || ledger
    const findings = read.findings.filter(f => !fixedHere.has(f.finding_id))
    let d = disposition({ ...read, findings })
    if (legs.problem) d = { disposition: d.disposition === 'pass' ? 'manual_review' : d.disposition, because: [...d.because, legs.problem] }
    // open: the open findings by id, or null when the list is not known in full: a fill missing or unreadable, the
    // last run unfinished, a routed lens not covered (uncoveredLenses, the rule disposition uses), or either leg's last
    // finished run at this head dropped findings over its cap (cappedAtAny). A capped list is never a pass: the
    // dropped findings were never verified (am-carry r3 F4).
    const capped = legs.truncated || cappedAtAny(read, covered)
    if (capped) d = withCap(d)
    const complete = !legs.problem && !capped && read.status === 'done' && uncoveredLenses(read).length === 0
    const open = complete ? findings.filter(OPEN).map(f => f.finding_id) : null
    covering.push({ key, ledger, head: h, exempt, d, open, fills: legs.fills || [] })
  }
  // Last, after every ledger and fill the answer rests on. A pass found by branch also answers for its own pull request.
  for (const asked of new Set([pr, ...covering.map(c => c.ledger.target?.pr ?? null)])) {
    const declined = declineBlock(repo, common, { head: sha, pr: asked, mergeBase })
    if (declined) return { hunted: false, docsOnly: false, head: sha, ...declined }
  }
  if (!covering.length && block) return denied()
  if (!covering.length) return { hunted: false, docsOnly: false, head: sha, reason: `no finished /bughunt covers ${sha.slice(0, 12)}` }
  const closest = Math.min(...covering.map(c => c.exempt.length))
  const near = covering.filter(c => c.exempt.length === closest)
  const forPr = pr ? near.filter(c => c.ledger.target && String(c.ledger.target.pr) === String(pr)) : []
  const pool = forPr.length ? forPr : near
  const best = pool.reduce((a, b) => ((WORST[b.d.disposition] ?? 1) > (WORST[a.d.disposition] ?? 1) ? b : a))
  return {
    ...(block ? { kind: block.kind, resolvedReceipts: block.resolvedReceipts, reviewRequired: false } : {}),
    hunted: true, docsOnly: false, key: best.key, head: best.head, target: sha, disposition: best.d.disposition, because: best.d.because, open: best.open,
    exempt: best.exempt.map(e => ({ commit: e.commit, because: e.because })),
    ...(best.fills.length ? { fills: best.fills } : {}),
  }
}

async function main(argv) {
  const [cmd, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 2) {
    if (!['--repo', '--head', '--base', '--pr', '--pr-url'].includes(rest[i]) || Object.hasOwn(flags, rest[i].slice(2)) || rest[i + 1] === undefined) { flags.bad = true; break }
    flags[rest[i].slice(2)] = rest[i + 1]
  }
  if (cmd !== 'status' || flags.bad || !flags.repo || !flags.head) {
    console.error('usage: review-status.mjs status --repo <dir> --head <sha> [--base <ref>] [--pr <n> [--pr-url <url>]]')
    return 2
  }
  try {
    if (Object.hasOwn(flags, 'pr-url')) {
      const { checkoutPrMatches } = await import('./gate.mjs')
      if (!flags.pr || !checkoutPrMatches(flags.repo, flags['pr-url'], flags.pr)) {
        console.error('review-status: PR URL must match the checkout origin and PR number')
        return 2
      }
    }
    console.log(JSON.stringify(reviewStatus(flags.repo, flags.head, { base: flags.base || null, pr: flags.pr ?? null, prUrl: flags['pr-url'] ?? null })))
    return 0
  } catch (e) {
    console.error(`review-status: ${e.message}`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code })
}
