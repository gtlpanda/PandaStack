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
// rows open to another provider (assigned to it, or declined by the first) count only with that provider's fill for
// the same head and merge-base (withFills); the result names the fills read.
// A change whose whole diff from its base is documentation needs no hunt.
//
//   node review-status.mjs status --repo <dir> --head <sha> [--base <ref>] [--pr <n> [--pr-url <url>]]
// prints one JSON object and exits 0; exits 1 on a git error, 2 on bad usage.
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { nativeCommonDirectory } from './native-status.mjs'
import { gitEnv, safeGit } from './git-env.mjs'
import { readLedger, disposition, findingsCapped, OPEN, REPRODUCE, takerOf, uncoveredLenses } from '../../../../core/skills/findings/findings.mjs'
import { fillLedgerPath, readFillFindings } from './lens-providers.mjs'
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
function carryOverAt(repo, baseSha) {
  let on
  return () => {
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

// The hunted head a ledger stands for: its latest run, if that run finished. A fill is never a hunt on its own.
function huntedHead(ledger) {
  const runs = ledger.runs || []
  const last = runs[runs.length - 1]
  if (!last || (ledger.fill ?? null) !== null || (last.fill ?? null) !== null || last.status !== 'done' || ledger.status !== 'done' || !HEAD_SHA.test(last.head || '')) return null
  return last.head
}

// A split hunt: the first leg's rows open to another provider (findings.mjs takerOf: assigned, or declined here) count only next to that provider's fill, which
// saved its own ledger for the same head and merge-base (lens-providers.mjs fillLedgerPath). The two are read
// together: each such row is replaced by the fill's row for that lens, and the findings are the union of both
// legs (a fill's ids are prefixed with its provider). Nothing is deduplicated, settled or removed across legs, so
// the worst of them decides. The one exception is a finding the hunt left to that provider to test: the fill's own runs
// settle it under the hunt's id, and without them it stays confirmed (lens-providers.mjs readFillFindings). Every fill saved at this head adds its findings, even when a later hunt at the same
// head no longer assigns its lenses: a re-hunt never carries a fill's findings forward, so it must not drop them.
// Returns {ledger, fills, truncated} or {problem}.
function withFills(stateDir, key, ledger) {
  const head = ledger.target.head
  const byProvider = new Map()
  for (const c of ledger.coverage) if (takerOf(c)) byProvider.set(takerOf(c), [...(byProvider.get(takerOf(c)) || []), c.lens])
  const dir = join(stateDir, 'fills')
  const saved = existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith(`${head}-`)).map(name => name.slice(head.length + 1)) : []
  let coverage = ledger.coverage
  let findings = ledger.findings
  const fills = []
  let truncated = false // a fill's run dropped findings over its cap
  for (const provider of [...new Set([...byProvider.keys(), ...saved])]) {
    const lenses = byProvider.get(provider) || []
    const assigned = lenses.length && ledger.coverage.some(c => c?.assignedTo === provider)
    const what = lenses.length ? `${lenses.join(', ')} ${assigned ? 'assigned' : 'open'} to ${provider}` : `the fill on ${provider} at this head`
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
      coverage = coverage.map(c => (takerOf(c) === provider ? fill.coverage.find(r => r.lens === c.lens) : c))
    }
    if (findingsCapped(fill, head)) truncated = true
    const { settled, extra } = usable(fill, ledger) ? readFillFindings(ledger, fill, provider) : { settled: new Map(), extra: fill.findings }
    findings = [...findings.map(f => settled.get(f.finding_id) ?? f), ...extra.map(f => ({ ...f, finding_id: `${provider}:${f.finding_id}` }))]
    fills.push(relative(dirname(stateDir), path))
  }
  return { ledger: { ...ledger, coverage, findings }, fills, truncated }
}
// Whether a fill can settle a finding of the hunt at all: it finished, at the hunt's head and merge-base.
const usable = (fill, { target }) => fill.status === 'done' && fill.runs.at(-1)?.status === 'done'
  && fill.target?.head === target.head && Boolean(target.mergeBase) && fill.target.mergeBase === target.mergeBase
// Why a fill cannot stand in for the rows assigned to its provider, or null.
function fillProblem(ledger, fill, provider, lenses) {
  const last = fill.runs.at(-1)
  if (fill.status !== 'done' || !last || last.status !== 'done') return `the fill did not finish (${fill.reason || fill.status || 'no run'})`
  if (!fill.fill || fill.fill.provider !== provider) return 'the ledger there is not a fill by that provider'
  const hunted = fill.fill.lenses.filter(l => l !== REPRODUCE)
  if (hunted.length !== lenses.length || !lenses.every(l => hunted.includes(l))) {
    return `the fill hunted ${fill.fill.lenses.join(', ')}, not the lenses assigned`
  }
  if (fill.target?.head !== ledger.target.head || last.head !== ledger.target.head) return 'the fill is at another head'
  if (!fill.target.mergeBase || fill.target.mergeBase !== ledger.target.mergeBase) return 'the fill is from another merge-base'
  if (fill.coverage.length !== lenses.length || !lenses.every(l => fill.coverage.filter(c => c && c.lens === l && c.provider === provider).length === 1)) {
    return `the fill's coverage is not one row by ${provider} for each lens it filled`
  }
  return null
}

// {hunted, docsOnly, key, head, target, disposition, because, exempt, reason}. isDoc decides what counts as docs
// (docs-only changes, and commits after a hunt that keep it): the gate's isDocPath, or the merge policy's isPlainDoc.
export function reviewStatus(repo, head, { base = null, pr = null, isDoc = isDocPath } = {}) {
  if (pr !== null) {
    if (typeof pr === 'string' && /^[1-9][0-9]*$/.test(pr)) pr = parseInt(pr, 10)
    if (!Number.isSafeInteger(pr) || pr <= 0) return { hunted: false, docsOnly: false, blocked: true,
      kind: 'invalid_request', reason: 'Invalid pull request number.' }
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
  if (rangeError) return { hunted: false, docsOnly: false, head: sha, blocked: true, reason: rangeError }
  // A missing or ambiguous range must not turn a based review into a head-only lookup.
  if (base && !mergeBase) return { hunted: false, docsOnly: false, head: sha, baseMissing: true,
    reason: 'cannot establish a unique merge base from local history' }
  const cache = new Map()
  const carry = baseSha === null ? null : { base: baseSha, on: carryOverAt(repo, baseSha) }
  const covering = []
  for (const { key, ledger } of ledgers(common)) {
    const h = huntedHead(ledger)
    if (!h || (h !== sha && !isAncestor(repo, h, sha))) continue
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
    const legs = withFills(join(common, 'bughunt', key), key, ledger)
    const read = legs.ledger || ledger
    const findings = read.findings.filter(f => !fixedHere.has(f.finding_id))
    let d = disposition({ ...read, findings })
    if (legs.problem) d = { disposition: d.disposition === 'pass' ? 'manual_review' : d.disposition, because: [...d.because, legs.problem] }
    // open: the open findings by id, or null when the list is not known in full: a fill missing or unreadable, the
    // last run unfinished, a routed lens not covered (uncoveredLenses, the rule disposition uses), or either leg's last
    // finished run at this head dropped findings over its cap (findingsCapped).
    const capped = legs.truncated || findingsCapped(read, h)
    const complete = !legs.problem && !capped && read.status === 'done' && uncoveredLenses(read).length === 0
    const open = complete ? findings.filter(OPEN).map(f => f.finding_id) : null
    covering.push({ key, ledger, head: h, exempt, d, open, fills: legs.fills || [] })
  }
  if (!covering.length) return { hunted: false, docsOnly: false, head: sha, reason: `no finished /bughunt covers ${sha.slice(0, 12)}` }
  const closest = Math.min(...covering.map(c => c.exempt.length))
  const near = covering.filter(c => c.exempt.length === closest)
  const forPr = pr ? near.filter(c => c.ledger.target && String(c.ledger.target.pr) === String(pr)) : []
  const pool = forPr.length ? forPr : near
  const best = pool.reduce((a, b) => ((WORST[b.d.disposition] ?? 1) > (WORST[a.d.disposition] ?? 1) ? b : a))
  return {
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
    console.log(JSON.stringify(reviewStatus(flags.repo, flags.head, { base: flags.base || null, pr: flags.pr ?? null })))
    return 0
  } catch (e) {
    console.error(`review-status: ${e.message}`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code })
}
